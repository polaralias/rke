import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { invokeOperation, releaseRepository } from "../src/operations.js";
import { TaskStore, readRecord, minutes } from "../src/tasks/store.js";
import { taskCommand, transitions } from "../src/tasks/core.js";

test("0.1 records open byte-for-byte and explicitly upgrade their generated profile",async t=>{
 const root=repository();t.after(()=>releaseRepository(root));
 cpSync(resolve("tests/fixtures/okf-tasks-0.1/tasks"),join(root,"tasks"),{recursive:true});
 const index=join(root,"tasks/index.md"),task=join(root,"tasks/fixture-task/task.md"),profile=join(root,"tasks/trackers/github-main.md");
 const before=[index,task,profile].map(path=>readFileSync(path));
 await call(root,"list");
 assert.equal((await call(root,"validate",{strict:true})).valid,true);
 assert.deepEqual([index,task,profile].map(path=>readFileSync(path)),before);
 await call(root,"build-index",{upgradeProfile:true});
 assert.equal(readRecord(root,"tasks/index.md").metadata.okf_tasks_version,"0.2");
 assert.deepEqual([task,profile].map(path=>readFileSync(path)),before.slice(1));
 assert.equal((await call(root,"validate",{strict:true})).valid,true);
 const manual="---\nokf_version: '0.1'\n---\n\n# My navigation\n";
 writeFileSync(index,manual);
 await assert.rejects(call(root,"build-index",{upgradeProfile:true}),/manually maintained index/);
 assert.equal(readFileSync(index,"utf8"),manual);
});

test("completed tasks require reopening before workstreams become active and repeated completion preserves history",async()=>{
 const root=repository();await call(root,"init-bundle");await call(root,"create",{slug:"feature",title:"Feature",description:"Deliver"});
 await call(root,"add-workstream",{task:"feature",slug:"api",title:"API",description:"Deliver API"});await call(root,"set-status",{task:"feature",workstream:"api",status:"deferred"});await call(root,"set-status",{task:"feature",status:"done",force:true});
 const store=new TaskStore(root),doc=store.read(store.task("feature"));doc.metadata.finished="2000-01-01T00:00:00Z";store.save(doc);await store.commit();const before=readFileSync(join(root,doc.path),"utf8");
 await call(root,"set-status",{task:"feature",status:"done"});assert.equal(readFileSync(join(root,doc.path),"utf8"),before);
 await assert.rejects(call(root,"add-workstream",{task:"feature",slug:"late",title:"Late",description:"Later"}),/Reopen the parent/);
 await assert.rejects(call(root,"set-status",{task:"feature",workstream:"api",status:"ready",force:true}),/Reopen the parent/);
 assert.deepEqual((await taskCommand(root,"validate",{})).errors,[]);await call(root,"set-status",{task:"feature",status:"in-progress"});await call(root,"set-status",{task:"feature",workstream:"api",status:"ready"});await releaseRepository(root);
});

test("done requires a valid completion timestamp with and without recorded effort",async()=>{
 for(const timed of [false,true]){const root=repository();await call(root,"init-bundle");await call(root,"create",{slug:"feature",title:"Feature",description:"Deliver"});if(timed)await call(root,"add-time",{task:"feature",actor:"dev",effortMinutes:1,note:"Reviewed"});await call(root,"set-status",{task:"feature",status:"done",force:true});
  for(const finished of [undefined,"not-a-timestamp",123]){const store=new TaskStore(root),doc=store.read(store.task("feature"));if(finished===undefined)delete doc.metadata.finished;else doc.metadata.finished=finished;store.save(doc);await store.commit();const result=await taskCommand(root,"validate",{});assert.ok((result.errors as string[]).some(error=>error.includes("finished")),JSON.stringify(result));}
  await releaseRepository(root);
 }
});
import { validateBundle, prepareExternalArtifact, statuses } from "../src/tasks/validator.js";
import { git } from "../src/io.js";

const fixtureRoot=resolve("tests/fixtures/okf-tasks");
const manifest=JSON.parse(readFileSync(join(fixtureRoot,"manifest.json"),"utf8")) as {cases:{id:string;path:string;valid:boolean;error?:string}[]};
for(const fixture of manifest.cases)test(`OKF conformance: ${fixture.id}`,()=>{const errors=validateBundle(join(fixtureRoot,fixture.path));if(fixture.valid)assert.deepEqual(errors,[]);else{assert.ok(errors.length,`${fixture.id} unexpectedly passed`);assert.ok(errors.some(e=>e.includes(fixture.error!)),errors.join("\n"));}});
const exports=JSON.parse(readFileSync(join(fixtureRoot,"export-manifest.json"),"utf8")) as {cases:{id:string;path:string;source:string;remote:string;ref:string;provider?:string;valid:boolean;contains?:string;error?:string}[]};
for(const fixture of exports.cases)test(`OKF artifact: ${fixture.id}`,()=>{const render=()=>prepareExternalArtifact(join(fixtureRoot,fixture.path),fixture.source,fixture.remote,fixture.ref,fixture.provider);if(fixture.valid)assert.ok(render().includes(fixture.contains!));else assert.throws(render,error=>String(error).includes(fixture.error!));});

function repository():string {const root=mkdtempSync(join(tmpdir(),"rke-tasks-"));git(root,"init","--quiet");return root;}
async function call(root:string,action:string,args:Record<string,unknown>={}){const result=await invokeOperation(root,"task_"+action.replaceAll("-","_"),args);assert.equal(result.exitCode,0,JSON.stringify(result.payload));return result.payload;}

test("integrated task lifecycle, workstream completion, reopen history and unknown fields",async()=>{const root=repository();await call(root,"init-bundle");await call(root,"create",{slug:"feature",title:"Feature",description:"Deliver the feature"});const file=join(root,"tasks/feature/task.md");writeFileSync(file,readFileSync(file,"utf8").replace("type: Task","unknown_extension:\n  nested: retained\ntype: Task"));await assert.rejects(call(root,"set-status",{task:"feature",status:"done"}),/Invalid transition/);await call(root,"set-status",{task:"feature",status:"ready"});await call(root,"set-status",{task:"feature",status:"in-progress"});await call(root,"add-workstream",{task:"feature",slug:"api",title:"API",description:"Deliver API"});await call(root,"set-status",{task:"feature",status:"validation"});await assert.rejects(call(root,"set-status",{task:"feature",status:"done"}),/workstreams/);await call(root,"set-status",{task:"feature",workstream:"api",status:"deferred"});await call(root,"set-status",{task:"feature",status:"done"});await call(root,"set-status",{task:"feature",status:"in-progress"});const doc=readRecord(root,"tasks/feature/task.md");assert.deepEqual(doc.metadata.unknown_extension,{nested:"retained"});assert.equal(doc.metadata.finished,undefined);assert.equal((doc.metadata.completion_history as unknown[]).length,1);await releaseRepository(root);});

test("every lifecycle status pair matches the normative transition matrix",async()=>{const matrix=JSON.parse(readFileSync(join(fixtureRoot,"transitions.json"),"utf8")) as {allowed:Record<string,string[]>};assert.deepEqual([...statuses].sort(),Object.keys(transitions).sort());for(const from of statuses)for(const to of statuses)assert.equal(from===to||transitions[from]!.includes(to),from===to||matrix.allowed[from]!.includes(to),`${from} -> ${to}`);});

test("timing and estimates preserve explicit effort and prevent duplicate sessions/completion",async()=>{const root=repository();await call(root,"init-bundle");await call(root,"create",{slug:"timed",title:"Timed",description:"Measure effort"});await call(root,"set-status",{task:"timed",status:"ready"});await call(root,"set-estimate",{task:"timed",effortMinutes:120,points:3,pointsScale:"team",basis:"API and tests",actor:"reviewer"});await call(root,"start-time",{task:"timed",actor:"dev",entry:"session",started:"2026-11-02T10:00:00Z"});await assert.rejects(call(root,"start-time",{task:"timed",actor:"dev"}),/already running/);await assert.rejects(call(root,"stop-time",{task:"timed",finished:"2026-11-02T11:00:00Z",effortMinutes:40}),/note/);await call(root,"stop-time",{task:"timed",finished:"2026-11-02T11:00:00Z",effortMinutes:40,note:"Twenty minute break"});await call(root,"add-time",{task:"timed",actor:"reviewer",entry:"review",effortMinutes:15,note:"Review tests"});const summary=await call(root,"time-summary",{task:"timed"});assert.equal(summary.effortMinutes,55);assert.equal(summary.variance,-65);const result=await taskCommand(root,"validate",{});assert.deepEqual(result.errors,[]);assert.ok((result.warnings as string[]).length>0);assert.equal((await taskCommand(root,"validate",{strict:true})).valid,false);});

test("concurrent creates serialize and stale UI edits preserve the newer file",async()=>{const root=repository();await call(root,"init-bundle");const attempts=await Promise.allSettled([1,2].map(i=>call(root,"create",{slug:"same",title:`Version ${i}`,description:"Concurrent create"})));assert.equal(attempts.filter(r=>r.status==="fulfilled").length,1);const doc=readRecord(root,"tasks/same/task.md");await call(root,"edit",{task:"same",title:"Newer",expectedDigest:doc.digest});await assert.rejects(call(root,"edit",{task:"same",title:"Stale",expectedDigest:doc.digest}),/changed/);assert.equal(readRecord(root,doc.path).metadata.title,"Newer");});

test("bundle paths, dependencies, protected indexes and malformed records fail before writing",async()=>{const root=repository();await assert.rejects(call(root,"init-bundle",{bundle:"../escape"}));await call(root,"init-bundle");await assert.rejects(call(root,"create",{slug:"invalid",title:"Invalid",description:"Missing dep",dependsOn:["missing/task"]}),/exist/);await call(root,"create",{slug:"valid",title:"Valid",description:"Partial",dependsOn:["missing/task"],allowUnresolvedDependencies:true});await assert.rejects(call(root,"set-estimate",{task:"valid",effortMinutes:-1,basis:"Invalid",actor:"dev"}));const custom=join(root,"custom");mkdirSync(custom);writeFileSync(join(custom,"index.md"),"Manual index");await assert.rejects(call(root,"build-index",{bundle:"custom"}),/manually/);assert.equal(readFileSync(join(custom,"index.md"),"utf8"),"Manual index");});

test("commit backfill is reproducible, idempotent and explicitly estimated",async()=>{const root=repository();git(root,"config","user.email","test@example.invalid");git(root,"config","user.name","Test");writeFileSync(join(root,"source.txt"),"evidence");git(root,"add","source.txt");git(root,"commit","--quiet","-m","feature implementation");await call(root,"init-bundle");await call(root,"create",{slug:"feature",title:"Feature",description:"Commit evidence"});const reviewed=await call(root,"review-commits",{task:"feature"});assert.equal(reviewed.effortMinutes,30);await call(root,"backfill-from-commits",{task:"feature",actor:"dev",entry:"commit-review"});const before=readFileSync(join(root,"tasks/feature/task.md"),"utf8");assert.equal((await call(root,"backfill-from-commits",{task:"feature",actor:"dev"})).result,"commit-evidence-already-recorded");assert.equal(readFileSync(join(root,"tasks/feature/task.md"),"utf8"),before);});

test("a single-record store rejects changes made outside its lock before commit",async()=>{const root=repository();await call(root,"init-bundle");await call(root,"create",{slug:"feature",title:"Feature",description:"Digest"});const store=new TaskStore(root),doc=store.read(store.task("feature"));doc.metadata.title="Staged";store.save(doc);writeFileSync(join(root,doc.path),readFileSync(join(root,doc.path),"utf8")+"\nExternal edit\n");await assert.rejects(store.commit(),/changed/);assert.ok(readFileSync(join(root,doc.path),"utf8").includes("External edit"));});

test("source-checkout-free runtime validates a copied conformant fixture",async()=>{const root=repository();cpSync(join(fixtureRoot,"valid/minimal/tasks"),join(root,"tasks"),{recursive:true});assert.equal((await invokeOperation(root,"task_validate",{strict:true})).exitCode,0);});

test("mutation responses carry the exact digest for the next optimistic edit",async()=>{const root=repository();await call(root,"init-bundle");const created=await call(root,"create",{slug:"feature",title:"Feature",description:"Digest chain"}),record=created.record as {digest:string};assert.match(record.digest,/^[a-f0-9]{64}$/);const changed=await call(root,"edit",{task:"feature",title:"Changed",expectedDigest:record.digest});assert.equal((changed.record as {digest:string}).digest,readRecord(root,"tasks/feature/task.md").digest);await call(root,"set-status",{task:"feature",status:"ready",expectedDigest:(changed.record as {digest:string}).digest});});
test("minute rounding retains the reference ties-to-even rule",()=>{assert.equal(minutes("2000-01-01T00:00:00Z","2000-01-01T00:00:30Z"),0);assert.equal(minutes("2000-01-01T00:00:00Z","2000-01-01T00:01:30Z"),2);assert.equal(minutes("2000-01-01T00:00:00Z","2000-01-01T00:02:30Z"),2);});
test("native validation detects a stale index even when its generated marker remains",async()=>{const root=repository();await call(root,"init-bundle");await call(root,"create",{slug:"feature",title:"Feature",description:"Index freshness"});const file=join(root,"tasks/feature/task.md");writeFileSync(file,readFileSync(file,"utf8").replace("title: Feature","title: Changed"));const result=await taskCommand(root,"validate",{});assert.ok((result.errors as string[]).some(error=>error.includes("generated index is stale")));});
test("title editing updates a matching document heading and preserves an authored different heading",async()=>{
  const root=repository();await call(root,"init-bundle");await call(root,"create",{slug:"feature",title:"Original",description:"Title edit"});
  let result=await call(root,"edit",{task:"feature",title:"Renamed"});let doc=result.record as ReturnType<typeof readRecord>;assert.ok(doc.body.startsWith("# Renamed\n"));
  result=await call(root,"edit",{task:"feature",title:"Again",body:doc.body.replace("# Renamed","# Authored heading")});doc=result.record as ReturnType<typeof readRecord>;assert.ok(doc.body.startsWith("# Authored heading\n"));
});
test("workstream graph validation uses the same physical root identity as task records",async()=>{
  const root=repository();await call(root,"init-bundle");await call(root,"create",{slug:"feature",title:"Feature",description:"Physical root identity"});await call(root,"add-workstream",{task:"feature",slug:"api",title:"API",description:"Implement API"});
  const result=await taskCommand(root,"validate",{});assert.deepEqual(result.errors,[]);assert.equal(result.valid,true);
});
test("repository-root bundles normalize record aliases and isolate disposable RKE control files",async()=>{
  const root=repository();await call(root,"init-bundle",{bundle:"."});await call(root,"create",{bundle:".",slug:"feature",title:"Feature",description:"Root bundle"});await call(root,"add-workstream",{bundle:".",task:"feature",slug:"api",title:"API",description:"API outcome"});
  const store=new TaskStore(root,".");assert.equal(store.task("feature"),"feature/task.md");assert.equal(store.read("./feature/task.md").path,"feature/task.md");assert.equal(store.all().filter(doc=>doc.path==="feature/task.md").length,1);
  mkdirSync(join(root,".engineering-workflow/cache"),{recursive:true});writeFileSync(join(root,".engineering-workflow/cache/derived.md"),"Generated cache without frontmatter\n");const result=await taskCommand(root,"validate",{bundle:"."});assert.equal(result.valid,true,JSON.stringify(result.errors));
});
test("malformed YAML diagnostics do not quote a credential from the source line",async()=>{
  const root=repository();await call(root,"init-bundle");mkdirSync(join(root,"tasks/broken"));const marker="ghp_"+"x".repeat(36);writeFileSync(join(root,"tasks/broken/task.md"),"---\ntype: Task\ntitle: ["+marker+"\n---\n");const result=await taskCommand(root,"validate",{});assert.equal(result.valid,false);assert.ok(!JSON.stringify(result).includes(marker));
});
test("custom bundle locations still validate the full governed repository graph",async()=>{const root=repository();mkdirSync(join(root,"docs/knowledge"),{recursive:true});writeFileSync(join(root,"docs/knowledge/concept.md"),"---\ntype: Concept\n---\n# Detached knowledge\n");await call(root,"init-bundle",{bundle:"planning/tasks"});await call(root,"create",{bundle:"planning/tasks",slug:"feature",title:"Feature",description:"Custom placement"});const result=await taskCommand(root,"validate",{bundle:"planning/tasks"});assert.equal(result.valid,false);assert.ok((result.errors as string[]).some(error=>error.includes("disconnected")||error.includes("orphan")));});


