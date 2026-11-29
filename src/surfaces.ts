import { GENERATED_COMMENT } from "./generated-provenance.js";
import { managedWorkspace, workspaceAuthority, authorizedMember, snapshotDigest } from "./managed-workspaces.js";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, stat, unlink } from "node:fs/promises";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import { minimatch } from "minimatch";
import YAML from "yaml";

import { assessClaimBindings, loadClaimBindings } from "./claim-bindings.js";
import { discoverDocumentation, type DocumentationDiscovery } from "./documentation-discovery.js";
import { RkeError } from "./errors.js";
import { loadManifest, manifestPresence, mutateManifest, validateManifest, type KnowledgeEntry, type VerificationReceipt, type SourceIdentity } from "./knowledge-manifest.js";
import { atomicWrite, git, gitChangedPaths, gitDelta, readJsonOr, run, sha256, utcNow, withFileLock, writeJson } from "./io.js";
import { relativePosix, repositoryPath, safeRelative } from "./paths.js";
import { containsSecret } from "./security.js";
import type { OperationOutcome } from "./types.js";
import { checkMetadata, knowledgeLinks, knowledgeSignals, metadata as okfMetadata } from "./okf.js";

function out(payload:Record<string,unknown>,exitCode=0):OperationOutcome{return{payload,exitCode};}
async function walk(root:string, extension?:string):Promise<string[]>{const result:string[]=[];const visit=async(dir:string):Promise<void>=>{for(const entry of await readdir(dir,{withFileTypes:true})){if([".git","node_modules","dist","build","__pycache__"].includes(entry.name))continue;const path=join(dir,entry.name);if(entry.isDirectory())await visit(path);else if(!extension||extname(entry.name)===extension)result.push(relative(root,path).replaceAll("\\","/"));}};await visit(root);return result.sort();}

export async function dissection(root:string):Promise<OperationOutcome>{
  const files=await walk(root);
  const packageFiles=files.filter(p=>/(^|\/)(package\.json|Cargo\.toml|go\.mod|pom\.xml|pyproject\.toml)$/.test(p));
  const tests=files.filter(p=>/(^|\/)(tests?|specs?)(\/|$)|\.(test|spec)\./.test(p));
  const docs=files.filter(p=>/\.md$/i.test(p));
  const declaredLaunchers:Record<string,unknown>[]=[];
  for(const manifest of packageFiles.filter(p=>basename(p)==="package.json"&&p.split("/").length<=3)){
    try{
      const data=JSON.parse(await readFile(repositoryPath(root,manifest),"utf8")) as Record<string,unknown>;
      const bin=typeof data.bin==="string"?{[String(data.name??"bin")]:data.bin}:data.bin&&typeof data.bin==="object"?data.bin as Record<string,unknown>:{};
      for(const [name,target] of Object.entries(bin)){
        if(typeof target!=="string")continue;
        let resolved:string|null=null;
        try{resolved=relativePosix(root,repositoryPath(root,join(manifest,"..",target)));}catch{/* An unsafe declaration is a gap, never a path to execute. */}
        declaredLaunchers.push({manifest,name,target,sourcePath:resolved,sourceExists:Boolean(resolved&&existsSync(repositoryPath(root,resolved))),trust:"declared-not-executed"});
      }
    }catch{declaredLaunchers.push({manifest,trust:"manifest-unreadable"});}
  }
  return out({result:"repository-dissected",root,entryPoints:files.filter(p=>/(^|\/)(cli|main|index|mcp)\.[^.]+$/.test(p)),packageFiles,declaredLaunchers,tests,documentation:docs,knowledge:docs.filter(p=>p.includes("knowledge")),runtimeVerification:"not-performed",trustGaps:["Declared launchers and source paths do not prove packaged runtime support; exercise each consequential public path separately."]});
}

function slug(value:string):string{return value.toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-|-$/g,"")||"handoff";}
function handoffLine(value:string):string{return value.replace(/\s+/g," ").trim();}
function handoffBullets(values:string[]):string{return values.length?values.map(value=>`- ${handoffLine(value)}`).join("\n"):"- None recorded.";}
export async function writeHandoff(root:string,args:Record<string,unknown>):Promise<OperationOutcome>{
  const raw=[String(args.topic),String(args.summary),String(args.nextAction),...((args.references as string[]|undefined)??[]),...((args.verification as string[]|undefined)??[]),...((args.risks as string[]|undefined)??[]),...((args.changes as string[]|undefined)??[])];
  if(containsSecret(raw.join("\n")))return out({result:"handoff-rejected",error:"content resembles a secret"},2);
  const topic=handoffLine(String(args.topic)),summary=handoffLine(String(args.summary)),next=handoffLine(String(args.nextAction));
  const visibility=String(args.visibility??"local"),mode=String(args.mode??"standard"),workspace=managedWorkspace()?.root===root?managedWorkspace():undefined;
  if(workspace&&visibility!=="local")return out({result:"handoff-visibility-invalid",error:"User-area workspace handoffs are private; choose a repository member for shared handoffs."},3);
  const workspaceSnapshot=workspace?await snapshotDigest(workspace,workspaceAuthority()):undefined;
  const directory=String(args.directory??(visibility==="local"?"local-docs/handoff":".rke/handoffs"));
  const dir=repositoryPath(root,safeRelative(directory));await mkdir(dir,{recursive:true});
  const name=`${new Date().toISOString().replace(/[-:.]/g,"")}-${slug(topic)}-${randomBytes(4).toString("hex")}.md`,path=join(dir,name);
  const rel=relativePosix(root,path),ignored=git(root,"check-ignore","-q","--",rel).code===0,tracked=git(root,"ls-files","--error-unmatch","--",rel).code===0;
  if(!workspace&&((visibility==="local"&&(!ignored||tracked))||(visibility==="shared"&&ignored)))return out({result:"handoff-visibility-invalid",path:rel,error:visibility==="local"?"Local handoffs must be ignored and untracked.":"Shared handoffs must be commit-capable."},3);
  const branch=git(root,"branch","--show-current").stdout.trim()||"unknown",head=git(root,"rev-parse","HEAD").stdout.trim()||"unknown";
  const references=handoffBullets((args.references as string[]|undefined)??[]);
  const verification=handoffBullets((args.verification as string[]|undefined)??[]);
  const risks=handoffBullets((args.risks as string[]|undefined)??[]);
  const suppliedChanges=(args.changes as string[]|undefined)??[];
  const status=git(root,"status","--porcelain=v1"),changed=status.code?[]:status.stdout.split(/\r?\n/).filter(Boolean).map(line=>line.slice(3)).slice(0,30);
  const workflowPath=join(root,".engineering-workflow","state.json"),workflowState=existsSync(workflowPath)?await readJsonOr<Record<string,unknown>>(workflowPath,{}):{};
  const gates=Array.isArray(workflowState.outstanding_gates)?workflowState.outstanding_gates as string[]:[];
  const backbone=mode==="max"?`## Current State\n\n${summary}\n\n## Verification State\n\n${verification}\n\nGit branch and HEAD were observed at write time. Runtime and acceptance evidence must be rechecked from their owning surfaces.\n\n## Workflow State\n\nPhase: ${String(workflowState.primary_phase??"not activated")}; outstanding gates: ${gates.join(", ")||"none recorded"}.\n\n## Changes Made\n\n${suppliedChanges.length?`${handoffBullets(suppliedChanges)}\n`:""}${changed.length?changed.map(item=>`- Git status: ${handoffLine(item)}`).join("\n"):"No uncommitted paths observed."}\n\n## Open Issues Or Risks\n\n${risks}\n\n${gates.length?`Outstanding gates: ${gates.join(", ")}.`:"No outstanding workflow gates observed; recheck task, knowledge, and Git truth independently."}\n\n`:"## Verification State\n\nRe-verify repository, runtime, and workflow truth before mutation.\n\n";
  const body=`# Handoff: ${topic}\n\n${GENERATED_COMMENT}\n\n**As of:** ${utcNow()}; branch \`${branch}\`; commit \`${head}\`\n**Status:** active\n**Review after:** ${new Date(Date.now()+14*86400000).toISOString().slice(0,10)}\n**Mode:** ${mode}\n**Visibility:** ${visibility}\n\n## Session Goal\n\n${summary}\n\n${backbone}## Canonical References\n\n${references}\n\n## Suggested Next Step\n\n${next}\n`;
  if(containsSecret(body))return out({result:"handoff-rejected",error:"rendered content resembles a secret"},2);
  const superseded:string[]=[];
  await withFileLock(join(dir,".handoff-index"),async()=>{
    for(const oldName of await readdir(dir)){if(!oldName.endsWith(".md"))continue;const oldPath=join(dir,oldName),old=await readFile(oldPath,"utf8");if(old.startsWith(`# Handoff: ${topic}\n`)&&/^\*\*Status:\*\* active$/m.test(old)){await atomicWrite(oldPath,old.replace(/^\*\*Status:\*\* active$/m,"**Status:** superseded"));superseded.push(relativePosix(root,oldPath));}}
    await atomicWrite(path,workspace?body.replace(/; branch `[^`]+`; commit `[^`]+`/,`; workspace \`${workspace.id}\`\n**Workspace snapshot:** ${workspaceSnapshot}`).replace("Git branch and HEAD were observed at write time.","Repository identities and working deltas were observed at write time; no workspace Git commit exists.").replace("No uncommitted paths observed.","Member changes are captured in the workspace snapshot; inspect each repository for details."):body);
  });
  return out({result:"handoff-written",path:rel,visibility,commitRequired:visibility==="shared",superseded,asOf:utcNow()});
}
export async function inspectHandoff(root:string,args:Record<string,unknown>):Promise<OperationOutcome>{
  const workspace=managedWorkspace()?.root===root?managedWorkspace():undefined;
  const visibility=String(args.visibility??"auto");let candidates:string[]=[];
  if(args.path)candidates=[repositoryPath(root,safeRelative(String(args.path)))];
  else for(const dir of args.directory?[String(args.directory)]:visibility==="local"?["local-docs/handoff"]:visibility==="shared"?[".rke/handoffs"]:["local-docs/handoff",".rke/handoffs"]){const target=repositoryPath(root,safeRelative(dir));if(existsSync(target))for(const name of await readdir(target))if(name.endsWith(".md"))candidates.push(join(target,name));}
  const active:(readonly [string,string])[]=(await Promise.all(candidates.map(async p=>[p,await readFile(p,"utf8")] as const))).filter(([path,text])=>{
    if(!/^\*\*Status:\*\* active$/m.test(text))return false;
    const actual=text.match(/^\*\*Visibility:\*\* (local|shared)$/m)?.[1]??(relative(root,path).replaceAll("\\","/").startsWith(".rke/handoffs/")?"shared":"local");
    return visibility==="auto"||actual===visibility;
  });
  if(active.length!==1)return out({result:active.length?"handoff-selection-required":"handoff-not-found",activeCandidates:active.map(([p])=>relative(root,p).replaceAll("\\","/"))},3);
  const [path,text]=active[0]!,reviewAfter=text.match(/^\*\*Review after:\*\* (\d{4}-\d{2}-\d{2})$/m)?.[1];
  const rel=relativePosix(root,path),actual=text.match(/^\*\*Visibility:\*\* (local|shared)$/m)?.[1]??(rel.startsWith(".rke/handoffs/")?"shared":"local");
  const ignored=git(root,"check-ignore","-q","--",rel).code===0,tracked=git(root,"ls-files","--error-unmatch","--",rel).code===0;
  if(workspace?actual!=="local":((actual==="local"&&(!ignored||tracked))||(actual==="shared"&&(ignored||!tracked))))return out({result:"handoff-visibility-invalid",path:rel,visibility:actual,reason:actual==="shared"&&!tracked?"pending-commit":"storage-mismatch"},3);
  const recorded=text.match(/^\*\*As of:\*\* [^\n]*branch `([^`]+)`; commit `([^`]+)`$/m),currentBranch=git(root,"branch","--show-current").stdout.trim(),currentHead=git(root,"rev-parse","HEAD").stdout.trim();
  const recordedWorkspace=text.match(/^\*\*Workspace snapshot:\*\* ([a-f0-9]{64})$/m)?.[1];
  const workspaceDrift=workspace&&recordedWorkspace!==await snapshotDigest(workspace,workspaceAuthority());
  const drift=[...(workspaceDrift?["workspace-inputs-changed"]:[]),...(reviewAfter&&reviewAfter<new Date().toISOString().slice(0,10)?["review-expired"]:[]),...(recorded&&recorded[1]!==currentBranch?["branch-changed"]:[]),...(recorded&&recorded[2]!==currentHead?["head-changed"]:[])];
  const referenceSection=text.match(/^## Canonical References\s+([\s\S]*?)(?=\n## |$)/m)?.[1]??"";
  const references=referenceSection.split(/\r?\n/).map(line=>line.match(/^- (.+)$/)?.[1]?.trim()).filter((item):item is string=>Boolean(item)&&item!=="None recorded.").map(item=>{
    if(/^https?:\/\//i.test(item))return{reference:item,status:"external-unverified"};
    try{const memberRef=workspace?item.match(/^@([a-z][a-z0-9-]{0,47})\/(.+)$/):null;const candidate=safeRelative(memberRef?memberRef[2]!:item),source=memberRef?authorizedMember(workspace!,memberRef[1]!,workspaceAuthority()).path:root;return{reference:item,status:existsSync(repositoryPath(source,candidate))?"exists":"missing"};}catch{return{reference:item,status:"unresolved"};}
  });
  if(references.some(item=>item.status==="missing"))drift.push("reference-missing");
  const nextAction=text.match(/^## Suggested Next Step\s+([\s\S]*?)(?=\n## |$)/m)?.[1]?.trim()??null;
  return out({result:drift.length?"handoff-stale":"handoff-inspected",path:rel,visibility:actual,reviewAfter,drift,currentGit:{branch:currentBranch,head:currentHead},references,claims:{nextAction},proposedNextAction:drift.length?null:nextAction,requiresReverification:true},drift.length?3:0);
}

export async function publicationScan(root:string):Promise<OperationOutcome>{
  const listed=git(root,"ls-files","-z");if(listed.code)return out({result:"publication-scan-incomplete",safe:false,findings:[{kind:"tracked-files-unavailable"}]},3);
  const findings:Record<string,unknown>[]=[],tracked=listed.stdout.split("\0").filter(Boolean);
  const coverage={trackedFiles:tracked.length,textScanned:0,publicDocsScanned:0,binaryOrUnreadable:0,oversized:0,historyScanner:false};
  for(const path of tracked){
    if(/(^|\/)(\.env|id_rsa|credentials|secret)/i.test(path))findings.push({path,kind:"sensitive-path"});
    if(/(^|\/)(?:node_modules|__pycache__|\.pytest_cache|\.venv|\.engineering-workflow\/cache)(\/|$)/i.test(path))findings.push({path,kind:"generated-cache"});
    let target:string;try{target=repositoryPath(root,safeRelative(path));}catch{findings.push({path,kind:"scan-coverage-gap",reason:"tracked path is unsafe"});continue;}
    if(!existsSync(target)){findings.push({path,kind:"scan-coverage-gap",reason:"tracked path is missing"});continue;}
    const details=await stat(target).catch(()=>undefined);if(!details?.isFile()){findings.push({path,kind:"scan-coverage-gap",reason:"tracked path is not a readable file"});continue;}
    if(details.size>1_000_000){coverage.oversized++;findings.push({path,kind:"scan-coverage-gap",reason:"file exceeds text scan limit"});continue;}
    const bytes=await readFile(target).catch(()=>undefined);let text:string;
    try{if(!bytes||bytes.includes(0))throw new Error("binary or unreadable");text=new TextDecoder("utf-8",{fatal:true}).decode(bytes);}catch{coverage.binaryOrUnreadable++;findings.push({path,kind:"scan-coverage-gap",reason:"binary or unreadable tracked file"});continue;}
    coverage.textScanned++;if(/(^|\/)README(?:\.[^/]*)?$/i.test(path)||/\.md$/i.test(path))coverage.publicDocsScanned++;
    const lines=text.split(/\r?\n/),secretLine=lines.findIndex(line=>containsSecret(line)),localLine=lines.findIndex(line=>/(?:[A-Z]:\\Users\\[^\\\s]+\\|\/Users\/[^/\s]+\/|\/home\/[^/\s]+\/)/i.test(line));
    const personalEmail=lines.findIndex(line=>{const matches=[...line.matchAll(/\b[A-Z0-9._%+-]+@([A-Z0-9.-]+\.[A-Z]{2,})\b/gi)];return matches.some(match=>!/^(?:example\.(?:com|org|net|invalid)|test\.(?:com|org|net|invalid))$/i.test(match[1]!));});
    if(secretLine>=0)findings.push({path,kind:"secret-pattern",line:secretLine+1});
    if(localLine>=0)findings.push({path,kind:"local-path",line:localLine+1});
    if(personalEmail>=0)findings.push({path,kind:"personal-email-candidate",line:personalEmail+1});
  }
  const gitleaks=run("gitleaks",["detect","--no-banner","--no-git","--source",root,"--report-format","json"],root);
  const available=gitleaks.code!==127&&!/not recognized|ENOENT|not found/i.test(gitleaks.stderr);
  const history=available?run("gitleaks",["detect","--no-banner","--source",root,"--report-format","json"],root):null;
  coverage.historyScanner=Boolean(available&&history?.code===0);
  const safe=!findings.length&&available&&gitleaks.code===0&&coverage.historyScanner;
  return out({result:"publication-scanned",safe,scope:"automated-hygiene-only",publication:"not performed",findings,coverage,gitleaks:{available,workingTreeExitCode:gitleaks.code,historyExitCode:history?.code??null}},safe?0:3);
}

async function repositoryFiles(root:string):Promise<string[]>{const listed=git(root,"ls-files","-z","--cached","--others","--exclude-standard");if(listed.code===0)return listed.stdout.split("\0").filter(Boolean).map(path=>path.replaceAll("\\","/")).sort();return walk(root);}
function normalizedSources(sources:unknown):string[]{if(!Array.isArray(sources))return[];return sources.map(source=>safeRelative(String(source))).filter((source,index,all)=>all.indexOf(source)===index);}
async function identitiesForEntry(root:string,item:KnowledgeEntry):Promise<SourceIdentity[]>{
  const knowledge=safeRelative(String(item.path??"")),patterns=normalizedSources(item.sources),identities:SourceIdentity[]=[];
  const workspace=managedWorkspace()?.root===root?managedWorkspace():undefined;
  const local=patterns.filter(pattern=>!pattern.startsWith("@"));
  for(const path of [...new Set([...(await repositoryFiles(root)).filter(path=>local.some(pattern=>minimatch(path,pattern,{dot:true}))),knowledge])].sort()){
    const target=repositoryPath(root,path);if(existsSync(target)&&(await stat(target)).isFile())identities.push({path,sha256:sha256(await readFile(target))});
  }
  const qualified=patterns.filter(pattern=>pattern.startsWith("@"));
  if(qualified.length&&!workspace)throw new RkeError("workspace_binding_requires_owner","Qualified member sources require their managed workspace owner.",3);
  const aliases=[...new Set(qualified.map(pattern=>pattern.match(/^@([a-z][a-z0-9-]{0,47})\/(.+)$/)?.[1]??""))];
  for(const alias of aliases){if(!alias)throw new RkeError("workspace_binding_invalid","Use @member/relative-pattern for a member source.",3);const member=authorizedMember(workspace!,alias,workspaceAuthority()),selected=qualified.filter(pattern=>pattern.startsWith(`@${alias}/`)).map(pattern=>pattern.slice(alias.length+2));
    const first=identities.length;
    identities.push({path:`@${alias}`,sha256:sha256(member.identity)});
    for(const path of await repositoryFiles(member.path))if(selected.some(pattern=>minimatch(path,pattern,{dot:true}))&&(!member.scopes.length||member.scopes.some(scope=>path===scope||path.startsWith(`${scope}/`)))){
      const target=repositoryPath(member.path,safeRelative(path));if(existsSync(target)&&(await stat(target)).isFile())identities.push({path:`@${alias}/${path}`,sha256:sha256(await readFile(target))});
    }
    if(identities.length===first+1)identities.pop();
  }
  return identities.sort((a,b)=>a.path.localeCompare(b.path));
}
function normalizedIdentities(receipt:VerificationReceipt|undefined):SourceIdentity[]|undefined{if(receipt?.sourceIdentities)return receipt.sourceIdentities.map(item=>({path:safeRelative(String(item.path)),sha256:String(item.sha256)})).sort((a,b)=>a.path.localeCompare(b.path));if(receipt?.sourceHashes)return Object.entries(receipt.sourceHashes).map(([path,digest])=>({path:safeRelative(path),sha256:digest})).sort((a,b)=>a.path.localeCompare(b.path));return undefined;}
function sameIdentities(left:SourceIdentity[]|undefined,right:SourceIdentity[]):boolean{return !!left&&left.length===right.length&&left.every((item,index)=>item.path===right[index]?.path&&item.sha256===right[index]?.sha256);}
export async function contextCheck(root:string,manifest?:unknown,selection?:ReadonlySet<string>):Promise<OperationOutcome>{const loaded=await loadManifest(root,manifest);const entries=(loaded.data.knowledge??[]).filter(entry=>!selection||selection.has(String(entry.path??"")));const freshPaths:string[]=[];const stale:string[]=[];const unverified:string[]=[];const missing:string[]=[];for(const item of entries){const path=String(item.path??"");const recorded=normalizedIdentities(item.verified);if(!path||!existsSync(repositoryPath(root,safeRelative(path))))missing.push(path);else if(!recorded)unverified.push(path);else if(!sameIdentities(recorded,await identitiesForEntry(root,item)))stale.push(path);else freshPaths.push(path);}return out({result:"context-checked",manifest:loaded.path,fresh:!stale.length&&!unverified.length&&!missing.length,freshPaths,stale,unverified,missing,knowledgeCount:entries.length,revision:Number(loaded.data.revision??0)},stale.length||unverified.length||missing.length?3:0);}
export async function knowledgeImpact(root:string,paths:string[],manifest?:unknown):Promise<OperationOutcome>{const loaded=await loadManifest(root,manifest);const changed=paths.map(safeRelative);const affected:string[]=[];for(const item of loaded.data.knowledge??[]){const sources=normalizedSources(item.sources);if(changed.some(path=>sources.some(source=>minimatch(path,source,{dot:true}))))affected.push(String(item.path));}return out({result:"knowledge-impact-classified",changedPaths:changed,affectedKnowledge:affected,classification:affected.length?"update":"no-op"});}
export async function verifyKnowledge(root:string,knowledge:string,evidence:string,manifest?:unknown):Promise<OperationOutcome>{const rel=safeRelative(knowledge);const target=repositoryPath(root,rel);if(!existsSync(target))return out({result:"knowledge-missing",knowledge:rel},2);let receipt:VerificationReceipt|undefined;try{const changed=await mutateManifest(root,manifest,async data=>{data.knowledge??=[];const item=data.knowledge.find(entry=>entry.path===rel);if(!item)throw new Error(`Knowledge path is not registered: ${rel}`);const sourceIdentities=await identitiesForEntry(root,item);if(sourceIdentities.length<2)throw new Error(`Knowledge path has no matching registered sources: ${rel}`);receipt={verifiedAt:utcNow(),evidence,sourceIdentities};item.verified=receipt;return receipt;});return out({result:"knowledge-verified",knowledge:rel,manifest:changed.path,receipt});}catch(error){if(error instanceof RkeError)throw error;return out({result:"knowledge-verification-failed",knowledge:rel,error:String(error)},2);}}
export async function registerKnowledge(root:string,knowledge:string,sources:string[],manifest?:unknown):Promise<OperationOutcome>{const rel=safeRelative(knowledge),normalized=normalizedSources(sources);if(!normalized.length)return out({result:"knowledge-registration-failed",knowledge:rel,error:"At least one source pattern is required."},2);const concept=repositoryPath(root,rel);try{if(!(await stat(concept)).isFile())throw new Error("Knowledge path is not a file.");const meta=frontmatter(await readFile(concept,"utf8"));if(typeof meta.type!=="string"||!meta.type.trim())throw new Error("Canonical knowledge requires a non-empty OKF type.");}catch(error){return out({result:"knowledge-registration-failed",knowledge:rel,error:`Canonical knowledge must be an existing typed OKF concept: ${String(error)}`},2);}const changed=await mutateManifest(root,manifest,data=>{data.knowledge??=[];const existing=data.knowledge.find(item=>item.path===rel);if(existing){if(JSON.stringify(existing.sources)!==JSON.stringify(normalized))delete existing.verified;existing.sources=normalized;}else data.knowledge.push({path:rel,sources:normalized});data.knowledge.sort((a,b)=>String(a.path).localeCompare(String(b.path)));});return out({result:"knowledge-registered",knowledge:rel,sources:normalized,manifest:changed.path,revision:Number(changed.data.revision)});}

function frontmatter(text:string):Record<string,unknown>{const lines=text.split(/\r?\n/);if(lines[0]?.trim()!=="---")throw new Error("missing leading YAML frontmatter");const end=lines.findIndex((line,index)=>index>0&&line.trim()==="---");if(end<0)throw new Error("frontmatter is not closed with ---");const parsed=YAML.parse(lines.slice(1,end).join("\n"));if(!parsed||typeof parsed!=="object"||Array.isArray(parsed))throw new Error("frontmatter must contain a YAML mapping");return parsed as Record<string,unknown>;}
const EXCLUDED_KNOWLEDGE_DIRECTORIES=new Set(["generated","runbooks","scratch","temp","temporary","vendor"]);
function graphExcluded(type:string,path:string,bundle:string):boolean{return ["log","tracker profile"].includes(type.toLowerCase())||["runbook","handoff","session","temporary","scratch"].some(marker=>type.toLowerCase().includes(marker))||path.slice(bundle.length+1).split("/").slice(0,-1).some(part=>EXCLUDED_KNOWLEDGE_DIRECTORIES.has(part.toLowerCase()));}
export async function checkKnowledge(root:string,bundle:string,focus?:string,depth=1,limit=40,graphOnly=false,additionalBundles:string[]=[]):Promise<OperationOutcome>{
  const rel=safeRelative(bundle),directory=repositoryPath(root,rel);
  if(!existsSync(directory)||(await stat(directory)).isFile())return out({result:"knowledge-checked",bundle:rel,conformant:false,errors:[{path:rel,message:"Knowledge bundle is not a directory"}]},3);
  const bundles=[...new Set([rel,...additionalBundles.map(safeRelative)])].sort((a,b)=>b.length-a.length);
  for(const left of bundles)for(const right of bundles)if(left!==right&&left.startsWith(`${right}/`))throw new Error("Relationship bundles must not overlap.");
  const allFiles:string[]=[];for(const selected of bundles){const location=repositoryPath(root,selected);if(!existsSync(location)||(await stat(location)).isFile())return out({result:"knowledge-checked",conformant:false,errors:[{path:selected,message:"Relationship bundle is not a directory"}]},3);allFiles.push(...(await walk(location,".md")).map(path=>`${selected}/${path}`));}
  const ownerBundle=(file:string)=>bundles.find(selected=>file.startsWith(`${selected}/`))!;
  const files=allFiles.filter(path=>!["index.md","log.md"].includes(basename(path)));
  const errors:Record<string,string>[]=[],warnings:Record<string,string>[]=[],concepts:Record<string,unknown>[]=[],bodies=new Map<string,string>(),governed=new Set<string>();
  for(const file of files)try{
    const text=await readFile(repositoryPath(root,file),"utf8"),meta=okfMetadata(text);
    if(typeof meta.type!=="string"||!meta.type.trim()){errors.push({path:file,message:"type must be a non-empty string"});continue;}
    for(const message of checkMetadata(meta))warnings.push({path:file,message});
    concepts.push({path:file,type:meta.type,title:meta.title,description:meta.description,navigation:meta.navigation??null,...knowledgeSignals(meta)});
    if(!graphExcluded(meta.type,file,ownerBundle(file))){governed.add(file);bodies.set(file,text);}
  }catch(error){errors.push({path:file,message:String(error)});}
  for(const file of allFiles.filter(file=>["index.md","log.md"].includes(basename(file))))try{
    const text=await readFile(repositoryPath(root,file),"utf8");
    if(basename(file)==="index.md"&&text.startsWith("---")){if(file!==`${ownerBundle(file)}/index.md`)errors.push({path:file,message:"Only the bundle-root index may contain frontmatter"});else okfMetadata(text);}
    if(basename(file)==="log.md")for(const match of text.matchAll(/^##\s+(.+)$/gm))if(!/^\d{4}-\d\d-\d\d\s*$/.test(match[1]!))errors.push({path:file,message:"Log date headings must use YYYY-MM-DD"});
  }catch(error){errors.push({path:file,message:String(error)});}
  const formatConformant=!errors.length;
  const links=new Map<string,Set<string>>([...governed].map(file=>[file,new Set<string>()]));
  const directed:{source:string;target:string}[]=[],externalReferences:{source:string;target:string}[]=[];
  for(const [file,text] of bodies)for(const target of knowledgeLinks(file,text,ownerBundle(file))){
    if(target!==file&&governed.has(target)){links.get(file)!.add(target);links.get(target)!.add(file);directed.push({source:file,target});}
    else{externalReferences.push({source:file,target});try{if(!existsSync(repositoryPath(root,target)))warnings.push({path:file,message:`unresolved relationship: ${target}`});}catch{warnings.push({path:file,message:"relationship target is outside repository"});}}
  }
  let componentCount=0;const seen=new Set<string>();
  for(const file of governed)if(!seen.has(file)){componentCount++;const queue=[file];while(queue.length){const current=queue.pop()!;if(seen.has(current))continue;seen.add(current);queue.push(...links.get(current)??[]);}}
  const orphans=governed.size>1?[...governed].filter(file=>!links.get(file)?.size):[];
  for(const path of orphans)errors.push({path,message:"durable knowledge graph contains an orphan concept"});
  if(componentCount>1)errors.push({path:rel,message:`durable knowledge graph has ${componentCount} disconnected components`});
  const ranked=[...concepts].sort((a,b)=>{const prominence=(concept:Record<string,unknown>)=>{const navigation=concept.navigation as {role?:string}|null;return navigation?.role==="entry-point"?3:navigation?.role==="foundational"?2:0;};return prominence(b)-prominence(a)||(links.get(String(b.path))?.size??0)-(links.get(String(a.path))?.size??0)||String(a.path).localeCompare(String(b.path));});
  let selected:string[];
  if(focus){const target=bundles.some(selected=>focus.startsWith(`${selected}/`))?safeRelative(focus):`${rel}/${safeRelative(focus)}`;if(!governed.has(target))return out({result:"knowledge-focus-missing",focus:target},2);const reached=new Set([target]);let frontier=[target];for(let level=0;level<Math.min(3,depth);level++){const next:string[]=[];for(const path of frontier)for(const linked of links.get(path)??[])if(!reached.has(linked)){reached.add(linked);next.push(linked);}frontier=next;}selected=[target,...ranked.map(concept=>String(concept.path)).filter(path=>path!==target&&reached.has(path))].slice(0,limit);
  }else selected=ranked.slice(0,limit).map(concept=>String(concept.path));
  const chosen=new Set(selected),clusters=new Map<string,number>();for(const concept of concepts){const directory=relative(rel,join(String(concept.path),"..")).replaceAll("\\","/")||".";clusters.set(directory,(clusters.get(directory)??0)+1);}
  const graph={focus:focus??null,depth,nodes:selected.map(path=>({...concepts.find(concept=>concept.path===path),degree:links.get(path)?.size??0})),edges:directed.filter(edge=>chosen.has(edge.source)&&chosen.has(edge.target)).slice(0,500),clusters:[...clusters].map(([path,count])=>({path,concepts:count})).sort((a,b)=>b.concepts-a.concepts||a.path.localeCompare(b.path)).slice(0,limit),externalReferences:externalReferences.filter(edge=>chosen.has(edge.source)).slice(0,100),omittedConcepts:concepts.length-selected.length,authority:"derived-navigation",graphValidationScope:bundles.length===1?rel:bundles,executionValidationOwner:"okf-tasks"};
  return out({result:graphOnly?"knowledge-graph":"knowledge-checked",bundle:rel,conformant:!errors.length,okfConformant:formatConformant,graphConformant:componentCount<=1,conceptCount:concepts.length,governedConceptCount:governed.size,componentCount,orphans,...graphOnly?{}:{concepts},graph,errors,warnings},errors.length?3:0);
}
function indexDirectories(root:string,rel:string,concepts:{path:string}[]):string[]{
  const directories=new Set<string>([rel]);
  for(const concept of concepts){let directory=relative(root,join(root,concept.path,"..")).replaceAll("\\","/");while(directory.startsWith(rel)&&!directories.has(directory)){directories.add(directory);directory=relative(root,join(root,directory,"..")).replaceAll("\\","/");}}
  return [...directories].sort();
}
export async function buildIndexes(root:string,bundle:string,force=false):Promise<OperationOutcome>{
  const checked=await checkKnowledge(root,bundle);if(checked.exitCode)return checked;
  const rel=safeRelative(bundle),concepts=checked.payload.concepts as {path:string;title?:string;description?:string}[];
  const marker="<!-- Generated by engineering-workflow OKF knowledge index builder. -->",legacyMarker="<!-- Generated by repo-knowledge-engineering OKF index builder. -->";
  const ordered=indexDirectories(root,rel,concepts),conflicts:string[]=[];
  let declaredVersion="0.2";try{const index=okfMetadata(await readFile(repositoryPath(root,`${rel}/index.md`),"utf8"));if(index.okf_version!==undefined)declaredVersion=String(index.okf_version);}catch{/* New bundles target current OKF; existing declarations are preserved. */}
  for(const directory of ordered){const target=repositoryPath(root,`${directory}/index.md`);if(existsSync(target)){const content=await readFile(target,"utf8");if(!content.includes(marker)&&!content.includes(legacyMarker))conflicts.push(`${directory}/index.md`);}}
  if(conflicts.length&&!force)return out({result:"knowledge-index-conflict",paths:conflicts},3);
  const written:string[]=[];
  for(const directory of ordered){
    const direct=concepts.filter(concept=>relative(directory,concept.path).replaceAll("\\","/").split("/").length===1);
    const children=ordered.filter(other=>other!==directory&&relative(directory,other).replaceAll("\\","/").split("/").length===1&&other.startsWith(`${directory}/`));
    const lines=[...(directory===rel?["---",`okf_version: ${JSON.stringify(declaredVersion)}`,"---",""]:[]),marker,GENERATED_COMMENT,""];
    if(direct.length){lines.push("# Concepts","");for(const concept of direct)lines.push(`- [${typeof concept.title==="string"&&concept.title.trim()||basename(concept.path,".md")}](${basename(concept.path)}) - ${typeof concept.description==="string"&&concept.description.trim()||"No description provided."}`);lines.push("");}
    if(children.length){lines.push("# Directories","");for(const child of children){const name=basename(child);lines.push(`- [${name.replaceAll(/[-_]/g," ")}](${name}/) - Knowledge concepts in the ${name} group.`);}lines.push("");}
    if(!direct.length&&!children.length)lines.push("# Knowledge Bundle","","No concepts are recorded yet.","");
    await atomicWrite(repositoryPath(root,`${directory}/index.md`),`${lines.join("\n").trimEnd()}\n`);written.push(`${directory}/index.md`);
  }
  return out({result:"knowledge-indexes-built",bundle:rel,written});
}

export async function documentationBootstrap(root:string,bundle="docs/knowledge",manifest?:unknown):Promise<OperationOutcome>{
  const rel=safeRelative(bundle),loaded=await loadManifest(root,manifest),manifestExists=loaded.present,bundleExists=existsSync(join(root,rel));
  const known=(loaded.data.knowledge??[]).map(v=>String(v.path)),freshness=await contextCheck(root,manifest).then(v=>v.payload),gaps:string[]=[];
  if(!bundleExists)gaps.push("knowledge-bundle-missing");if(!known.length)gaps.push("canonical-knowledge-unregistered");
  if((freshness.unverified as string[]).length)gaps.push("unverified-canonical-knowledge");if((freshness.stale as string[]).length)gaps.push("stale-canonical-knowledge");
  const startingState=!manifestExists?"no-rke":gaps.length?"partial-rke":"mature-rke",outcome=startingState==="no-rke"?"foundation-undetermined":startingState==="mature-rke"?"no-op":"targeted-repair";
  const documents=await walk(root,".md"),preserve=[...new Set([...known,...documents.filter(path=>path==="README.md"||path.startsWith(`${rel}/`))])].sort();
  const review=documents.filter(path=>!preserve.includes(path)&&!path.startsWith(".engineering-workflow/")).slice(0,50);
  return out({result:"documentation-bootstrap-assessed",bundle:rel,startingState,outcome,preserve,review,supersede:[],gaps,knowledgeFreshness:{fresh:freshness.freshPaths,stale:freshness.stale,unverified:freshness.unverified,missing:freshness.missing}});
}
export async function documentationAssess(root:string,base:string,manifest?:unknown):Promise<OperationOutcome>{
  const initialDelta=await gitDelta(root,base);
  if(initialDelta.code)return out({result:"documentation-assessment-failed",base,error:initialDelta.stderr},2);
  let changed:string[];
  try{changed=gitChangedPaths(root,base).filter(path=>!/(^|\/)(?:index\.md|log\.md)$/.test(path)&&!path.startsWith(".engineering-workflow/"));}
  catch(error){return out({result:"documentation-assessment-failed",base,error:String(error)},2);}
  const impact=await knowledgeImpact(root,changed,manifest),affected=impact.payload.affectedKnowledge as string[];
  let claims:Awaited<ReturnType<typeof assessClaimBindings>>|undefined;
  try{const bindings=await loadClaimBindings(root);if(bindings)claims=await assessClaimBindings(root,bindings);}
  catch(error){return out({result:"documentation-assessment-failed",base,error:`Claim bindings are invalid: ${String(error)}`},2);}
  const claimReview=claims?.some(claim=>claim.status!=="current")??false;
  const outcome=changed.length?(affected.length||claimReview?"update":"decision-required"):claimReview?"decision-required":"no-op";
  let documentationDiscovery:DocumentationDiscovery;
  try{documentationDiscovery=await discoverDocumentation(root,changed,base);}
  catch(error){return out({result:"documentation-assessment-failed",base,error:`Documentation discovery failed: ${String(error)}`},2);}
  const finalDelta=await gitDelta(root,base);
  if(finalDelta.code||finalDelta.stdout!==initialDelta.stdout)return out({result:"documentation-assessment-failed",base,error:"Repository changed during documentation discovery; assess again."},2);
  return out({result:"documentation-assessed",base,outcome,deltaDigest:sha256(initialDelta.stdout),changedPathCount:changed.length,changedPaths:changed.slice(0,20),detailsTruncated:changed.length>20,affectedKnowledge:affected,claimBindings:claims??null,documentationDiscovery,classification:outcome},changed.length||claimReview?3:0);
}
export function unreviewedDocumentation(assessment:Record<string,unknown>,reviewedDocuments:string[]):string[]{
  const reviewed=new Set(reviewedDocuments.map(safeRelative));
  return ((assessment.documentationDiscovery as DocumentationDiscovery|undefined)?.candidates??[]).map(candidate=>candidate.path).filter(path=>!reviewed.has(path));
}
export async function documentationDisposition(root:string,base:string,reviewedPaths:string[],evidence:string,reviewedDocuments:string[]=[]):Promise<OperationOutcome>{
  const assessment=await documentationAssess(root,base);
  if(assessment.exitCode===2)return out({result:"documentation-disposition-refused",error:{code:"documentation_base_invalid",details:assessment.payload}},2);
  if(assessment.payload.outcome==="no-op")return out({result:"documentation-no-material-change",base,receiptRequired:false});
  const affected=assessment.payload.affectedKnowledge as string[];
  if(affected.length)return out({result:"documentation-disposition-refused",error:{code:"documentation_affected_knowledge",affected}},3);
  const claims=assessment.payload.claimBindings as Awaited<ReturnType<typeof assessClaimBindings>>|null;
  const claimReview=claims?.filter(claim=>claim.status!=="current")??[];
  if(claimReview.length)return out({result:"documentation-disposition-refused",error:{code:"documentation_claim_review_required",claims:claimReview.map(claim=>({id:claim.id,status:claim.status}))}},3);
  const changed=gitChangedPaths(root,base).filter(path=>!/(^|\/)(?:index\.md|log\.md)$/.test(path)&&!path.startsWith(".engineering-workflow/"));
  const loaded=await loadManifest(root),registered=new Set((loaded.data.knowledge??[]).map(item=>String(item.path)));
  if(changed.some(path=>path.startsWith("docs/knowledge/")||registered.has(path)))return out({result:"documentation-disposition-refused",error:{code:"documentation_canonical_changed"}},3);
  if(changed.length>100)return out({result:"documentation-disposition-refused",error:{code:"documentation_review_unbounded",changedPathCount:changed.length}},3);
  const reviewed=[...new Set(reviewedPaths.map(safeRelative))].sort();
  if(reviewed.length!==changed.length||reviewed.some((path,index)=>path!==changed[index]))return out({result:"documentation-disposition-refused",error:{code:"documentation_review_incomplete",changedPaths:changed,reviewedPaths:reviewed}},3);
  if(evidence.trim().length<24||containsSecret(evidence))return out({result:"documentation-disposition-refused",error:{code:"documentation_evidence_insufficient"}},3);
  const unreviewed=unreviewedDocumentation(assessment.payload,reviewedDocuments);
  if(unreviewed.length)return out({result:"documentation-disposition-refused",error:{code:"documentation_candidates_unreviewed",unreviewed}},3);
  const diff=await gitDelta(root,base);if(diff.code)return out({result:"documentation-disposition-refused",error:{code:"documentation_base_invalid",message:diff.stderr.trim()}},2);
  if(sha256(diff.stdout)!==assessment.payload.deltaDigest)return out({result:"documentation-disposition-refused",error:{code:"documentation_delta_changed"}},3);
  const receipt={version:2,base,disposition:"no-canonical-update",changedPaths:changed,reviewedDocuments:[...new Set(reviewedDocuments.map(safeRelative))].sort(),evidence:evidence.trim(),deltaDigest:sha256(diff.stdout),recordedAt:utcNow()};
  const target=join(root,".engineering-workflow/documentation-receipt.json");await withFileLock(target,()=>writeJson(target,receipt));
  return out({result:"documentation-disposition-recorded",receipt});
}
export async function documentationApply(root:string,args:Record<string,unknown>):Promise<OperationOutcome>{
  const knowledgePaths=(args.knowledgePaths as string[]).map(safeRelative),readerQueries=args.readerQueries as string[],bundle=String(args.bundle);
  const readerScopes=[...new Set(((args.scopes as string[]|undefined)??[]).map(scope=>{const path=safeRelative(scope).replace(/\/+$/,"");repositoryPath(root,path);return path;}))].sort();
  for(const path of knowledgePaths)if(!existsSync(repositoryPath(root,path)))return out({result:"documentation-apply-failed",error:{code:"documentation_knowledge_missing",message:`Knowledge path does not exist: ${path}`}},2);
  const checked=await checkKnowledge(root,bundle);
  if(checked.exitCode)return out({result:"documentation-apply-failed",error:{code:"documentation_bundle_invalid",message:"The canonical knowledge bundle is not conformant.",details:checked.payload}},3);
  const assessment=await documentationAssess(root,String(args.base),args.manifest),affected=assessment.payload.affectedKnowledge as string[]|undefined;
  if(assessment.exitCode===2)return out({result:"documentation-apply-failed",error:{code:"documentation_base_invalid",details:assessment.payload}},2);
  const claimReview=((assessment.payload.claimBindings as Awaited<ReturnType<typeof assessClaimBindings>>|null)??[]).filter(claim=>claim.status!=="current");
  if(claimReview.length)return out({result:"documentation-apply-failed",error:{code:"documentation_claim_review_required",claims:claimReview.map(claim=>({id:claim.id,status:claim.status}))}},3);
  const uncovered=(affected??[]).filter(path=>!knowledgePaths.includes(path));
  if(uncovered.length)return out({result:"documentation-apply-failed",error:{code:"documentation_affected_uncovered",uncovered}},3);
  const reviewedDocuments=[...new Set([...knowledgePaths,...((args.reviewedDocuments as string[]|undefined)??[]).map(safeRelative)])].sort();
  const unreviewed=unreviewedDocumentation(assessment.payload,reviewedDocuments);
  if(unreviewed.length)return out({result:"documentation-apply-failed",error:{code:"documentation_candidates_unreviewed",unreviewed}},3);
  const {RepositoryEngine}=await import("./repository-engine.js"),engine=await RepositoryEngine.open(root),readerChecks:Record<string,unknown>[]=[];
  try{for(const query of readerQueries){const matches=await engine.search(query,5,readerScopes),rank=matches.findIndex(match=>knowledgePaths.includes(String(match.path)));readerChecks.push({query,scopes:readerScopes,status:rank>=0?"passed":"failed",rank:rank>=0?rank+1:null,rankedPaths:matches.map(match=>match.path)});}}finally{engine.close();}
  if(readerChecks.some(check=>check.status==="failed"))return out({result:"documentation-apply-failed",error:{code:"documentation_reader_check_failed",message:"An affected canonical concept was not in the first five results."},readerChecks},3);
  const diff=await gitDelta(root,String(args.base));if(diff.code)return out({result:"documentation-apply-failed",error:{code:"documentation_base_invalid",message:diff.stderr.trim()}},2);
  if(sha256(diff.stdout)!==assessment.payload.deltaDigest)return out({result:"documentation-apply-failed",error:{code:"documentation_delta_changed"}},3);
  const presence=manifestPresence(root,args.manifest),target=presence.target,receiptPath=repositoryPath(root,".engineering-workflow/documentation-receipt.json");let receipt:Record<string,unknown>={};
  try{await withFileLock(target,async()=>{const original=existsSync(target)?await readFile(target,"utf8"):undefined,originalReceipt=existsSync(receiptPath)?await readFile(receiptPath,"utf8"):undefined;
    const legacyPath=presence.legacyTarget,originalLegacy=existsSync(legacyPath)?await readFile(legacyPath,"utf8"):undefined;
    const indexPaths=indexDirectories(root,safeRelative(bundle),checked.payload.concepts as {path:string}[]).map(directory=>repositoryPath(root,`${directory}/index.md`));
    const indexRelatives=indexPaths.map(path=>relativePosix(root,path)),ownLock=[relativePosix(root,`${target}.lock`)];
    const unaffected=await gitDelta(root,String(args.base),indexRelatives,ownLock);
    if(unaffected.code)throw new Error("Unable to fingerprint source before index generation.");
    const originalIndexes=await Promise.all(indexPaths.map(async path=>({path,bytes:existsSync(path)?await readFile(path,"utf8"):undefined})));
    try{const loaded=await loadManifest(root,args.manifest),data=loaded.data;for(const path of knowledgePaths){const item=(data.knowledge??[]).find(entry=>entry.path===path);if(!item)throw new Error(`Knowledge path is not registered: ${path}`);const identities=await identitiesForEntry(root,item);if(identities.length<2)throw new Error(`Knowledge path has no resolved bound source: ${path}`);item.verified={verifiedAt:utcNow(),evidence:String(args.evidence),sourceIdentities:identities};}
      data.revision=(data.revision??0)+1;validateManifest(data);await writeJson(repositoryPath(root,presence.path),data);if(loaded.legacy)await unlink(repositoryPath(root,".polaralias/repo-context.json"));
      const index=await buildIndexes(root,bundle);if(index.exitCode)throw new Error(`Index generation failed: ${JSON.stringify(index.payload)}`);
      const freshness=await contextCheck(root,args.manifest);if(freshness.exitCode)throw new Error(`Knowledge freshness remains unresolved: ${JSON.stringify(freshness.payload)}`);
      const unchanged=await gitDelta(root,String(args.base),indexRelatives,ownLock);
      if(unchanged.code||unchanged.stdout!==unaffected.stdout)throw new Error("Source changed during documentation apply; review it again.");
      // The manifest lock disappears on return; it is excluded only if untracked.
      const finalDelta=await gitDelta(root,String(args.base),[],ownLock);if(finalDelta.code)throw new Error("Unable to fingerprint final documentation delta.");
      receipt={base:args.base,bundle,knowledgePaths,reviewedDocuments,readerQueries,readerScopes,evidence:args.evidence,readerChecks,deltaDigest:sha256(finalDelta.stdout),recordedAt:utcNow()};
      await writeJson(receiptPath,receipt);
    }catch(error){
      for(const {path,bytes} of originalIndexes){if(bytes===undefined)await rm(path,{force:true});else await atomicWrite(path,bytes);}
      if(original===undefined)await rm(target,{force:true});else await atomicWrite(target,original);
      if(originalLegacy!==undefined&&!existsSync(legacyPath))await atomicWrite(legacyPath,originalLegacy);
      if(originalReceipt===undefined)await rm(receiptPath,{force:true});else await atomicWrite(receiptPath,originalReceipt);
      throw error;
    }
  });}catch(error){return out({result:"documentation-apply-failed",error:{code:error instanceof RkeError?error.code:"documentation_transaction_failed",message:String(error)}},2);}
  return out({result:"documentation-applied",knowledgeFreshness:"fresh",readerChecks,receipt});
}

export async function coordination(root:string,manifest:string,plan=false):Promise<OperationOutcome>{
  const rel=safeRelative(manifest),data=YAML.parse(await readFile(repositoryPath(root,rel),"utf8")) as Record<string,unknown>;
  const lanes=Array.isArray(data?.lanes)?data.lanes as Record<string,unknown>[]:[],errors:Record<string,string>[]=[],owned=new Map<string,string>();
  if(!lanes.length)errors.push({path:rel,message:"At least one owned lane is required."});
  const base=typeof data?.base==="string"?data.base:"",baseRevision=base?git(root,"rev-parse","--verify",base):{code:1,stdout:"",stderr:"missing base"};
  if(baseRevision.code||!baseRevision.stdout.trim()||git(root,"cat-file","-t",baseRevision.stdout.trim()).stdout.trim()!=="commit")errors.push({path:rel,message:"Manifest needs an explicit, resolvable base commit/ref."});
  const commands:string[][]=[],container=resolve(root,"..",".rke-worktrees"),names=new Set<string>(),branches=new Set<string>(),targets=new Set<string>();
  for(const lane of lanes){
    const name=String(lane.name??""),branch=String(lane.branch??lane.name??"");
    if(!/^[a-z0-9][a-z0-9_-]*$/i.test(name))errors.push({path:rel,message:"Each lane needs a safe unique name."});
    if(!branch||git(root,"check-ref-format","--branch",branch).code)errors.push({path:rel,message:`Lane ${name} needs a valid branch.`});
    if(branch&&git(root,"show-ref","--verify","--quiet",`refs/heads/${branch}`).code===0)errors.push({path:rel,message:`Lane ${name} branch already exists; allocation must not overwrite it.`});
    if(names.has(name)||branches.has(branch))errors.push({path:rel,message:`Duplicate lane name or branch: ${name}.`});names.add(name);branches.add(branch);
    const paths=Array.isArray(lane.paths)?lane.paths as string[]:[];
    if(!paths.length)errors.push({path:rel,message:`Lane ${name} needs owned paths.`});
    for(const path of paths){const normalized=safeRelative(path);for(const [prior,owner] of owned)if(normalized===prior||normalized.startsWith(`${prior}/`)||prior.startsWith(`${normalized}/`))errors.push({path:normalized,message:`overlaps lanes ${owner} and ${name}`});owned.set(normalized,name);}
    const target=resolve(root,String(lane.worktree??`../.rke-worktrees/${slug(name)}`));
    if(target===resolve(root)||target.startsWith(`${resolve(root)}${sep}`))errors.push({path:rel,message:`Lane ${name} worktree must be outside the primary checkout.`});
    if(!target.startsWith(`${container}${sep}`))errors.push({path:rel,message:`Lane ${name} worktree must stay in the sibling worktree container.`});
    if(targets.has(target)||existsSync(target))errors.push({path:rel,message:`Lane ${name} worktree target is already occupied.`});targets.add(target);
    const dependencies=Array.isArray(lane.dependsOn)?lane.dependsOn as string[]:[];
    for(const dependency of dependencies)if(!lanes.some(other=>other.name===dependency)||dependency===name)errors.push({path:rel,message:`Lane ${name} has an invalid dependency: ${dependency}.`});
    commands.push(["git","worktree","add","-b",branch,target,base]);
  }
  const adjacency=new Map(lanes.map(lane=>[String(lane.name),Array.isArray(lane.dependsOn)?lane.dependsOn as string[]:[]]));
  const visiting=new Set<string>(),visited=new Set<string>();const visit=(name:string):void=>{if(visiting.has(name)){errors.push({path:rel,message:`Dependency cycle at ${name}.`});return;}if(visited.has(name))return;visiting.add(name);for(const item of adjacency.get(name)??[])if(adjacency.has(item))visit(item);visiting.delete(name);visited.add(name);};for(const name of adjacency.keys())visit(name);
  const payload:Record<string,unknown>={result:plan?"coordination-planned":"coordination-validated",manifest:rel,base,baseRevision:baseRevision.code?null:baseRevision.stdout.trim(),valid:!errors.length,errors,lanes};if(plan)payload.commands=errors.length?[]:commands;
  return out(payload,errors.length?3:0);
}
export { hostRecipe } from "./host-profile.js";
export { installHost } from "./host-lifecycle.js";
