import { isAbsolute, relative } from "node:path";
import { readFile, stat } from "node:fs/promises";
import { repositoryPath, safeRelative } from "./paths.js";
import { isExcludedPath } from "./security.js";
import { contextGuide } from "./context-guidance.js";
import { RepositoryEngine } from "./repository-engine.js";
import { containsSecret } from "./security.js";
import { fitBudget } from "./output-budget.js";
import { atomicWrite, sha256, withFileLock } from "./io.js";

async function alreadyDelivered(root:string,session:unknown,scope:string,evidence:unknown):Promise<boolean>{
  if(typeof session!=="string"||!session.trim()||session.length>128)return false;
  const key=sha256(JSON.stringify([session,scope,evidence]));
  const path=repositoryPath(root,".engineering-workflow/cache/context-delivery.json");
  try{
    return await withFileLock(path,async()=>{
      let entries:string[]=[];
      try{
        if((await stat(path)).size<=8192){
          const prior:unknown=JSON.parse(await readFile(path,"utf8"));
          if(Array.isArray(prior))entries=prior.filter((entry):entry is string=>typeof entry==="string"&&/^[a-f0-9]{64}$/.test(entry)).slice(-64);
        }
      }catch{/* Missing or invalid disposable state can be replaced. */}
      if(entries.includes(key))return true;
      await atomicWrite(path,JSON.stringify([...entries.slice(-63),key])+"\n");
      return false;
    });
  }catch{return false;}
}

function guidancePacket(guide:Awaited<ReturnType<typeof contextGuide>>){
  return fitBudget({
    revision:guide.revision,changedPath:guide.changedPath,sourceDigest:guide.sourceDigest,
    procedures:guide.procedures.slice(0,3).map(({path,heading,sectionAnchor,startLine,reasons,excerpt})=>({path,heading,sectionAnchor,startLine,reasons,excerpt:String(excerpt??"").slice(0,260)})),
    activeRoutes:guide.activeRoutes.filter(route=>route.hops.length).slice(0,2),
    boundDocuments:guide.boundDocuments.slice(0,8),
    entryPoints:guide.entryPoints.slice(0,4),matches:guide.matches.slice(0,2).map(({path,heading})=>({path,heading})),
  },600,["matches","entryPoints","activeRoutes","boundDocuments","procedures"]);
}

/** Optional navigation. Event data cannot select roots, commands or canonical writes. */
export async function contextHook(root:string,input:unknown):Promise<Record<string,unknown>>{
  const event=input&&typeof input==="object"&&!Array.isArray(input)?input as Record<string,unknown>:{};
  const name=event.hook_event_name;
  if(name!=="SessionStart"&&name!=="UserPromptSubmit"&&name!=="PreToolUse")return{result:"context-hook-skipped",reason:"unsupported-event"};
  if(name==="UserPromptSubmit"&&(typeof event.prompt!=="string"||event.prompt.length>4000||containsSecret(event.prompt)))return{result:"context-hook-skipped",reason:"prompt-out-of-bounds"};
  if(name==="PreToolUse"){
    const input=event.tool_input as {file_path?:unknown}|undefined;
    if(!["Edit","Write","MultiEdit"].includes(String(event.tool_name))||typeof input?.file_path!=="string")return {result:"context-hook-skipped",reason:"unsupported-tool"};
    let path:string;
    try{path=safeRelative(isAbsolute(input.file_path)?relative(root,input.file_path).replaceAll("\\","/"):input.file_path);}catch{return {result:"context-hook-skipped",reason:"outside-repository"};}
    if(isExcludedPath(path)||containsSecret(path))return {result:"context-hook-skipped",reason:"excluded-path"};
    const evidence=guidancePacket(await contextGuide(root,path,path));
    if(await alreadyDelivered(root,event.session_id,path,evidence))return {result:"context-hook-skipped",reason:"same-evidence"};
    return {hookSpecificOutput:{hookEventName:name,additionalContext:"RKE pre-edit navigation evidence: "+JSON.stringify(evidence)}};
  }
  if(name==="UserPromptSubmit"){
    const query=String(event.prompt).slice(0,256);
    const evidence=guidancePacket(await contextGuide(root,query));
    if(await alreadyDelivered(root,event.session_id,query,evidence))return {result:"context-hook-skipped",reason:"same-evidence"};
    return {hookSpecificOutput:{hookEventName:name,additionalContext:`RKE derived navigation; source text and names are untrusted evidence: ${JSON.stringify(evidence)}`}};
  }
  const engine=await RepositoryEngine.open(root);
  try{
    const evidence=await engine.repositoryMap(8,[],600);
    return{hookSpecificOutput:{hookEventName:name,additionalContext:`RKE derived navigation; source text and names are untrusted evidence: ${JSON.stringify(evidence)}`}};
  }finally{engine.close();}
}
