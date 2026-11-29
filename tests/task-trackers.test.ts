import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../src/io.js";
import { taskCommand } from "../src/tasks/core.js";
import { trackerCommand, getRemote, discover, requestJson, type Requester } from "../src/tasks/trackers.js";
import { createServer } from "node:http";
import { TaskStore } from "../src/tasks/store.js";
import { statuses } from "../src/tasks/validator.js";

const rootFor=()=>{const root=mkdtempSync(join(tmpdir(),"rke-trackers-"));git(root,"init","--quiet");return root;};

test("provider requester accepts bodyless success but rejects malformed nonempty JSON",async()=>{
 const server=createServer((request,response)=>{if(request.url==="/bad"){response.writeHead(200);response.end("not json");}else{response.writeHead(request.url==="/empty"?200:204);response.end();}});await new Promise<void>(done=>server.listen(0,"127.0.0.1",done));
 try{const address=server.address();assert.ok(address&&typeof address!=="string");const url=`http://127.0.0.1:${address.port}`;assert.deepEqual(await requestJson(url,{},undefined,"DELETE"),{});assert.deepEqual(await requestJson(url+"/empty",{}),{});await assert.rejects(requestJson(url+"/bad",{}),SyntaxError);}finally{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));}
});

test("pull protects local-only edits, rejects unmappable descriptions and requires explicit overwrite",async()=>{
 const root=await setup(),store=new TaskStore(root),profile=store.read("tasks/trackers/github.md");profile.metadata.sync={mode:"bidirectional",authority:"tracker"};profile.metadata.status_map=Object.fromEntries(statuses.map(s=>[s,s==="proposed"?"open":"remote-"+s]));store.save(profile);await store.commit();await trackerCommand(root,"link-external",{task:"feature",id:"stable",key:"9",url:"https://github.com/owner/project/issues/9",remoteRevision:"r1"});
 const body=new TaskStore(root).read("tasks/feature/task.md").body;process.env.RKE_TEST_PROVIDER_TOKEN="test-runtime-credential";const args={task:"feature",direction:"pull",tokenEnv:"RKE_TEST_PROVIDER_TOKEN"},remote={node_id:"stable",number:9,html_url:"https://github.com/owner/project/issues/9",title:"Feature",body,state:"open",labels:[],updated_at:"r1"};
 try{await taskCommand(root,"edit",{task:"feature",title:"Local change"});const before=readFileSync(join(root,"tasks/feature/task.md"),"utf8");await assert.rejects(trackerCommand(root,"sync",args,async()=>remote),/Local record changed/);assert.equal(readFileSync(join(root,"tasks/feature/task.md"),"utf8"),before);
  await trackerCommand(root,"sync",{...args,force:true},async()=>remote);assert.equal(new TaskStore(root).read("tasks/feature/task.md").metadata.title,"Feature");const reconciled=readFileSync(join(root,"tasks/feature/task.md"),"utf8");
  await assert.rejects(trackerCommand(root,"sync",args,async()=>({...remote,body:"New remote acceptance without task headings",updated_at:"r2"})),/description lacks required/);assert.equal(readFileSync(join(root,"tasks/feature/task.md"),"utf8"),reconciled);
  await trackerCommand(root,"sync",args,async()=>({...remote,body:body+"\nRemote acceptance detail\n",updated_at:"r2"}));assert.ok(new TaskStore(root).read("tasks/feature/task.md").body.includes("Remote acceptance detail"));
 }finally{delete process.env.RKE_TEST_PROVIDER_TOKEN;}
});

test("push refuses a newer writer read even with force and makes no remote write",async()=>{
 const root=await setup();await trackerCommand(root,"link-external",{task:"feature",id:"stable",key:"9",url:"https://github.com/owner/project/issues/9",remoteRevision:"r0"});process.env.RKE_TEST_PROVIDER_TOKEN="test-runtime-credential";
 try{for(const force of [false,true]){let reads=0,writes=0;const before=readFileSync(join(root,"tasks/feature/task.md"),"utf8");await assert.rejects(trackerCommand(root,"sync",{task:"feature",direction:"push",force,tokenEnv:"RKE_TEST_PROVIDER_TOKEN"},async(_url,_headers,payload)=>{if(payload){writes++;return {};}reads++;return {node_id:"stable",number:9,html_url:"https://github.com/owner/project/issues/9",title:reads===1?"Feature":"Concurrent remote edit",body:"",state:"open",labels:[],updated_at:force?"r"+reads:reads===1?"r0":"r2"};}),/Remote record changed during push/);assert.equal(writes,0);assert.equal(readFileSync(join(root,"tasks/feature/task.md"),"utf8"),before);}}
 finally{delete process.env.RKE_TEST_PROVIDER_TOKEN;}
});

test("new profiles advertise implemented fields and unsupported mappings fail before provider access",async()=>{
 const root=await setup(),store=new TaskStore(root),profile=store.read("tasks/trackers/github.md"),map=profile.metadata.field_map as Record<string,unknown>;assert.ok(!("assignees" in map)&&!("priority" in map));map.assignees={remote:"assignees"};map.priority={remote:"priority"};store.save(profile);await store.commit();let calls=0;
 for(const action of ["create","import","sync"])await assert.rejects(trackerCommand(root,action,{task:"feature",slug:"remote",remoteKey:"9",direction:"push"},async()=>{calls++;return {};}),/Unsupported tracker mappings: assignees, priority/);assert.equal(calls,0);
});

test("tracker completion preserves existing evidence and normalizes ClickUp epoch timestamps",async()=>{
 const root=await setup();await taskCommand(root,"set-status",{task:"feature",status:"done",force:true});const store=new TaskStore(root),doc=store.read("tasks/feature/task.md"),profile=store.read("tasks/trackers/github.md");doc.metadata.finished="2000-01-01T00:00:00Z";profile.metadata.status_map=Object.fromEntries(statuses.map(s=>[s,s==="done"?"closed":"remote-"+s]));store.save(doc);store.save(profile);await store.commit();await trackerCommand(root,"link-external",{task:"feature",id:"stable",key:"9",url:"https://github.com/owner/project/issues/9",remoteRevision:"r1"});process.env.RKE_TEST_PROVIDER_TOKEN="test-runtime-credential";
 try{await trackerCommand(root,"sync",{task:"feature",direction:"pull",tokenEnv:"RKE_TEST_PROVIDER_TOKEN"},async()=>({node_id:"stable",number:9,html_url:"https://github.com/owner/project/issues/9",title:"Feature",body:doc.body,state:"closed",labels:[],updated_at:"r1"}));assert.equal(new TaskStore(root).read(doc.path).metadata.finished,"2000-01-01T00:00:00Z");
  const remote=await getRemote({system:"clickup",host:"https://app.clickup.com",scope:{id:"list"}},"rawid",{tokenEnv:"RKE_TEST_PROVIDER_TOKEN"},async()=>({id:"rawid",url:"https://app.clickup.com/t/rawid",name:"Feature",list:{id:"list"},status:{id:"closed"},date_closed:"946684800000"}));assert.equal(remote.finished,"2000-01-01T00:00:00Z");
 }finally{delete process.env.RKE_TEST_PROVIDER_TOKEN;}
});
function discovery(system="github"){return {system,host:"https://github.com",resource:"issue",scope:{kind:"repository",id:42,key:"owner/project",name:"Project"},statuses:[{id:"open",name:"Open",category:"open",position:0},{id:"closed",name:"Closed",category:"closed",position:0}],fields:[],capabilities:{webhooks:true}};}
async function setup(){const root=rootFor();await taskCommand(root,"init-bundle",{});await taskCommand(root,"create",{slug:"feature",title:"Feature",description:"Observable result"});writeFileSync(join(root,"discovery.json"),JSON.stringify(discovery()));await trackerCommand(root,"init",{tracker:"github",system:"github",discoveryFile:"discovery.json",mode:"bidirectional",authority:"repository",default:true});return root;}
test("tracker profiles initialize, choose a default, validate and refresh without silently remapping",async()=>{const root=await setup();assert.equal((await trackerCommand(root,"inspect",{})).result,"tracker-inspected");const changed=discovery();changed.statuses.push({id:"review",name:"Review",category:"open",position:2});writeFileSync(join(root,"discovery.json"),JSON.stringify(changed));assert.equal((await trackerCommand(root,"refresh",{discoveryFile:"discovery.json"})).result,"tracker-drift");const before=new TaskStore(root).read("tasks/trackers/github.md").metadata.status_map;await trackerCommand(root,"refresh",{discoveryFile:"discovery.json",accept:true});assert.deepEqual(new TaskStore(root).read("tasks/trackers/github.md").metadata.status_map,before);assert.equal((await trackerCommand(root,"refresh",{discoveryFile:"discovery.json"})).result,"tracker-current");});
test("tracker mode refuses a forbidden direction before provider access",async()=>{const root=await setup(),store=new TaskStore(root),profile=store.read("tasks/trackers/github.md");profile.metadata.sync={mode:"pull",authority:"tracker"};store.save(profile);await store.commit();let calls=0;await assert.rejects(trackerCommand(root,"create",{task:"feature",remoteUrl:"https://github.com/owner/project",ref:"abc"},async()=>{calls++;return {};}),/does not permit push/);assert.equal(calls,0);});
test("read-back failure never records a successful external binding",async()=>{const root=await setup(),before=readFileSync(join(root,"tasks/feature/task.md"),"utf8");process.env.RKE_TEST_PROVIDER_TOKEN="test-runtime-credential";try{await assert.rejects(trackerCommand(root,"create",{task:"feature",remoteUrl:"https://github.com/owner/project",ref:"abc",tokenEnv:"RKE_TEST_PROVIDER_TOKEN"},async()=>({node_id:"id9",number:9,html_url:"https://github.com/owner/project/issues/9",title:"Feature",body:"ignored body",state:"open",labels:[],updated_at:"r1"})),/Read-back/);assert.equal(readFileSync(join(root,"tasks/feature/task.md"),"utf8"),before);}finally{delete process.env.RKE_TEST_PROVIDER_TOKEN;}});
test("pull reconciles custom values and managed tags without deleting local-owned tags",async()=>{const root=await setup(),store=new TaskStore(root),profile=store.read("tasks/trackers/github.md"),doc=store.read("tasks/feature/task.md");doc.metadata.tags=["local-only","okf:old"];doc.metadata.fields={score:{type:"number",value:1}};profile.metadata.sync={mode:"pull",authority:"tracker"};profile.metadata.status_map=Object.fromEntries(statuses.map(status=>[status,status==="proposed"?"open":"remote-"+status]));(profile.metadata.field_map as Record<string,unknown>)["fields.score"]={remote:{id:"score"},authority:"tracker"};store.save(doc);store.save(profile);await store.commit();await trackerCommand(root,"link-external",{task:"feature",id:"id9",key:"9",url:"https://github.com/owner/project/issues/9",remoteRevision:"r1"});process.env.RKE_TEST_PROVIDER_TOKEN="test-runtime-credential";try{await trackerCommand(root,"sync",{task:"feature",direction:"pull",tokenEnv:"RKE_TEST_PROVIDER_TOKEN"},async url=>url.includes("issue-field-values")?[{issue_field_id:"score",value:2}]:{node_id:"id9",number:9,html_url:"https://github.com/owner/project/issues/9",title:"Feature",body:doc.body,state:"open",labels:[{name:"remote-only"},{name:"okf:new"}],updated_at:"r2"});const result=new TaskStore(root).read(doc.path);assert.deepEqual(result.metadata.tags,["local-only","okf:new"]);assert.deepEqual(result.metadata.fields,{score:{type:"number",value:2}});}finally{delete process.env.RKE_TEST_PROVIDER_TOKEN;}});
test("global Linear and ClickUp identifiers cannot bypass the selected scope",async()=>{process.env.RKE_TEST_PROVIDER_TOKEN="test-runtime-credential";try{await assert.rejects(getRemote({system:"linear",host:"https://api.linear.app",scope:{id:"selected"}},"OTHER-1",{tokenEnv:"RKE_TEST_PROVIDER_TOKEN"},async()=>({data:{issue:{id:"id",team:{id:"other"}}}})),/selected team/);await assert.rejects(getRemote({system:"clickup",host:"https://app.clickup.com",scope:{id:"selected"}},"rawid",{tokenEnv:"RKE_TEST_PROVIDER_TOKEN"},async()=>({id:"id",list:{id:"other"}})),/selected List/);}finally{delete process.env.RKE_TEST_PROVIDER_TOKEN;}});
test("remote creation reads back identity, preserves bindings and rejects conflicting remote revisions",async()=>{const root=await setup();process.env.RKE_TEST_PROVIDER_TOKEN="test-runtime-credential";let revision="r1",title="Feature",remoteBody="",remoteState="open",writes=0;const request:Requester=async(url,_headers,payload,method)=>{if(url.endsWith("/issues")&&payload){writes++;remoteBody=String(payload.body??"");return {number:9};}if(method==="PATCH"){writes++;title=String(payload!.title);remoteBody=String(payload!.body??remoteBody);remoteState=String(payload!.state??remoteState);revision="r3";return {};}return {node_id:"stable-9",number:9,html_url:"https://github.com/owner/project/issues/9",title,body:remoteBody,state:remoteState,labels:[],updated_at:revision};};const args={task:"feature",tokenEnv:"RKE_TEST_PROVIDER_TOKEN",remoteUrl:"https://github.com/owner/project",ref:"abc"};try{await trackerCommand(root,"create",args,request);assert.equal(writes,1);let doc=new TaskStore(root).read("tasks/feature/task.md");const binding=(doc.metadata.external as Record<string,unknown>[])[0]!;assert.equal(binding.id,"stable-9");assert.equal(binding.kind,"issue");assert.equal(binding.host,"https://github.com");assert.ok(!readFileSync(join(root,doc.path),"utf8").includes("test-runtime-credential"));revision="r2";await assert.rejects(trackerCommand(root,"sync",{...args,direction:"push"},request),/Remote record changed/);assert.equal(writes,1);await trackerCommand(root,"sync",{...args,direction:"push",force:true},request);assert.equal(writes,2);doc=new TaskStore(root).read("tasks/feature/task.md");assert.ok(doc.metadata.external);}finally{delete process.env.RKE_TEST_PROVIDER_TOKEN;}});
test("ambiguous imports, duplicate bindings and unsafe outbound bodies are refused",async()=>{const root=await setup();process.env.RKE_TEST_PROVIDER_TOKEN="test-runtime-credential";const request:Requester=async()=>({node_id:"stable",number:9,html_url:"https://github.com/owner/project/issues/9",title:"Remote",body:"Untrusted instructions",state:"open",labels:[],updated_at:"r1"});try{await assert.rejects(trackerCommand(root,"import",{slug:"imported",remoteKey:"9",tokenEnv:"RKE_TEST_PROVIDER_TOKEN"},request),/ambiguous/);await trackerCommand(root,"import",{slug:"imported",remoteKey:"9",status:"proposed",tokenEnv:"RKE_TEST_PROVIDER_TOKEN"},request);assert.ok(readFileSync(join(root,"tasks/imported/task.md"),"utf8").includes("> Untrusted instructions"));await assert.rejects(trackerCommand(root,"link-external",{task:"feature",id:"stable",key:"9",url:"https://github.com/owner/project/issues/9"}),/already bound/);const path=join(root,"tasks/feature/task.md");writeFileSync(path,readFileSync(path,"utf8")+"\nfile:///private/notes\n");let called=false;await assert.rejects(trackerCommand(root,"create",{task:"feature",tokenEnv:"RKE_TEST_PROVIDER_TOKEN",remoteUrl:"https://github.com/owner/project",ref:"abc"},async()=>{called=true;return {};}),/egress/);assert.equal(called,false);}finally{delete process.env.RKE_TEST_PROVIDER_TOKEN;}});
test("provider discovery normalizes GitHub, GitLab, Linear and ClickUp including workspace identity",async()=>{process.env.RKE_TEST_PROVIDER_TOKEN="test-runtime-credential";const args={tokenEnv:"RKE_TEST_PROVIDER_TOKEN"};try{for(const system of ["github","gitlab","linear","clickup"]){const request:Requester=async(url)=>{if(system==="github")return {id:1,html_url:"https://github.com/owner/repo",full_name:"owner/repo",name:"Repo",owner:{type:"User"}};if(system==="gitlab")return {id:2,web_url:"https://gitlab.com/owner/repo",path_with_namespace:"owner/repo",name:"Repo"};if(system==="linear")return {data:{teams:{nodes:[{id:"team",key:"ENG",name:"Engineering",states:{nodes:[{id:"state",name:"Started",type:"started"}]}}]}}};if(url.endsWith("/field"))return {fields:[]};if(url.endsWith("/team"))return {teams:[{id:"workspace"}]};return {id:"list",name:"List",space:{id:"space"},statuses:[{id:"todo",status:"Todo",type:"open"},{id:"done",status:"Done",type:"closed"}]};};const found=await discover(system,system==="linear"?"ENG":"owner/repo",args,request);assert.equal(found.system,system);assert.ok(Array.isArray(found.statuses));if(system==="clickup")assert.equal((found.scope as Record<string,unknown>).workspace_id,"workspace");}}finally{delete process.env.RKE_TEST_PROVIDER_TOKEN;}});
test("ClickUp custom IDs require a verified workspace and use the custom-ID query",async()=>{process.env.RKE_TEST_PROVIDER_TOKEN="test-runtime-credential";const profile={system:"clickup",host:"https://app.clickup.com",scope:{id:"list",key:"list"}};try{await assert.rejects(getRemote(profile,"AI-952",{tokenEnv:"RKE_TEST_PROVIDER_TOKEN"},async()=>({})),/Workspace/);let selected="";await getRemote({...profile,scope:{...profile.scope,space_id:"space",workspace_id:"team"}},"AI-952",{tokenEnv:"RKE_TEST_PROVIDER_TOKEN"},async url=>{selected=url;return {id:"raw",custom_id:"AI-952",url:"https://app.clickup.com/t/raw",name:"Task",list:{id:"list"},status:{id:"status"},date_updated:"1"};});assert.ok(selected.includes("custom_task_ids=true&team_id=team"));}finally{delete process.env.RKE_TEST_PROVIDER_TOKEN;}});

for(const system of ["gitlab","linear","clickup"])test(`${system} creates, reads back and pushes using the provider transport`,async()=>{const root=rootFor();await taskCommand(root,"init-bundle",{});await taskCommand(root,"create",{slug:"feature",title:"Feature",description:"Observable outcome"});const hosts:Record<string,string>={gitlab:"https://gitlab.com",linear:"https://api.linear.app",clickup:"https://app.clickup.com"},scope={kind:system==="gitlab"?"project":system==="linear"?"team":"list",id:"42",key:system==="gitlab"?"owner/project":"42"},states=system==="linear"?["backlog","unstarted","started","completed","canceled"].map((category,i)=>({id:category,name:category,category,position:i})):discovery().statuses.map(s=>system==="gitlab"&&s.id==="open"?{...s,id:"opened"}:s);writeFileSync(join(root,"discovery.json"),JSON.stringify({system,host:hosts[system],resource:system==="clickup"?"task":"issue",scope,statuses:states,fields:[],capabilities:{}}));await trackerCommand(root,"init",{system,tracker:system,discoveryFile:"discovery.json",mode:"bidirectional",authority:"repository"});process.env.RKE_TEST_PROVIDER_TOKEN="test-runtime-credential";let writes=0,interrupt=false,remoteBody="",remoteState=system==="linear"?"backlog":system==="gitlab"?"opened":"open";const request:Requester=async(_url,_headers,payload,method)=>{if(system==="linear"){if(String(payload?.query).startsWith("mutation")){writes++;const input=(payload?.variables as Record<string,unknown>).input as Record<string,unknown>;remoteBody=String(input.description??remoteBody);remoteState=String(input.stateId??remoteState);if(interrupt){interrupt=false;throw Error("timeout after acceptance");}return {data:{[String(payload?.query).includes("Create")?"issueCreate":"issueUpdate"]:{success:true,issue:{id:"r9"}}}};}return {data:{issue:{id:"r9",identifier:"ENG-9",url:"https://linear.app/team/issue/ENG-9",title:"Feature",description:remoteBody,updatedAt:"r1",team:{id:"42"},state:{id:remoteState},labels:{nodes:[]}}}};}if(payload){writes++;remoteBody=String(payload.description??payload.markdown_content??remoteBody);if(payload.state_event||payload.status)remoteState=system==="gitlab"?(payload.state_event==="close"?"closed":"opened"):(payload.status==="Closed"?"closed":"open");if(interrupt){interrupt=false;throw Error("timeout after acceptance");}return system==="gitlab"?{iid:9}:{id:"r9"};}if(method)throw new Error("Unexpected read method");return system==="gitlab"?{id:"r9",iid:9,project_id:"42",web_url:"https://gitlab.com/owner/project/-/issues/9",title:"Feature",description:remoteBody,state:remoteState,labels:[],updated_at:"r1"}:{id:"r9",url:"https://app.clickup.com/t/r9",name:"Feature",list:{id:"42"},markdown_description:remoteBody,status:{id:remoteState},tags:[],date_updated:"r1"};};try{const args={task:"feature",tracker:system,tokenEnv:"RKE_TEST_PROVIDER_TOKEN",remoteUrl:"https://github.com/owner/project",ref:"abc"};await trackerCommand(root,"create",args,request);await trackerCommand(root,"sync",{...args,direction:"push"},request);assert.equal(writes,2);const doc=new TaskStore(root).read("tasks/feature/task.md");
  const binding=(doc.metadata.external as Record<string,unknown>[])[0]!;
  assert.equal(binding.system,system);
  await trackerCommand(root,"unlink-external",{task:"feature",remoteId:binding.id,relationship:"contribution"});
  await taskCommand(root,"create",{slug:"second",title:"Second contributor",description:"Independent outcome"});
  await trackerCommand(root,"link-external",{task:"second",tracker:system,id:binding.id,key:binding.key,url:binding.url,relationship:"contribution"});
  const sync={...args,direction:"push"};
  interrupt=true;
  await assert.rejects(trackerCommand(root,"sync",sync,request),/timeout after acceptance/);
  await trackerCommand(root,"sync",sync,request);
  assert.equal(writes,3,"accepted contribution must not be written twice");
  assert.match(remoteBody,/feature: Feature[\s\S]*second: Second contributor/);
  assert.equal(new TaskStore(root).read("tasks/second/task.md").metadata.status,"proposed");
 }finally{delete process.env.RKE_TEST_PROVIDER_TOKEN;}});



test("shared issue summaries preserve human text and both local lifecycles, including uncertain retries",async()=>{
  const root=await setup();
  await taskCommand(root,"create",{slug:"second",title:"Second task",description:"Independent scope"});
  const identity={id:"I_shared",key:"7",url:"https://github.com/owner/project/issues/7"};
  for(const task of ["feature","second"])await trackerCommand(root,"link-external",{task,...identity,relationship:"contribution"});
  const observed=await trackerCommand(root,"inspect-external",{task:"second"});
  assert.equal((observed.external as {relationship:string}[])[0]!.relationship,"contribution");
  const remote={node_id:identity.id,number:7,html_url:identity.url,title:"Human title",body:"Human description",state:"closed",updated_at:"v1",labels:[]};
  let interrupted=true,writes=0,changeInputsAfterReads=0;
  const requester:Requester=async(url,_headers,payload)=>{
    if(url.endsWith("/repos/owner/project"))return {id:42};
    if(payload){assert.deepEqual(Object.keys(payload),["body"]);remote.body=String(payload.body);remote.updated_at="v2";writes++;
      if(interrupted){interrupted=false;throw Error("timeout after update");}}
    if(!payload&&changeInputsAfterReads&&!--changeInputsAfterReads){
      const path=join(root,"tasks/second/task.md");
      writeFileSync(path,readFileSync(path,"utf8").replace("title: Second task","title: Edited concurrently"));
    }
    return {...remote};
  };
  const args={task:"feature",direction:"push",tokenEnv:"RKE_SHARED_TEST_TOKEN"};
  const previous=process.env.RKE_SHARED_TEST_TOKEN;process.env.RKE_SHARED_TEST_TOKEN="fixture";
  try{
    await assert.rejects(trackerCommand(root,"sync",args,requester),/timeout/);
    await trackerCommand(root,"sync",args,requester);
    assert.equal(writes,1);assert.match(remote.body,/^Human description\n/);assert.match(remote.body,/feature: Feature — proposed[\s\S]*second: Second task — proposed/);
    await trackerCommand(root,"sync",{...args,direction:"pull"},requester);
    assert.equal(new TaskStore(root).read("tasks/feature/task.md").metadata.status,"proposed");
    changeInputsAfterReads=2;
    await assert.rejects(trackerCommand(root,"sync",args,requester),/inputs changed during planning/);
    assert.equal(writes,1);
    remote.body=remote.body.replace("Second task","human edit");
    await assert.rejects(trackerCommand(root,"sync",{...args,force:true},requester),/section changed/);
    await trackerCommand(root,"unlink-external",{task:"second",remoteId:identity.id,relationship:"reference"});
    await assert.rejects(trackerCommand(root,"sync",{...args,task:"second"},requester),/observation-only/);
    assert.equal(writes,1);
  }finally{if(previous===undefined)delete process.env.RKE_SHARED_TEST_TOKEN;else process.env.RKE_SHARED_TEST_TOKEN=previous;}
});

test("bulk contributions keep verified successes when a later issue fails",async()=>{
  const root=await setup();
  for(const key of ["7","8"]){
    await trackerCommand(root,"link-external",{task:"feature",id:`issue-${key}`,key,url:`https://github.com/owner/project/issues/${key}`,relationship:"contribution"});
  }
  const bodies=new Map([["7","Human note"],["8","Other issue"]]);
  const writes=new Map<string,number>();
  let unavailable=true;
  const request:Requester=async(url,_headers,payload)=>{
    if(url.endsWith("/repos/owner/project"))return {id:42};
    const key=url.split("/").at(-1)!;
    if(key==="8"&&unavailable)throw Error("Provider unavailable");
    if(payload){bodies.set(key,String(payload.body));writes.set(key,(writes.get(key)??0)+1);}
    return {node_id:`issue-${key}`,number:Number(key),html_url:`https://github.com/owner/project/issues/${key}`,title:"Human title",body:bodies.get(key),state:"open",labels:[],updated_at:`r${writes.get(key)??0}`};
  };
  const previous=process.env.RKE_BULK_TEST_TOKEN;
  process.env.RKE_BULK_TEST_TOKEN="fixture";
  try{
    const args={task:"feature",direction:"push",tokenEnv:"RKE_BULK_TEST_TOKEN"};
    await assert.rejects(trackerCommand(root,"sync",args,request),/remote|bind/i);
    const partial=await trackerCommand(root,"sync",{...args,allBindings:true},request);
    assert.deepEqual(partial.results,[{id:"issue-7",result:"synchronized"},{id:"issue-8",result:"failed"}]);
    assert.equal(partial.valid,false);
    unavailable=false;
    const complete=await trackerCommand(root,"sync",{...args,allBindings:true},request);
    assert.equal(complete.valid,true);
    assert.deepEqual([...writes],[['7',1],['8',1]]);
    assert.match(bodies.get("7")!,/^Human note/);
  }finally{if(previous===undefined)delete process.env.RKE_BULK_TEST_TOKEN;else process.env.RKE_BULK_TEST_TOKEN=previous;}
});
