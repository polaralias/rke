import assert from "node:assert/strict";
import test from "node:test";
import { cpSync, mkdtempSync, writeFileSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Script } from "node:vm";
import { request } from "node:http";
import { invokeOperation } from "../src/operations.js";
import { startVisualisation, visualisationSnapshot, exportVisualisation } from "../src/visualisation.js";
import { visualisationHtml } from "../src/visualisation-ui.js";
import { git } from "../src/io.js";

async function fixture(){const root=mkdtempSync(join(tmpdir(),"rke-board-"));git(root,"init","--quiet");mkdirSync(join(root,"docs/knowledge"),{recursive:true});writeFileSync(join(root,"docs/knowledge/design.md"),"---\ntype: Design\ntitle: Design notes\ndescription: The feature\n---\n\n# Design notes\n\nRelated [feature](/tasks/feature/task.md).\n");await invokeOperation(root,"task_init_bundle",{});await invokeOperation(root,"task_create",{slug:"feature",title:"Feature",description:"Deliver the feature",related:["docs/knowledge/design.md"]});return root;}
function endpoint(url:string,path:string){const value=new URL(url);value.pathname=path;return value;}

test("knowledge selections retain tasks and metadata in the integrated live reader",async t=>{const root=await fixture();let legacyCalls=0;const session=await startVisualisation(root,{}, {},undefined,async()=>{legacyCalls++;throw new Error("Knowledge-only projection must not replace the mixed project.");});t.after(()=>session.close());const url=endpoint(session.url,"/reader");url.searchParams.set("path","docs/knowledge/design.md");const response=await fetch(url);assert.equal(response.status,200);const html=await response.text();assert.ok(html.includes("tasks/feature/task.md"));assert.ok(html.includes("Recorded metadata"));assert.equal(legacyCalls,0);});

test("live and downloaded workspaces expose shared issue edges and observed Reader freshness",async t=>{
 const root=await fixture();
 cpSync("tests/fixtures/okf-tasks-0.1/tasks/trackers",join(root,"tasks/trackers"),{recursive:true});
 const call=(name:string,args:Record<string,unknown>)=>invokeOperation(root,name,args);
 await call("task_create",{slug:"second",title:"Second",description:"Second contributor",related:["docs/knowledge/design.md"]});
 await call("task_create",{slug:"observer",title:"Observer",description:"Observation only",related:["docs/knowledge/design.md"]});
 for(const task of ["feature","second","observer"]){
  await call("task_tracker_link_external",{task,id:"I_project",key:"42",url:"https://github.com/example/main/issues/42",relationship:task==="observer"?"reference":"contribution"});
 }
 const doc="docs/knowledge/design.md",source="implementation.ts";
 writeFileSync(join(root,source),"export const implemented = true;\n");
 await call("repo_knowledge_register",{knowledge:doc,sources:[source]});
 const verified=await call("repo_knowledge_verify",{knowledge:doc,evidence:"Reviewed fixture source and design together."});
 assert.equal(verified.exitCode,0,JSON.stringify(verified.payload));
 const session=await startVisualisation(root);t.after(()=>session.close());
 const readUrl=endpoint(session.url,"/reader");readUrl.searchParams.set("path",doc);
 const readState=async()=>{
  const response=await fetch(readUrl);assert.equal(response.status,200);
  const projection=JSON.parse(/<script type="application\/json" id="projection">([\s\S]*?)<\/script>/.exec(await response.text())![1]!) as {records:{path:string;freshness:string}[]};
  return projection.records.find(record=>record.path===doc)?.freshness;
 };
 assert.equal(await readState(),"fresh");
 writeFileSync(join(root,source),"export const implemented = false;\n");
 assert.equal(await readState(),"stale");
 const offlineUrl=endpoint(session.url,"/offline");
 assert.equal((await fetch(new URL("/offline",session.url))).status,403);
 const response=await fetch(offlineUrl);
 assert.equal(response.status,200);
 assert.match(response.headers.get("content-disposition")??"",/^attachment/);
 const html=await response.text();
 const packed=JSON.parse(/id="static-data">([\s\S]*?)<\/script>/.exec(html)![1]!) as {snapshot:ReturnType<typeof visualisationSnapshot>;readers:Record<string,string>};
 assert.equal(packed.snapshot.trackerIssues?.length,1);
 assert.deepEqual(packed.snapshot.trackerIssues?.[0]?.bindings.map(edge=>edge.relationship).sort(),["contribution","contribution","reference"]);
 assert.match(packed.readers[doc]!,/"freshness":"stale"/);
});
test("integrated visualisation renders two workspace tabs and a nested graph without executable task markup",()=>{
 const html=visualisationHtml();
 assert.match(html, /id="tab-repository" role="tab"[^>]*>Repository<\/button>/);
 assert.match(html, /id="tab-board" role="tab"[^>]*>Tasks<\/button>/);
 assert.match(html, /id="repository-views"[^>]*>[\s\S]*?id="tab-relationships"[^>]*>Graph<\/button>/);
 assert.match(html, /data-theme="split-dark"/);
 assert.ok(!html.includes("https://cdn"));
 const script=/<script>([\s\S]*?)<\/script>/.exec(html)![1]!;
 assert.doesNotThrow(()=>new Script(script));
 assert.ok(!script.includes("innerHTML"));
});
test("board and document reader share task/knowledge identities; edits reach canonical files",async t=>{const root=await fixture(),session=await startVisualisation(root,{}, {},(name,args)=>invokeOperation(root,name,args));t.after(()=>session.close());const snapshot=visualisationSnapshot(root);assert.equal(snapshot.tasks.length,1);assert.equal(snapshot.documents.length,2);assert.ok(snapshot.relationships.some(e=>e.source==="tasks/feature/task.md"&&e.target==="docs/knowledge/design.md"));const index=await fetch(session.url);assert.equal(index.status,200);assert.ok((await index.text()).includes("RKE · Tasks and knowledge"));const readerUrl=endpoint(session.url,"/reader");readerUrl.searchParams.set("path","tasks/feature/task.md");const reader=await fetch(readerUrl);assert.equal(reader.status,200);assert.ok((await reader.text()).includes("Evidence inspector"));const command=endpoint(session.url,"/command"),send=(args:unknown)=>fetch(command,{method:"POST",headers:{"Content-Type":"application/json",Origin:command.origin},body:JSON.stringify(args)});const moved=await send({action:"set-status",arguments:{task:"feature",status:"ready",expectedDigest:snapshot.tasks[0]!.digest}});assert.equal(moved.status,200,await moved.text());assert.ok(readFileSync(join(root,"tasks/feature/task.md"),"utf8").includes("status: ready"));const stale=await send({action:"edit",arguments:{task:"feature",title:"Stale",expectedDigest:snapshot.tasks[0]!.digest}});assert.equal(stale.status,409);assert.ok(!readFileSync(join(root,"tasks/feature/task.md"),"utf8").includes("Stale"));});
test("HTTP cannot select another root, bundle, provider or arbitrary command",async t=>{const root=await fixture(),session=await startVisualisation(root,{}, {},(name,args)=>invokeOperation(root,name,args));t.after(()=>session.close());const command=endpoint(session.url,"/command"),body=JSON.stringify({action:"create",arguments:{slug:"new",title:"New",description:"Test"}});for(const headers of [{Origin:"https://example.invalid","Content-Type":"application/json"},{"Content-Type":"application/json"},{Origin:command.origin,"Content-Type":"text/plain"}])assert.equal((await fetch(command,{method:"POST",headers,body})).status,403);assert.equal((await fetch(endpoint(session.url,"/snapshot"),{headers:{"sec-fetch-site":"cross-site"}})).status,403);assert.equal((await fetch(new URL("/snapshot",session.url))).status,403);const post=async(action:string,args:unknown)=>fetch(command,{method:"POST",headers:{Origin:command.origin,"Content-Type":"application/json"},body:JSON.stringify({action,arguments:args})});assert.equal((await post("tracker-create",{task:"feature"})).status,400);assert.equal((await post("create",{slug:"escape",title:"Escape",description:"Test",bundle:"../outside"})).status,400);const request=endpoint(session.url,"/reader");request.searchParams.set("path","../secrets.md");assert.equal((await fetch(request)).status,400);});
test("a replaced root invalidates the board session",async t=>{const root=await fixture(),session=await startVisualisation(root);t.after(()=>session.close());renameSync(join(root,".git"),join(root,"old-git"));git(root,"init","--quiet");assert.equal((await fetch(endpoint(session.url,"/snapshot"))).status,400);});
test("offline export retains Board, Graph and Reader with paired Mermaid and digest-safe replacement",async()=>{const root=await fixture(),result=await exportVisualisation(root,{}),html=readFileSync(join(root,String(result.output)),"utf8"),mermaid=readFileSync(join(root,String(result.mermaid)),"utf8");assert.ok(html.includes('id="static-data"'));assert.ok(html.includes("Read-only export"));assert.ok(html.includes("Evidence inspector"));assert.ok(mermaid.startsWith("flowchart LR"));assert.ok(mermaid.includes("references"));await assert.rejects(exportVisualisation(root,{}),/digest/);await assert.rejects(exportVisualisation(root,{expectedDigest:result.outputDigest}),/Mermaid/);await exportVisualisation(root,{expectedDigest:result.outputDigest,expectedMermaidDigest:result.mermaidDigest});});
test("task requests retain Unicode split across HTTP buffers",async t=>{const root=await fixture(),session=await startVisualisation(root,{}, {},(name,args)=>invokeOperation(root,name,args));t.after(()=>session.close());const url=endpoint(session.url,"/command"),body=Buffer.from(JSON.stringify({action:"create",arguments:{slug:"unicode",title:"Résumé 🚀",description:"Unicode probe"}})),split=body.indexOf(Buffer.from("🚀"))+2;const status=await new Promise<number>((done,reject)=>{const outgoing=request(url,{method:"POST",headers:{Origin:url.origin,"Content-Type":"application/json"}},response=>{response.resume();response.on("end",()=>done(response.statusCode!));});outgoing.on("error",reject);outgoing.write(body.subarray(0,split));setTimeout(()=>outgoing.end(body.subarray(split)),15);});assert.equal(status,200);assert.ok(readFileSync(join(root,"tasks/unicode/task.md"),"utf8").includes("Résumé 🚀"));});
