import {existsSync,readFileSync,lstatSync,constants} from "node:fs";
import {mkdir,readdir,copyFile,rename,rm,writeFile,unlink} from "node:fs/promises";
import {dirname,join,posix,resolve} from "node:path";
import {randomUUID} from "node:crypto";
import {atomicWrite,sha256,withFileLock} from "./io.js";
import {isWithin} from "./managed-workspaces.js";
import {projectHome,projectLocation,type OkfProject} from "./okf-projects.js";
import {recordPath,parseDocument,validateTasks,type Fields} from "./tasks/store.js";
import {projectClaims} from "./task-collaboration.js";
import {safeRelative} from "./paths.js";
import {RkeError} from "./errors.js";
import {containsSecret} from "./security.js";

interface Location {root:string;bundle:string;knowledgeBundle:string}
interface Item {source:string;target:string;digest:string;writtenDigest:string}
interface Journal {schemaVersion:1;id:string;source:Location;target:Location;sourceMode:"repository"|"external";mode:"repository"|"external";backup:string;items:Item[];created:string[]}
function failure(code:string,message:string):never{throw new RkeError(code,message,3);}
const digest=(root:string,path:string)=>sha256(readFileSync(recordPath(root,path)));
/** Cross-volume retirement must retain the source until a verified backup exists. */
export async function retireMigrationFile(source:string,backup:string,expected:string,move:typeof rename=rename):Promise<void>{
 try{await move(source,backup);}catch(error){if((error as NodeJS.ErrnoException).code!=="EXDEV")throw error;await copyFile(source,backup,constants.COPYFILE_EXCL);if(sha256(readFileSync(source))!==expected||sha256(readFileSync(backup))!==expected)failure("okf_migration_changed","Source changed during cross-volume retirement; its original was retained.");await unlink(source);}
}
function localLink(file:string,raw:string):{path:string;decoded:string;suffix:string}|undefined {
 if(/^[a-z][a-z0-9+.-]*:|^\/\//i.test(raw))return;
 const [encoded,suffix]=/^([^?#]*)(.*)$/.exec(raw)!.slice(1) as [string,string];
 if(!encoded)return;
 try{
  const decoded=decodeURIComponent(encoded);
  if(decoded.includes("\\"))return;
  const path=safeRelative(posix.normalize(decoded.startsWith("/")?decoded.slice(1):posix.join(posix.dirname(file),decoded)));
  return {path,decoded,suffix};
 }catch{return;}
}
function rewritten(source:string,item:Item,targets:ReadonlyMap<string,string>):string {
 if(item.source.endsWith(".json")){try{const value=JSON.parse(source);if(typeof value.blob==="string"&&targets.has(value.blob)){value.blob=targets.get(value.blob);return JSON.stringify(value,null,2)+"\n";}if(item.source.includes("/.rke/comments/")&&typeof value.body==="string"){value.body=rewritten(value.body,{...item,source:item.source.split("/.rke/")[0]+"/task.md",target:item.target.split("/.rke/")[0]+"/task.md"},targets);return JSON.stringify(value,null,2)+"\n";}}catch{/* Non-object attachment payload is preserved. */}return source;}
 if(!item.source.endsWith(".md"))return source;
 return source.replace(/(!?\[[^\]\n]*\]\()([^\s)]+)(\))/g,(whole:string,start:string,raw:string,end:string)=>{
  const link=localLink(item.source,raw),mapped=link&&targets.get(link.path);
  if(!link||!mapped)return whole;
  const next=link.decoded.startsWith("/")?"/"+mapped:posix.relative(posix.dirname(item.target),mapped);
  const local=link.decoded.startsWith("./")&&!next.startsWith(".")?"./"+next:next;
  return start+local.split("/").map(part=>encodeURIComponent(part)).join("/")+link.suffix+end;
 });
}
function bytes(root:string,item:Item,targets:ReadonlyMap<string,string>):Buffer {const raw=readFileSync(recordPath(root,item.source));if(sha256(raw)!==item.digest)failure("okf_migration_changed","Source changed since migration preview.");return /\.(md|json)$/.test(item.source)?Buffer.from(rewritten(raw.toString("utf8"),item,targets)):raw;}
function validateStagedTasks(target:Location,items:readonly Item[],requireConnectedGraph=false):void {
 if(!items.some(item=>item.target.startsWith(target.bundle+"/")))return;
 const result=validateTasks(target.root,target.bundle,false,requireConnectedGraph?[target.bundle,target.knowledgeBundle]:[]);
 if(!result.valid)failure("okf_migration_invalid_tasks",`The staged Tasks bundle failed validation (${result.errors.length} errors). Run task validate against the source before retrying.`);
}
function migrationLinks(source:Location,target:Location,items:readonly Item[],targets:ReadonlyMap<string,string>) {
 const unresolved:{source:string;target:string}[]=[];
 const stagedPaths=new Set(targets.values());
 let omitted=0;
 for(const item of items){
  if(!item.source.endsWith(".md"))continue;
  const text=bytes(source.root,item,targets).toString("utf8");
  const paths=new Set<string>();
  for(const match of text.matchAll(/!?\[[^\]\n]*\]\(([^\s)]+)\)/g)){
   const link=localLink(item.target,match[1]!);
   if(!link||paths.has(link.path)||stagedPaths.has(link.path))continue;
   paths.add(link.path);
   let exists=false;
   try{exists=existsSync(recordPath(target.root,link.path));}catch{/* Paths outside the selected target stay unresolved. */}
   if(!exists){
    if(unresolved.length<200)unresolved.push({source:item.source,target:containsSecret(link.path)?"[redacted]":link.path});else omitted++;
   }
  }
 }
 return {unresolvedLinks:unresolved,omittedUnresolvedLinks:omitted};
}
export async function migrationCommand(root:string,p:OkfProject,action:string,args:Fields,update:(mode:"repository"|"external")=>Promise<void>):Promise<Fields>{
 const journalPath=join(projectHome(),p.id+".migration.json");
 const readJournal=():Journal=>{const stat=lstatSync(journalPath);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>8*1024*1024)failure("okf_migration_invalid","Invalid recovery journal.");const j=JSON.parse(readFileSync(journalPath,"utf8")) as Journal;if(j.schemaVersion!==1||j.id!==p.id||!Array.isArray(j.items)||j.items.length>10000||!Array.isArray(j.created)||![root,p.store].includes(j.source.root)||![root,p.store].includes(j.target.root)||j.source.root===j.target.root||!isWithin(resolve(j.backup),join(projectHome(),"migration-backup",p.id)))failure("okf_migration_invalid","Recovery journal does not match this project.");const prefix=`projects/${p.id}/records/`,expected=(mode:string)=>({root:mode==="repository"?root:p.store,bundle:mode==="repository"?p.bundle:prefix+p.bundle,knowledgeBundle:mode==="repository"?p.knowledgeBundle:prefix+p.knowledgeBundle});if(!["repository","external"].includes(j.mode)||!["repository","external"].includes(j.sourceMode)||j.mode===j.sourceMode||JSON.stringify(j.source)!==JSON.stringify(expected(j.sourceMode))||JSON.stringify(j.target)!==JSON.stringify(expected(j.mode))||!/[a-f0-9-]{36}$/.test(j.backup))failure("okf_migration_invalid","Recovery locations differ from the registered project.");const allowed=(path:string,location:Location)=>[location.bundle,location.knowledgeBundle].some(folder=>path.startsWith(folder+"/"));for(const item of j.items){safeRelative(item.source);safeRelative(item.target);if(!allowed(item.source,j.source)||!allowed(item.target,j.target))failure("okf_migration_invalid","Recovery path lies outside the record folders.");if(!/^[a-f0-9]{64}$/.test(item.digest)||!/^[a-f0-9]{64}$/.test(item.writtenDigest))failure("okf_migration_invalid","Invalid recovery identities.");}return j;};
 async function restore(j:Journal,complete=true):Promise<string[]>{const preserved:string[]=[];for(const item of j.items){const source=recordPath(j.source.root,item.source),backup=recordPath(j.backup,item.source);if(!existsSync(source)&&existsSync(backup)){await mkdir(dirname(source),{recursive:true});await copyFile(backup,source,constants.COPYFILE_EXCL);}if(!j.created.includes(item.target)&&existsSync(recordPath(j.target.root,item.target)))preserved.push(item.target);}
  for(const target of j.created){const item=j.items.find(row=>row.target===target);if(!item)failure("okf_migration_invalid","Unknown recovery destination.");const path=recordPath(j.target.root,target);if(existsSync(path)){if(digest(j.target.root,target)===item.writtenDigest)await rm(path);else preserved.push(target);}}
  await update(j.sourceMode);if(complete||!preserved.length)await rm(journalPath);return preserved;
 }
 if(action==="recover-preview"||action==="recover"){
  const j=readJournal(),identity=sha256(readFileSync(journalPath));if(action==="recover-preview")return {result:"okf-recovery-preview",digest:identity,sourceMode:j.sourceMode,destinationMode:j.mode,items:j.items,backup:j.backup};
  if(args.expectedDigest!==identity)failure("okf_migration_changed","Review a current recovery preview first.");return withFileLock(join(projectHome(),p.id),async()=>{if(args.keep==="source")return {result:"okf-migration-restored",mode:j.sourceMode,preservedChangedTargets:await restore(j)};if(args.keep!=="destination")failure("okf_migration_invalid","Choose source or destination recovery.");for(const item of j.items)if(!existsSync(recordPath(j.target.root,item.target))||digest(j.target.root,item.target)!==item.writtenDigest)failure("okf_migration_recovery","Destination is incomplete or changed; retain source authority.");for(const item of j.items)if(existsSync(recordPath(j.source.root,item.source)))failure("okf_migration_recovery","Source records remain. Restore source, then preview a new migration.");validateStagedTasks(j.target,j.items);await update(j.mode);await rm(journalPath);return {result:"okf-migration-completed",mode:j.mode};});
 }
 if(existsSync(journalPath))failure("okf_migration_recovery","A prior migration requires recovery.");const mode=args.mode;if(mode!=="repository"&&mode!=="external"||mode===p.mode)failure("okf_migration_invalid","Select a different storage mode.");const source=projectLocation(root),prefix=`projects/${p.id}/records`,target:Location={root:mode==="external"?p.store:root,bundle:mode==="external"?`${prefix}/${p.bundle}`:p.bundle,knowledgeBundle:mode==="external"?`${prefix}/${p.knowledgeBundle}`:p.knowledgeBundle},items:Item[]=[];let total=0;
 if(source.bundle==="."||source.knowledgeBundle==="."||isWithin(resolve(source.root,source.knowledgeBundle),resolve(source.root,source.bundle))||isWithin(resolve(source.root,source.bundle),resolve(source.root,source.knowledgeBundle)))failure("okf_migration_invalid","Migration requires separate explicit task and document folders.");
 async function walk(folder:string,destination:string){if(!existsSync(recordPath(source.root,folder)))return;for(const entry of await readdir(recordPath(source.root,folder),{withFileTypes:true})){const path=safeRelative(`${folder}/${entry.name}`),to=safeRelative(`${destination}/${entry.name}`);if(entry.isSymbolicLink())failure("okf_migration_invalid","Migration refuses linked content.");if(entry.isDirectory())await walk(path,to);else {const stat=lstatSync(recordPath(source.root,path));total+=stat.size;if(!stat.isFile()||stat.size>25*1024*1024||total>256*1024*1024||items.length>=10000)failure("okf_migration_bound","Migration exceeds its bounded record/asset capacity.");if(existsSync(recordPath(target.root,to)))failure("okf_migration_collision","Destination content already exists.");if(mode==="repository"&&path.endsWith(".md")&&/^---\r?\n/.test(readFileSync(recordPath(source.root,path),"utf8"))&&parseDocument(path,readFileSync(recordPath(source.root,path),"utf8")).metadata.visibility==="private")failure("okf_migration_private","Private-marked records cannot migrate into source Git; keep them in the private collection.");items.push({source:path,target:to,digest:digest(source.root,path),writtenDigest:""});}}}
 await walk(source.bundle,target.bundle);await walk(source.knowledgeBundle,target.knowledgeBundle);
 items.sort((left,right)=>left.source.localeCompare(right.source));
 const targets=new Map(items.map(item=>[item.source,item.target]));
 for(const item of items)item.writtenDigest=sha256(bytes(source.root,item,targets));
 const links=migrationLinks(source,target,items,targets);
 const identity=sha256(JSON.stringify({id:p.id,mode,items,links}));
 if(action==="migrate-preview")return {result:"okf-migration-preview",mode,items,...links,trackerStateFiles:items.filter(item=>item.source.startsWith(source.bundle+"/.tracker-sync/")).map(item=>item.source),privateCollection:"kept-in-place",digest:identity,gitHistoryRetained:true,sharingImpact:mode==="repository"?"Records enter the source repository Git workflow":"Records leave source-repository sync; prior Git history remains"};
 if(args.expectedDigest!==identity)failure("okf_migration_changed","Review a current migration preview before applying it.");
 return withFileLock(join(projectHome(),p.id),async()=>{if(existsSync(journalPath))failure("okf_migration_recovery","Another migration is in progress.");if(projectClaims(root).some(claim=>claim.state==="active"))failure("okf_migration_claimed","Release active or stale worker claims before migrating records.");const backup=join(projectHome(),"migration-backup",p.id,randomUUID());await mkdir(backup,{recursive:true,mode:0o700});const j:Journal={schemaVersion:1,id:p.id,source:{root:source.root,bundle:source.bundle,knowledgeBundle:source.knowledgeBundle},target,sourceMode:p.mode,mode,backup,items,created:[]};await atomicWrite(journalPath,JSON.stringify(j,null,2)+"\n");
  try{
   const sourceGraphValid=validateTasks(source.root,source.bundle,false,[source.bundle,source.knowledgeBundle]).valid;
   for(const item of items){const data=bytes(source.root,item,targets),destination=recordPath(target.root,item.target);await mkdir(dirname(destination),{recursive:true});await writeFile(destination,data,{flag:"wx"});j.created.push(item.target);await atomicWrite(journalPath,JSON.stringify(j,null,2)+"\n");if(digest(target.root,item.target)!==item.writtenDigest)failure("okf_migration_changed","Destination changed during staging.");}
   validateStagedTasks(target,items,sourceGraphValid);
   for(const item of items){if(digest(source.root,item.source)!==item.digest)failure("okf_migration_changed","Source changed before retirement.");const from=recordPath(source.root,item.source),to=recordPath(backup,item.source);await mkdir(dirname(to),{recursive:true});await retireMigrationFile(from,to,item.digest);if(digest(backup,item.source)!==item.digest)failure("okf_migration_changed","Source changed while retiring it.");}
   for(const item of items)if(existsSync(recordPath(source.root,item.source))||digest(target.root,item.target)!==item.writtenDigest)failure("okf_migration_changed","Records changed before authority switched.");await update(mode);await rm(journalPath);return {result:"okf-migrated",mode,records:items.length,gitHistoryRetained:true,backup};
  }catch(error){try{const preserved=await restore(j,false);if(preserved.length)throw new Error("Changed staged records retained",{cause:error});}catch{throw new RkeError("okf_migration_recovery","Migration stopped safely. Inspect the recovery preview; backups and changed records were retained.",3);}throw error;}
 });
}
