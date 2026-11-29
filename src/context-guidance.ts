import { posix } from "node:path";
import { stat } from "node:fs/promises";
import { RepositoryEngine } from "./repository-engine.js";
import { readSourceEvidence } from "./source-evidence.js";
import { repositoryPath, safeRelative } from "./paths.js";
import { contextCheck, knowledgeImpact } from "./surfaces.js";
import { containsSecret, isExcludedPath } from "./security.js";
import { git } from "./io.js";

type Entry = {manifest:string;declaration:string;target:string;indexedSource?:string;status:string};

async function jsonSource(root:string,path:string):Promise<Record<string,unknown>|undefined>{
  try{return JSON.parse((await readSourceEvidence(root,path)).text);}catch{return undefined;}
}

/** Package declarations are evidence only. Do not import or execute the target. */
async function packageEntries(root:string,changed?:string):Promise<Entry[]>{
  let folder=changed?posix.dirname(changed):".";
  let manifest="package.json",pkg;
  while(true){
    manifest=posix.join(folder,"package.json");pkg=await jsonSource(root,manifest);
    if(pkg||folder===".")break;
    folder=posix.dirname(folder);
  }
  if(!pkg)return [];
  const entries:Entry[]=[];
  async function visit(declaration:string,value:unknown,depth=0):Promise<void>{
    if(entries.length>=32||depth>6)return;
    if(typeof value==="string"){
      if(value.includes("*")||!value.trim())return;
      try{
        const local=safeRelative(value.replace(/^\.\//,""));
        const target=safeRelative(posix.join(folder,local));if(containsSecret(target)||isExcludedPath(local.replace(/^dist\//,"")))return;
        const exists=await stat(repositoryPath(root,target)).then(info=>info.isFile(),()=>false);
        entries.push({manifest,declaration,target,status:exists?"declared-present":"declared-missing"});
      }catch{/* An unsupported target has no evidenced local path. */}
    }else if(value&&typeof value==="object"){
      for(const [key,child] of Object.entries(value).slice(0,32))await visit(declaration+"."+key,child,depth+1);
    }
  }
  for(const key of ["bin","exports","main"])await visit(key,pkg[key]);
  const config=await jsonSource(root,posix.join(folder,"tsconfig.json"));
  const options=config?.compilerOptions as {outDir?:string;rootDir?:string}|undefined;
  if(options&&typeof options.outDir==="string"&&typeof options.rootDir==="string"){
    const outDir=posix.join(folder,options.outDir);
    for(const entry of entries){
      const rel=posix.relative(outDir,entry.target);
      if(rel.startsWith("../")||!rel.endsWith(".js"))continue;
      try{
        const candidate=safeRelative(posix.join(folder,options.rootDir,rel.replace(/\.js$/,".ts")));
        if(!isExcludedPath(candidate)&&git(root,"ls-files","--error-unmatch","--",candidate).code===0)
          entry.indexedSource=candidate;
      }catch{/* Keep the declared output when the compiler mapping is unresolved. */}
    }
  }
  return entries;
}

export async function contextGuide(root:string,query:string,changed?:string){
  const path=changed?safeRelative(changed):undefined;
  const engine=await RepositoryEngine.open(root);
  try{
    const matches=await engine.search(query,6);
    const pathMatches=path?await engine.search(path,3):[];
    const procedures=[...new Map([...pathMatches,...matches].filter(hit=>Array.isArray(hit.reasons)&&hit.reasons.includes("applicable-procedure")).map(hit=>[hit.path,hit])).values()];
    const impact=path?(await knowledgeImpact(root,[path])).payload:undefined;
    const affected=Array.isArray(impact?.affectedKnowledge)?impact.affectedKnowledge.map(String):[];
    const verification=affected.length?(await contextCheck(root,undefined,new Set(affected))).payload:undefined;
    const boundDocuments=affected.map(document=>{
      const status=["freshPaths","stale","missing","unverified"].find(state=>Array.isArray(verification?.[state])&&verification[state].includes(document));
      return {path:document,status:status==="freshPaths"?"fresh":status??"unknown"};
    });
    const entryPoints=await packageEntries(root,path);
    const activeRoutes=path?await engine.moduleRoutes(entryPoints.map(entry=>entry.indexedSource??entry.target),path):[];
    const sourceDigest=path?await readSourceEvidence(root,path).then(source=>source.digest,()=>null):null;
    return {result:"context-guidance",authority:"navigation-evidence",query,changedPath:path??null,sourceDigest,procedures,boundDocuments,
      entryPoints,activeRoutes,matches,revision:git(root,"rev-parse","--verify","HEAD").stdout.trim()||null};
  }finally{engine.close();}
}
