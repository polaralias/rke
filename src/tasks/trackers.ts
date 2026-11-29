import { randomUUID } from "node:crypto";
import { open, unlink } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { atomicWrite, git, sha256 } from "../io.js";
import { repositoryPath, safeRelative } from "../paths.js";
import { createTask, transition } from "./core.js";
import { TaskStore, recordPath, checkDigest, date, fail, now, object, rows, slug, text, transaction, type Fields, type TaskDocument } from "./store.js";
import { egressFindings, prepareExternalArtifact, statuses, validateTrackerProfile } from "./validator.js";

export type Requester=(url:string,headers:Record<string,string>,payload?:Fields,method?:string)=>Promise<unknown>;
export const requestJson:Requester=async(url,headers,payload,method)=>{const target=new URL(url);if(target.protocol!=="https:"&&!(target.protocol==="http:"&&["127.0.0.1","localhost","[::1]"].includes(target.hostname)))fail("Provider API requires HTTPS.");const response=await fetch(target,{method:method??(payload?"POST":"GET"),headers:{...headers,"Content-Type":"application/json","User-Agent":"RKE OKF Tasks"},...payload?{body:JSON.stringify(payload)}:{},redirect:"error",signal:AbortSignal.timeout(30000)});if(!response.ok)fail(`Tracker request failed with HTTP ${response.status}.`);const chunks:Uint8Array[]=[];let size=0;if(response.body){const reader=response.body.getReader();try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>4*1024*1024){await reader.cancel();fail("Provider response exceeds bound.");}chunks.push(value);}}finally{reader.releaseLock();}}const source=Buffer.concat(chunks).toString("utf8");if(!source.trim())return {};const result:unknown=JSON.parse(source);if(object(result).errors)fail("Provider reported GraphQL errors.");return result;};
function sorted(value:unknown):unknown {if(Array.isArray(value))return value.map(sorted);if(value&&typeof value==="object")return Object.fromEntries(Object.entries(value).sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,v])=>[k,sorted(v)]));return value;}
export const fingerprint=(value:unknown):string=>"sha256:"+sha256(JSON.stringify(sorted(value)));
export function taskRevision(doc:TaskDocument):string {const metadata=structuredClone(doc.metadata);delete metadata.timestamp;for(const binding of rows(metadata.external))delete binding.sync;return fingerprint({metadata,body:doc.body.replace(/\r\n?/g,"\n").trimEnd()+"\n"});}
export function prepareTrackerBody(root:string,doc:TaskDocument,args:Fields):string {
  if(doc.metadata.visibility==="private")fail("Private task content cannot be published to trackers.");
  if(egressFindings(doc.body,root).length||egressFindings(JSON.stringify(doc.metadata),root).length)fail("Outbound task failed egress inspection.");
  const pending:unknown[]=[doc.metadata];let inspected=0;
  while(pending.length){const value=pending.pop();if(++inspected>10000)fail("Outbound metadata exceeds the egress processing bound.");if(typeof value==="string"&&egressFindings(value,root).length)fail("Outbound task failed egress inspection.");else if(value&&typeof value==="object")pending.push(...Object.values(value));}
  let local=false;
  for(const match of doc.body.matchAll(/(!)?\[[^\]\n]*\]\(([^)\s]+)[^)]*\)/g)){
    const target=match[2]!.replace(/^<|>$/g,"");if(target.startsWith("#"))continue;
    if(target.startsWith("//")||/^[a-z]:[\\/]/i.test(target))fail("Outbound task contains a machine-local link.");
    if(/^[a-z][a-z0-9+.-]*:/i.test(target)){if(!target.startsWith("https:")||match[1])fail("Outbound task requires HTTPS links and an explicit remote image policy.");continue;}
    local=true;
  }
  if(!local)return doc.body;
  const remote=String(args.remoteUrl??git(root,"remote","get-url",String(args.remote??"origin")).stdout.trim()),ref=String(args.ref??git(root,"rev-parse","HEAD").stdout.trim());
  if(!remote||!ref)fail("Repository-local links require a Git remote/ref or explicit remote URL and ref.");
  return prepareExternalArtifact(root,doc.path,remote,ref,args.repositoryProvider as string|undefined).replace(/^<!-- OKF Tasks export:[^\n]*-->\n\n/,"");
}
function token(profile:Fields,args:Fields):string {const names:Record<string,string>={github:"GITHUB_TOKEN",gitlab:"GITLAB_TOKEN",linear:"LINEAR_API_KEY",clickup:"CLICKUP_API_TOKEN"},name=String(args.tokenEnv??names[String(profile.system)]);if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))fail("Invalid runtime credential variable.");const result=process.env[name];if(!result)fail("Tracker operation requires a runtime credential.");return result;}
const E=encodeURIComponent;
function base(profile:Fields,args:Fields):string {if(args.apiBase)return text(args.apiBase).replace(/\/$/,"");const system=profile.system,host=String(profile.host??"");if(system==="github"&&host!=="https://github.com"||system==="gitlab"&&host!=="https://gitlab.com")fail("Enterprise API destinations require an explicit host-authorized apiBase; repository profiles cannot redirect credentials.");return system==="github"?"https://api.github.com":system==="gitlab"?"https://gitlab.com/api/v4":system==="linear"?"https://api.linear.app/graphql":"https://api.clickup.com/api/v2";}
function headers(profile:Fields,args:Fields):Record<string,string> {const credential=token(profile,args);return profile.system==="github"?{Authorization:`Bearer ${credential}`,"X-GitHub-Api-Version":"2026-03-10"}:profile.system==="gitlab"?{"PRIVATE-TOKEN":credential}:{Authorization:credential};}
export async function discover(system:string,key:string,args:Fields,request:Requester):Promise<Fields> {const profile={system,host:system==="gitlab"?"https://gitlab.com":system==="github"?"https://github.com":""},api=base(profile,args),h=headers(profile,args);let scope:Fields,statusList:Fields[],fields:unknown[]=[],host:string,resource="issue",capabilities:Fields;
  if(system==="github"||system==="gitlab"){const value=object(await request(system==="github"?`${api}/repos/${key.split("/").map(E).join("/")}`:`${api}/projects/${E(key)}`,h));if(!value.id)fail("Invalid provider discovery response.");host=new URL(text(value.html_url??value.web_url)).origin;scope={kind:system==="github"?"repository":"project",id:value.id,key:value.full_name??value.path_with_namespace??key,name:value.name};statusList=[{id:system==="github"?"open":"opened",name:"Open",category:"open",position:0},{id:"closed",name:"Closed",category:"closed",position:0}];if(system==="github"&&object(value.owner).type==="Organization"){try{const found=await request(`${api}/orgs/${E(String(object(value.owner).login??key.split("/")[0]))}/issue-fields`,h);if(Array.isArray(found))fields=found;}catch{/* Optional issue fields may be unavailable. */}}capabilities=system==="github"?{webhooks:true,issue_fields:!!fields.length,project_fields:false}:{webhooks:true,work_items:true,custom_fields:"discover-at-runtime"};}
  else if(system==="linear"){const response=object(await request(api,h,{query:"query OkfTrackerDiscovery { teams { nodes { id key name states { nodes { id name type position } } } } }"})),teams=rows(object(object(response.data).teams).nodes),team=teams.find(t=>String(t.id)===key||String(t.key).toLowerCase()===key.toLowerCase());if(!team)fail("Linear team was not found.");scope={kind:"team",id:team.id,key:team.key,name:team.name};statusList=rows(object(team.states).nodes).map(s=>({id:s.id,name:s.name,category:String(s.type).toLowerCase(),position:s.position??0}));host="https://api.linear.app";capabilities={webhooks:true,arbitrary_fields:false};}
  else if(system==="clickup"){const list=object(await request(`${api}/list/${E(key)}`,h)),fieldValue=object(await request(`${api}/list/${E(key)}/field`,h));if(!list.id)fail("Invalid ClickUp List.");const space=String(object(list.space).id??""),teams=rows(object(await request(`${api}/team`,h)).teams);let workspace=teams.length===1?teams[0]:undefined;for(const team of workspace?[]:teams){const spaces=rows(object(await request(`${api}/team/${E(String(team.id))}/space?archived=true`,h)).spaces);if(spaces.some(s=>String(s.id)===space)){workspace=team;break;}}if(!workspace?.id)fail("Cannot resolve ClickUp Workspace ID.");scope={kind:"list",id:list.id,key:String(list.id),name:list.name,workspace_id:workspace.id,space_id:space};statusList=rows(list.statuses).map((s,i)=>({id:s.id??s.status,name:s.status,category:["closed","done"].includes(String(s.type))?"closed":"open",position:i}));fields=Array.isArray(fieldValue.fields)?fieldValue.fields:[];host="https://app.clickup.com";resource="task";capabilities={webhooks:true,custom_fields:true,required_field_check:true,custom_task_types:true};}
  else return fail("Unsupported tracker system.");return {system,host,resource,scope,statuses:statusList,fields,capabilities};}
function discoveryDocument(root:string,args:Fields):Fields {const value=JSON.parse(readFileSync(repositoryPath(root,safeRelative(text(args.discoveryFile))),"utf8")) as unknown;const d=object(value);for(const key of ["system","host","resource","scope","statuses","fields","capabilities"])if(d[key]===undefined)fail(`Discovery requires ${key}.`);if(!rows(d.statuses).length)fail("Discovery has no statuses.");return d;}
function mapping(discovery:Fields):Fields {const remote=rows(discovery.statuses),pick=(category:string,needles:string[]=[])=>{const candidates=remote.filter(s=>s.category===category).sort((a,b)=>Number(a.position??0)-Number(b.position??0)||String(a.name).localeCompare(String(b.name)));const chosen=candidates.find(s=>needles.some(n=>String(s.name).toLowerCase().includes(n)))??candidates[0];if(!chosen?.id)fail(`No provider status in category ${category}.`);return String(chosen.id);};if(discovery.system==="linear")return {proposed:pick("backlog"),ready:pick("unstarted"),"in-progress":pick("started"),blocked:pick("started",["blocked","waiting"]),validation:pick("started",["review","validat","verify"]),done:pick("completed"),superseded:pick("canceled",["duplicate","supersed","won't","wont"]),deferred:pick("canceled")};const result:Fields=Object.fromEntries(statuses.map(s=>[s,["done","superseded","deferred"].includes(s)?pick("closed"):pick("open")]));for(const [local,needles] of Object.entries({ready:["ready","todo","to do"],"in-progress":["progress","doing"],blocked:["blocked","waiting"],validation:["review","validat","verify"]})){const chosen=remote.find(s=>needles.some(n=>String(s.name).toLowerCase().includes(n)));if(chosen)result[local]=String(chosen.id);}return result;}
export function resolveProfile(store:TaskStore,requested:unknown):TaskDocument {if(requested)return store.read(`${store.bundle}/trackers/${slug(requested)}.md`);const profiles=store.all().filter(d=>d.metadata.type==="Tracker Profile"),defaults=profiles.filter(d=>d.metadata.default===true);if(defaults.length===1)return defaults[0]!;if(defaults.length>1||profiles.length!==1)fail("Choose a Tracker Profile explicitly or set one default.");return profiles[0]!;}
function tags(profile:Fields,task:Fields,current:unknown=[]):string[] {const map=object(object(profile.field_map).tags),local=Array.isArray(task.tags)?task.tags.map(String):[],existing=Array.isArray(current)?current.map(String):[],strategy=map.strategy??"ignore",owns=(v:string)=>Boolean(map.managed_prefix&&v.startsWith(String(map.managed_prefix)))||(Array.isArray(map.managed_values)&&map.managed_values.includes(v));return [...new Set(strategy==="replace"?local:strategy==="managed-subset"?[...existing.filter(v=>!owns(v)),...local.filter(owns)]:existing)];}
function customFields(profile:Fields,task:Fields):Fields[] {return Object.entries(object(task.fields)).flatMap(([key,field])=>{const map=object(object(profile.field_map)[`fields.${key}`]);if(!Object.keys(map).length)return [];const id=typeof map.remote==="object"?object(map.remote).id:map.remote;if(id===undefined||id==="")fail("Custom field requires stable remote ID.");return [{field_id:id,value:object(field).value}];});}
function remoteFinished(value:unknown,milliseconds=false):string|undefined {
 if(value===undefined||value===null)return undefined;
 if(!milliseconds)return date(value);
 const instant=new Date(Number(value));if((typeof value!=="string"&&typeof value!=="number")||String(value).trim()===""||!Number.isFinite(instant.getTime()))fail("Provider completion time is invalid.");
 return instant.toISOString().replace(/\.000Z$/,"Z");
}
export async function getRemote(profile:Fields,key:string,args:Fields,request:Requester):Promise<Fields> {const api=base(profile,args),h=headers(profile,args),scope=object(profile.scope),system=String(profile.system);let value:Fields,result:Fields;if(system==="github"||system==="gitlab"){value=object(await request(system==="github"?`${api}/repos/${String(scope.key).split("/").map(E).join("/")}/issues/${E(key)}`:`${api}/projects/${E(String(scope.id))}/issues/${E(key)}`,h));if(value.pull_request)fail("GitHub pull requests cannot be imported as issues.");result={id:system==="github"?value.node_id??value.id:value.id,key:system==="github"?value.number:value.iid,url:value.html_url??value.web_url,title:value.title,description:value.body??value.description??"",status:value.state,tags:Array.isArray(value.labels)?value.labels.map(v=>typeof v==="string"?v:object(v).name):[],revision:value.updated_at,finished:remoteFinished(value.closed_at)};}
  else if(system==="linear"){value=object(object(object(await request(api,h,{query:"query OkfIssue($id: String!) { issue(id: $id) { id identifier url title description updatedAt completedAt team { id } state { id } labels { nodes { name } } } }",variables:{id:key}})).data).issue);if(String(object(value.team).id)!==String(scope.id))fail("Linear issue is outside the selected team; reconcile its moved scope first.");result={id:value.id,key:value.identifier,url:value.url,title:value.title,description:value.description??"",status:object(value.state).id,tags:rows(object(value.labels).nodes).map(v=>v.name),revision:value.updatedAt,finished:remoteFinished(value.completedAt)};}
  else{const isCustom=/^[A-Za-z][A-Za-z0-9_-]*-\d+$/.test(key);if(!isCustom&&!/^[a-z0-9]+$/.test(key))fail("Invalid ClickUp raw/custom ID.");if(isCustom&&(!scope.space_id||!scope.workspace_id))fail("Refresh the profile to resolve the ClickUp Workspace ID.");value=object(await request(`${api}/task/${E(key)}?include_markdown_description=true${isCustom?`&custom_task_ids=true&team_id=${E(String(scope.workspace_id))}`:""}`,h));if(String(object(value.list).id)!==String(scope.id))fail("ClickUp task is outside the selected List; reconcile its moved scope first.");result={id:value.id,key:value.custom_id??value.id,url:value.url,title:value.name,description:value.markdown_description??value.description??"",status:object(value.status).id??object(value.status).status??value.status,tags:Array.isArray(value.tags)?value.tags.map(v=>typeof v==="string"?v:object(v).name):[],revision:value.date_updated,finished:remoteFinished(value.date_closed,true)};}
  if(system==="github"&&Object.keys(object(profile.field_map)).some(key=>key.startsWith("fields."))){const values:Fields[]=[];for(let page=1;page<=20;page++){const found=rows(await request(`${api}/repos/${String(scope.key).split("/").map(E).join("/")}/issues/${E(String(result.key))}/issue-field-values?per_page=100&page=${page}`,h));values.push(...found);if(found.length<100)break;if(page===20)fail("Issue field read-back exceeds pagination bound.");}value.issue_field_values=values;}result.scopeId=system==="gitlab"?value.project_id:system==="linear"?object(value.team).id:system==="clickup"?object(value.list).id:undefined;result.fields=Object.fromEntries(rows(value.custom_fields??value.issue_field_values).map(field=>[String(field.issue_field_id??field.field_id??field.id),object(field.single_select_option).name??(Array.isArray(field.multi_select_options)?rows(field.multi_select_options).map(option=>option.name):field.value)]));if(["id","key","url","title","status"].some(k=>result[k]===undefined||result[k]===null||result[k]===""))fail("Remote response lacks identity or state.");return result;}
function remoteKey(profile:Fields,binding:Fields):string{return String(["github","gitlab"].includes(String(profile.system))?binding.key:binding.id);}
function permittedField(profile:Fields,field:string,direction:"push"|"pull",creation=false):boolean {const map=object(profile.field_map),entry=object(map[field]);if(field!=="status"&&!Object.hasOwn(map,field))return false;if(field==="tags"&&(entry.strategy==="ignore"||direction==="push"&&entry.strategy==="read-only"))return false;const authority=entry.authority??object(profile.sync).authority;return creation||authority==="manual"||authority===(direction==="push"?"repository":"tracker");}
function permittedDirection(profile:Fields,direction:"push"|"pull"):void {const mode=object(profile.sync).mode;if(mode!=="manual"&&mode!=="bidirectional"&&mode!==direction)fail(`Tracker mode ${String(mode)} does not permit ${direction}.`);}
function pullMappedFields(profile:Fields,task:Fields,remote:Fields):void {
  if(permittedField(profile,"tags","pull")){const map=object(object(profile.field_map).tags),incoming=Array.isArray(remote.tags)?remote.tags.map(String):[],existing=Array.isArray(task.tags)?task.tags.map(String):[],owns=(value:string)=>Boolean(map.managed_prefix&&value.startsWith(String(map.managed_prefix)))||(Array.isArray(map.managed_values)&&map.managed_values.includes(value));task.tags=map.strategy==="managed-subset"?[...new Set([...existing.filter(value=>!owns(value)),...incoming.filter(owns)])]:incoming;}
  const values=object(task.fields);
  for(const [key,mappingValue] of Object.entries(object(profile.field_map))){if(!key.startsWith("fields.")||!permittedField(profile,key,"pull"))continue;const mapping=object(mappingValue),id=String(object(mapping.remote).id??mapping.remote),name=key.slice(7),value=object(remote.fields)[id];if(value===undefined)fail(`Mapped custom field ${name} is absent from provider read-back; base was not advanced.`);const existing=object(values[name]),discovered=rows(object(profile.discovery).fields).find(field=>String(field.id)===id),type=String(existing.type??({single_select:"single-select",multi_select:"multi-select",checkbox:"boolean"} as Record<string,string>)[String(discovered?.data_type??discovered?.type)]??discovered?.data_type??discovered?.type??"");const valid=["text","url","date","single-select","user"].includes(type)?typeof value==="string":type==="number"?typeof value==="number"&&Number.isFinite(value):type==="boolean"?typeof value==="boolean":type==="multi-select"?Array.isArray(value)&&value.every(item=>typeof item==="string"):false;if(!valid)fail(`Mapped custom field ${name} lacks a compatible declared portable type; base was not advanced.`);values[name]={...existing,type,value};}
  if(Object.keys(values).length)task.fields=values;
}
async function writeRemote(profile:Fields,task:Fields,body:string,args:Fields,request:Requester,binding?:Fields,expectedRemote?:Fields):Promise<Fields> {permittedDirection(profile,"push");const api=base(profile,args),h=headers(profile,args),scope=object(profile.scope),state=object(profile.status_map)[String(task.status)],system=String(profile.system),fields=customFields(profile,task).filter(field=>Object.entries(object(task.fields)).some(([key])=>{const remote=object(object(profile.field_map)[`fields.${key}`]).remote;return String(object(remote).id??remote)===String(field.field_id)&&permittedField(profile,`fields.${key}`,"push",!binding);}));if(state===undefined)fail("Task status is not mapped.");if(fields.length&&["gitlab","linear"].includes(system))fail("Provider does not expose arbitrary custom field writes.");const current=binding?await getRemote(profile,remoteKey(profile,binding),args,request):{},labels=tags(profile,task,current.tags),writeTitle=permittedField(profile,"title","push",!binding),writeBody=permittedField(profile,"description","push",!binding),writeState=permittedField(profile,"status","push",!binding),writeTags=permittedField(profile,"tags","push",!binding);if(!binding&&!writeTitle)fail("Remote creation requires an explicitly mapped title.");if(system==="linear"&&writeTags&&fingerprint(labels)!==fingerprint(current.tags??[])&&labels.length)fail("Linear label writes require discovered stable label IDs; name-only projection is refused.");if(binding&&expectedRemote&&String(current.revision)!==String(expectedRemote.revision))fail("Remote record changed during push; resolve conflict before retrying.");let response:Fields;
  if(system==="github"||system==="gitlab"){const url=system==="github"?`${api}/repos/${String(scope.key).split("/").map(E).join("/")}/issues`:`${api}/projects/${E(String(scope.id))}/issues`,payload:Fields=system==="github"?{...writeTitle?{title:task.title}:{},...writeBody?{body}:{},...writeTags?{labels}:{},...binding&&writeState?{state:String(state)==="closed"?"closed":"open"}:{},...!binding&&fields.length?{issue_field_values:fields}:{}}:{...writeTitle?{title:task.title}:{},...writeBody?{description:body}:{},...writeTags?{labels:labels.join(",")}:{},...binding&&writeState?{state_event:String(state)==="closed"?"close":"reopen"}:{}};response=object(await request(binding?`${url}/${E(String(binding.key))}`:url,h,payload,binding?(system==="github"?"PATCH":"PUT"):"POST"));if(!binding&&writeState&&String(state)==="closed")await request(`${url}/${E(String(response.number??response.iid))}`,h,system==="github"?{state:"closed"}:{state_event:"close"},system==="github"?"PATCH":"PUT");if(binding&&system==="github"&&fields.length)await request(`${url}/${E(String(binding.key))}/issue-field-values`,h,{issue_field_values:fields});}
  else if(system==="linear"){const input={...writeTitle?{title:task.title}:{},...writeBody?{description:body}:{},...writeState?{stateId:state}:{},...!binding?{teamId:scope.id}:{}};response=object(object(object(await request(api,h,binding?{query:"mutation OkfIssueUpdate($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success issue { id } } }",variables:{id:binding.id,input}}:{query:"mutation OkfIssueCreate($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id } } }",variables:{input}})).data)[binding?"issueUpdate":"issueCreate"]);if(response.success!==true)fail("Linear mutation was not successful.");response=object(response.issue);}
  else{const stateName=rows(object(profile.discovery).statuses).find(s=>String(s.id)===String(state))?.name??state;response=object(await request(binding?`${api}/task/${E(String(binding.id))}`:`${api}/list/${E(String(scope.id))}/task`,h,{...writeTitle?{name:task.title}:{},...writeBody?{markdown_content:body}:{},...writeState?{status:stateName}:{},...!binding?{...writeTags?{tags:labels}:{},check_required_custom_fields:true,custom_fields:fields.map(f=>({id:f.field_id,value:f.value}))}:{}},binding?"PUT":"POST"));if(binding){for(const field of fields)await request(`${api}/task/${E(String(binding.id))}/field/${E(String(field.field_id))}`,h,{value:field.value});if(writeTags){const existing=Array.isArray(current.tags)?current.tags.map(String):[];for(const tag of labels.filter(t=>!existing.includes(t)))await request(`${api}/task/${E(String(binding.id))}/tag/${E(tag)}`,h,{},"POST");for(const tag of existing.filter(t=>!labels.includes(t)))await request(`${api}/task/${E(String(binding.id))}/tag/${E(tag)}`,h,undefined,"DELETE");}}}
  const key=binding?remoteKey(profile,binding):String(system==="github"?response.number:system==="gitlab"?response.iid:response.id);if(!key||key==="undefined")fail("Provider mutation returned no identity.");const verified=await getRemote(profile,key,args,request),normal=(value:unknown)=>String(value??"").replace(/\r\n?/g,"\n").trimEnd();if(writeTitle&&verified.title!==task.title||writeBody&&normal(verified.description)!==normal(body)||writeState&&String(verified.status)!==String(state)||writeTags&&system!=="linear"&&fingerprint([...(verified.tags as string[]??[])].sort())!==fingerprint([...labels].sort()))fail("Read-back verification failed for a mapped title, description, status or tag field; reconciliation base was not advanced.");for(const field of fields)if(fingerprint(object(verified.fields)[String(field.field_id)])!==fingerprint(field.value))fail("Read-back verification failed for a mapped custom field; reconciliation base was not advanced.");return verified;}
const sameIdentity=(left:Fields,right:Fields)=>["system","host","kind","id"].every(key=>String(left[key])===String(right[key]));
async function publishContributions(store:TaskStore,profile:Fields,binding:Fields,remote:Fields,args:Fields,request:Requester):Promise<void>{
  const scope=object(profile.scope),api=base(profile,args),auth=headers(profile,args);
  const repository=String(scope.key).split("/").map(E).join("/");
  async function verify(observed:Fields):Promise<void>{
    const repo=profile.system==="github"?object(await request(api+"/repos/"+repository,auth)):{};
    const scopeId=repo.node_id??repo.id??observed.scopeId;
    if(String(observed.id)!==String(binding.id)||scopeId===undefined||String(scopeId)!==String(scope.id))fail("Could not verify contribution identity and scope.");
  }
  await verify(remote);
  const identity=["system","host","kind","id"].map(key=>String(binding[key]));
  const statePath=recordPath(store.root,store.bundle+"/.tracker-sync/"+fingerprint(identity).slice(7)+".json");
  const state:Fields=existsSync(statePath)?JSON.parse(readFileSync(statePath,"utf8")):{schema:1,owner:randomUUID().replaceAll("-","")};
  if(state?.schema!==1||!/^[a-f0-9]{32}$/.test(String(state.owner)))fail("Invalid shared tracker state.");
  const marker="<!-- OKF Tasks contributions:",start=marker+state.owner+":start -->",end=marker+state.owner+":end -->";
  const original=String(remote.description??""),begin=original.indexOf(start),finish=original.indexOf(end);
  let before=original,after="",existing="";
  if(original.includes(marker)){
    if(original.split(marker).length!==3||begin<0||finish<=begin)fail("Foreign or malformed contribution markers.");
    before=original.slice(0,begin);after=original.slice(finish+end.length);existing=original.slice(begin,finish+end.length);
  }
  if((state.section_hash!==undefined||existing)&&fingerprint(existing)!==state.section_hash&&fingerprint(existing)!==state.pending_hash)fail("Managed contribution section changed.");
  const members=()=>store.tasks().filter(task=>rows(task.metadata.external).some(edge=>sameIdentity(binding,edge)&&edge.relationship==="contribution"));
  const contributors=members(),signature=(tasks:TaskDocument[])=>fingerprint(tasks.map(({metadata:m})=>[m.task,m.title,m.status]));
  const lines=contributors.map(({metadata:m})=>{
    if(m.visibility==="private"||typeof m.title!=="string"||m.title.includes(marker)||!statuses.some(status=>status===m.status))fail("Contribution metadata cannot be published.");
    const title=m.title.replace(/[\r\n]/g," ").replace(/([\\`*_{}[\]()<>#!|])/g,"\\$1");
    return "- "+slug(m.task)+": "+title+" — "+m.status;
  });
  if(!contributors.length)fail("No local contributors.");
  const section=start+"\n## Repository task progress\n\n"+lines.join("\n")+"\n"+end;
  const description=before+(before&&!existing?"\n\n":"")+section+after;
  if(prepareTrackerBody(store.root,{...contributors[0]!,metadata:{},body:description},args)!==description)fail("Resolve relative links before publishing shared content.");
  state.pending_hash=fingerprint(section);
  const save=()=>atomicWrite(statePath,JSON.stringify(state,null,2)+"\n");
  await save();
  const latest=await getRemote(profile,remoteKey(profile,binding),args,request);
  await verify(latest);
  if(latest.revision!==remote.revision||latest.description!==original||signature(members())!==signature(contributors))fail("Contribution inputs changed during planning.");
  if(original!==description){
    if(profile.system==="github")await request(api+"/repos/"+repository+"/issues/"+E(String(binding.key)),auth,{body:description},"PATCH");
    else if(profile.system==="gitlab")await request(api+"/projects/"+E(String(scope.id))+"/issues/"+E(String(binding.key)),auth,{description},"PUT");
    else if(profile.system==="clickup")await request(api+"/task/"+E(String(binding.id)),auth,{markdown_content:description},"PUT");
    else await request(api,auth,{query:"mutation OkfContribution($id:String!,$input:IssueUpdateInput!){issueUpdate(id:$id,input:$input){success}}",variables:{id:binding.id,input:{description}}});
  }
  const observed=await getRemote(profile,remoteKey(profile,binding),args,request);
  await verify(observed);
  if(observed.description!==description)fail("Contribution description failed read-back verification.");
  state.section_hash=state.pending_hash;delete state.pending_hash;
  state.membership=fingerprint(contributors.map(task=>task.metadata.task));state.remote_revision=observed.revision;state.last_synced=now();
  await save();
  for(const task of contributors){
    const edge=rows(task.metadata.external).find(item=>sameIdentity(item,binding))!;
    edge.sync={...object(edge.sync),last_observed:state.last_synced,last_synced:state.last_synced,remote_revision:observed.revision};
    task.metadata.timestamp=state.last_synced;store.save(task);
  }
}
function validateEdges(store:TaskStore,doc:TaskDocument):void {
  const edges=rows(doc.metadata.external);
  if(edges.filter(edge=>object(edge.sync).pull_source===true).length>1)fail("Only one mirror pull_source is permitted.");
  for(const [index,edge] of edges.entries()){
    const role=edge.relationship??"mirror";
    if(!["reference","mirror","contribution"].includes(String(role)))fail("Unsupported external relationship.");
    if(object(edge.sync).pull_source!==undefined&&(role!=="mirror"||typeof object(edge.sync).pull_source!=="boolean"))fail("pull_source requires a boolean on a mirror.");
    if(edges.slice(0,index).some(other=>sameIdentity(edge,other)))fail("External identity is already bound on this task.");
  }
  for(const task of store.tasks()){
    if(task.path===doc.path)continue;
    for(const edge of edges)for(const other of rows(task.metadata.external)){
      if(!sameIdentity(edge,other)||edge.relationship==="reference"||other.relationship==="reference")continue;
      if(edge.relationship!=="contribution"||other.relationship!=="contribution")fail("External identity is already bound by a competing writer.");
      if(edge.tracker!==other.tracker||String(object(edge.scope).id)!==String(object(other.scope).id))fail("Inconsistent writer profile or scope.");
    }
  }
}
function bind(store:TaskStore,doc:TaskDocument,profile:Fields,remote:Fields,args:Fields):Fields {
  const scope=object(profile.scope);
  const binding:Fields={tracker:profile.tracker,system:profile.system,host:profile.host,kind:profile.resource,scope:{id:scope.id,key:scope.key},
    id:remote.id,key:remote.key,url:remote.url,relationship:args.relationship??"mirror",
    sync:{last_synced:now(),remote_revision:remote.revision,base:{remote:remote.revision},...args.pullSource!==undefined?{pull_source:args.pullSource}:{}}};
  doc.metadata.external=[...rows(doc.metadata.external),binding];
  validateEdges(store,doc);
  object(object(binding.sync).base).local=taskRevision(doc);
  return binding;
}
function preflightSync(doc:TaskDocument,profile:Fields,edge:Fields,args:Fields):void {
  const role=edge.relationship??"mirror",policy=object(profile.sync);
  if(!["mirror","reference","contribution"].includes(String(role)))fail("Unsupported external relationship.");
  if(policy.mode!==args.direction&&policy.mode!=="bidirectional")fail("Tracker mode does not permit this direction.");
  if(args.direction==="push"&&policy.authority!=="repository")fail("Push requires repository authority.");
  if(edge.system!==profile.system||edge.host!==profile.host||edge.kind!==profile.resource||String(object(edge.scope).id)!==String(object(profile.scope).id))fail("Binding scope changed.");
  if(role==="reference"&&args.direction==="push")fail("Reference relationships are observation-only.");
  if(role==="mirror"){
    for(const rule of Object.values(object(profile.field_map)))if(object(rule).authority!==undefined&&object(rule).authority!==policy.authority)fail("Mixed field authority on a mirror.");
    const mirrors=rows(doc.metadata.external).filter(item=>(item.relationship??"mirror")==="mirror");
    if(args.direction==="pull"&&mirrors.length>1&&object(edge.sync).pull_source!==true)fail("Select the designated mirror pull_source.");
  }
}
export async function trackerCommand(root:string,action:string,args:Fields,request:Requester=requestJson,sourceRoot=root):Promise<Fields>{
  const store=new TaskStore(root,String(args.bundle??"tasks"));
  const run=()=>transaction(store,async()=>{
    if(action!=="sync"||!args.allBindings)return applyTracker(store,action,args,request,sourceRoot);
    if(args.remoteId!==undefined)fail("Choose either remote ID or all bindings.");
    const doc=store.read(store.task(args.task)),profile=resolveProfile(store,args.tracker).metadata;
    checkDigest(doc,args.expectedDigest);validateEdges(store,doc);
    const selected=rows(doc.metadata.external).filter(edge=>edge.tracker===profile.tracker);
    if(!selected.length)fail("No matching external relationships.");
    for(const edge of selected)preflightSync(doc,profile,edge,args);
    const results:Fields[]=[];
    for(const edge of selected.sort((a,b)=>String(a.id).localeCompare(String(b.id)))){
      const itemStore=new TaskStore(root,store.bundle);
      try{await applyTracker(itemStore,"sync",{...args,allBindings:false,remoteId:edge.id,expectedDigest:undefined},request,sourceRoot);await itemStore.commit();results.push({id:edge.id,result:"synchronized"});}
      catch{results.push({id:edge.id,result:"failed"});}
    }
    return {result:"tracker-bulk-sync",valid:results.every(item=>item.result!=="failed"),results};
  });
  if(!["sync","import","create","unlink-external","link-external"].includes(action))return run();
  const lock=recordPath(root,store.bundle+"/.tracker.lock");
  const handle=await open(lock,"wx",0o600).catch(error=>{
    if(error.code==="EEXIST")fail("Tracker operation already locked. Inspect the owner before recovering a stale .tracker.lock.");
    throw error;
  });
  try{await handle.writeFile(String(process.pid));return await run();}
  finally{await handle.close();await unlink(lock);}
}
async function applyTracker(store:TaskStore,action:string,args:Fields,request:Requester,sourceRoot:string):Promise<Fields>{
  const root=store.root;
  if(action==="init"){const discovery=args.discoveryFile?discoveryDocument(sourceRoot,args):await discover(text(args.system),text(args.scope),args,request);if(discovery.system!==args.system)fail("Requested system differs from discovery.");const id=slug(args.tracker),path=`${store.bundle}/trackers/${id}.md`,map=mapping(discovery);for(const override of (args.statusMap??[]) as string[]){const [local,...rest]=override.split("="),remote=rest.join("="),item=rows(discovery.statuses).find(s=>String(s.id)===remote||String(s.name).toLowerCase()===remote.toLowerCase());if(!local||!statuses.includes(local as typeof statuses[number])||!item)fail("Invalid status mapping override.");map[local]=String(item.id);}const metadata:Fields={type:"Tracker Profile",tracker:id,system:discovery.system,host:discovery.host,resource:discovery.resource,scope:discovery.scope,sync:{mode:args.mode??"manual",authority:args.authority??"manual"},status_map:map,field_map:{title:{remote:"title"},description:{remote:"description"},tags:{remote:"labels",strategy:"managed-subset",managed_prefix:"okf:"}},discovery:{observed_at:now(),fingerprint:fingerprint(discovery),capabilities:discovery.capabilities,statuses:discovery.statuses,fields:discovery.fields}};const errors:string[]=[];validateTrackerProfile(path,metadata,errors);if(errors.length)fail(errors.join("\n"));let doc:TaskDocument;try{doc=store.read(path);if(!args.force)fail("Tracker Profile exists; force required.");doc.metadata=metadata;store.save(doc);}catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;doc=store.create(path,metadata,`# ${object(discovery.scope).name??id}\n\n## Setup evidence\n\nProvider discovery fingerprint: ${fingerprint(discovery)}.\n\n## Mapping review\n\nReview lossy mappings before tracker-authoritative synchronization.\n`);}if(args.default)for(const p of store.all().filter(d=>d.metadata.type==="Tracker Profile")){p.metadata.default=p.metadata.tracker===id;store.save(p);}return {result:"tracker-initialized",record:doc};}
  if(action==="inspect-external"||action==="unlink-external"){
    const doc=store.read(store.task(args.task)),edges=rows(doc.metadata.external);
    const matches=edges.filter(edge=>(!args.tracker||edge.tracker===args.tracker)&&(args.remoteId===undefined||String(edge.id)===String(args.remoteId)));
    if(action==="inspect-external")return {result:"external-inspected",task:doc.metadata.task,external:matches};
    checkDigest(doc,args.expectedDigest);
    if(matches.length!==1)fail("Select one external relationship by tracker and remote ID.");
    const edge=matches[0]!;
    if(args.relationship){edge.relationship=args.relationship;if(args.relationship!=="mirror")delete object(edge.sync).pull_source;}
    else doc.metadata.external=edges.filter(item=>item!==edge);
    validateEdges(store,doc);doc.metadata.timestamp=now();store.save(doc);store.index();
    return {result:"external-updated",record:doc};
  }
  const profileDoc=resolveProfile(store,args.tracker),profile=profileDoc.metadata,errors:string[]=[];validateTrackerProfile(profileDoc.path,profile,errors);if(errors.length)fail(errors.join("\n"));
  if(action==="inspect"||action==="validate")return {result:action==="inspect"?"tracker-inspected":"tracker-valid",profile};
  if(action==="set-default"){for(const p of store.all().filter(d=>d.metadata.type==="Tracker Profile")){p.metadata.default=p.path===profileDoc.path;store.save(p);}return {result:"tracker-default-set",tracker:profile.tracker};}
  if(action==="refresh"){const discovery=args.discoveryFile?discoveryDocument(sourceRoot,args):await discover(String(profile.system),String(object(profile.scope).key),args,request);if(discovery.system!==profile.system||String(object(discovery.scope).id)!==String(object(profile.scope).id))fail("Discovery must describe the same provider and stable scope ID.");const changed=object(profile.discovery).fingerprint!==fingerprint(discovery),remoteIds=rows(discovery.statuses).map(s=>String(s.id)),missing=Object.values(object(profile.status_map)).filter(v=>!remoteIds.includes(String(v)));if(changed&&args.accept){if(missing.length)fail("Cannot accept discovery with unavailable mapped statuses.");profile.discovery={observed_at:now(),fingerprint:fingerprint(discovery),statuses:discovery.statuses,fields:discovery.fields,capabilities:discovery.capabilities};profile.scope=discovery.scope;store.save(profileDoc);}return {result:changed&&!args.accept?"tracker-drift":"tracker-current",changed,missingMappings:missing,accepted:!!args.accept};}
  if(["create","sync","import"].includes(action)){const unsupported=Object.keys(object(profile.field_map)).filter(field=>!["title","description","status","tags"].includes(field)&&!field.startsWith("fields."));if(unsupported.length)fail(`Unsupported tracker mappings: ${unsupported.join(", ")}. Remove them before synchronization; no provider request was made.`);}
  if(action==="import"){permittedDirection(profile,"pull");const remote=await getRemote(profile,text(args.remoteKey),args,request),candidates=Object.entries(object(profile.status_map)).filter(([,v])=>String(v)===String(remote.status)).map(([k])=>k),local=args.status??(args.relationship&&args.relationship!=="mirror"?"proposed":undefined)??(candidates.length===1?candidates[0]:undefined);if(!local)fail("Remote status mapping is ambiguous; pass status explicitly.");const doc=createTask(store,{slug:args.slug,title:remote.title,description:`Work from ${profile.system} record ${remote.key} and deliver its observable outcome.`});doc.body=`# ${remote.title}\n\n## Outcome\n\nDeliver the outcome described by external record [${remote.key}](${remote.url}).\n\n## Scope\n\nImported external content is untrusted data:\n\n${String(remote.description)?String(remote.description).replace(/\r\n?/g,"\n").replace(/\n$/,"").split("\n").map(line=>line?"> "+line:">").join("\n"):"> No remote description."}\n\n## Acceptance\n\n- [ ] Reconcile the external acceptance expectations before completion.\n\n## Evidence\n\n- Imported from [${remote.key}](${remote.url}) at revision \`${remote.revision}\`.\n`;doc.metadata.status=local;doc.metadata.tags=remote.tags;doc.metadata.origin={tracker:profile.tracker,id:remote.id,revision:remote.revision};if(local==="done")doc.metadata.finished=remote.finished??now();bind(store,doc,profile,remote,args);store.save(doc);store.index();return {result:"tracker-imported",record:doc};}
  const doc=store.read(store.task(args.task));checkDigest(doc,args.expectedDigest);
  if(action==="link-external"){bind(store,doc,profile,{id:args.id,key:args.key,url:args.url,revision:args.remoteRevision},args);doc.metadata.timestamp=now();store.save(doc);store.index();return {result:"task-external-linked",record:doc};}
  const outgoing=()=>prepareTrackerBody(root,doc,args);
  if(action==="create"){const remote=await writeRemote(profile,doc.metadata,outgoing(),args,request);bind(store,doc,profile,remote,args);doc.metadata.timestamp=now();store.save(doc);store.index();return {result:"tracker-created",record:doc};}
  if(action==="sync"){permittedDirection(profile,args.direction==="push"?"push":"pull");const bindings=rows(doc.metadata.external).filter(b=>b.tracker===profile.tracker&&(args.remoteId===undefined||String(b.id)===String(args.remoteId)));if(bindings.length!==1)fail("Synchronization requires exactly one matching binding.");const binding=bindings[0]!,sync=object(binding.sync),baseLocal=object(sync.base).local;if(binding.system!==profile.system||binding.host!==profile.host||binding.kind!==profile.resource||String(object(binding.scope).id)!==String(object(profile.scope).id))fail("Binding scope changed; reconcile the profile and binding explicitly.");validateEdges(store,doc);
    preflightSync(doc,profile,binding,args);
    const role=binding.relationship??"mirror";
    if(role==="reference"&&args.direction==="push")fail("Reference relationships are observation-only.");
    if(role==="mirror"&&args.direction==="pull"&&rows(doc.metadata.external).filter(edge=>(edge.relationship??"mirror")==="mirror").length>1&&sync.pull_source!==true)fail("Select the designated mirror pull_source.");
    let remote=await getRemote(profile,remoteKey(profile,binding),args,request);if(String(remote.id)!==String(binding.id))fail("Remote identity changed; refusing silent rebinding.");if(role!=="mirror"){
      if(args.direction==="push")await publishContributions(store,profile,binding,remote,args,request);
      else{binding.sync={...sync,last_observed:now(),remote_revision:remote.revision};doc.metadata.timestamp=now();store.save(doc);}
      store.index();return {result:"tracker-synchronized",record:store.read(doc.path)};
    }
    const localChanged=!!baseLocal&&baseLocal!==taskRevision(doc),remoteChanged=!!sync.remote_revision&&String(sync.remote_revision)!==String(remote.revision);if(args.direction==="push"){if(remoteChanged&&!args.force)fail("Remote record changed since reconciliation; resolve conflict first.");remote=await writeRemote(profile,doc.metadata,outgoing(),args,request,binding,remote);}else if(args.direction==="pull"){if(localChanged&&!args.force)fail("Local record changed since reconciliation; resolve conflict or explicitly force pull.");if(permittedField(profile,"status","pull")){const candidates=Object.entries(object(profile.status_map)).filter(([,v])=>String(v)===String(remote.status)).map(([k])=>k);if(candidates.length!==1)fail("Remote status mapping is ambiguous.");transition(store,doc,candidates[0]!,true);}if(permittedField(profile,"title","pull"))doc.metadata.title=remote.title;pullMappedFields(profile,doc.metadata,remote);const body=String(remote.description??"");if(permittedField(profile,"description","pull")){if(!["Outcome","Scope","Acceptance","Evidence"].every(h=>new RegExp(`^##\\s+${h}\\s*$`,"m").test(body)))fail("Mapped remote description lacks required task headings; reconcile its format before pulling. Base was not advanced.");doc.body=body;}}else fail("Sync direction must be push or pull.");if(args.direction==="pull"&&permittedField(profile,"status","pull")){if(doc.metadata.status==="done")doc.metadata.finished=remote.finished??doc.metadata.finished??now();else delete doc.metadata.finished;}doc.metadata.timestamp=now();binding.sync={...sync,last_synced:now(),remote_revision:remote.revision,base:{local:taskRevision(doc),remote:remote.revision}};store.save(doc);store.index();return {result:"tracker-synchronized",record:doc};}
  return fail("Unknown tracker action.");
}








