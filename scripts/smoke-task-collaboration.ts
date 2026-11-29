import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,realpathSync,existsSync,symlinkSync} from "node:fs";
import {tmpdir} from "node:os";
import {delimiter,dirname,join,resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {runtimeIdentity} from "../src/qualification.js";
import {trustedGit} from "../src/trusted-git.js";
import {VERSION} from "../src/version.js";
import type * as RuntimeApi from "../src/operations.js";
import type * as QualificationApi from "../src/qualification.js";

// Run via npm so Windows uses the trusted JavaScript npm entry rather than a shell shim.
const npm=process.env.npm_execpath;if(!npm)throw new Error("Run npm run smoke:tasks:packed.");
const base=realpathSync.native(mkdtempSync(join(tmpdir(),"rke-packed-collaboration-"))),installed=join(base,"installed"),root=join(base,"source");
const selected=process.argv[2];
let tarball=selected?resolve(selected==="--candidate"?`polaralias-rke-${VERSION}.tgz`:selected):undefined;
if(!tarball){
 const pack=spawnSync(process.execPath,[npm,"pack","--ignore-scripts","--pack-destination",base,"--json"],{encoding:"utf8",windowsHide:true});
 assert.equal(pack.status,0,pack.stderr);
 tarball=join(base,JSON.parse(pack.stdout)[0].filename);
}
const install=spawnSync(process.execPath,[npm,"install","--ignore-scripts","--prefix",installed,tarball!],{encoding:"utf8",windowsHide:true});assert.equal(install.status,0,install.stderr);
const entry=join(installed,"node_modules/@polaralias/rke/dist/src"),api=await import(pathToFileURL(join(entry,"operations.js")).href) as typeof RuntimeApi,qualification=await import(pathToFileURL(join(entry,"qualification.js")).href) as typeof QualificationApi;
const expected=await runtimeIdentity(),actual=await qualification.runtimeIdentity();assert.equal(actual.runtime.digest,expected.runtime.digest);assert.equal(actual.skill.digest,expected.skill.digest);assert.equal(actual.adapter.digest,expected.adapter.digest);
process.env.RKE_USER_HOME=join(base,"home");mkdirSync(root);
const git=trustedGit(root);
if(process.platform==="win32")process.env.PATH=[dirname(git),dirname(process.execPath)].join(delimiter);
else{
 const binaries=join(base,"bin");mkdirSync(binaries);
 symlinkSync(git,join(binaries,"git"));symlinkSync(process.execPath,join(binaries,"node"));
 process.env.PATH=binaries;
}
for(const folder of process.env.PATH.split(delimiter))for(const executable of ["python","python3","okf-tasks"]){
 assert.equal(existsSync(join(folder,executable+(process.platform==="win32"?".exe":""))),false,`${executable} must be absent from the installed smoke PATH`);
}
assert.equal(spawnSync(git,["init","--quiet"],{cwd:root,windowsHide:true}).status,0);
const call=(name:string,args:Record<string,unknown>={})=>api.invokeOperation(root,name,args,{taskActor:"human"});
try{
 await call("okf_project_register");await call("task_init_bundle");await call("task_create",{slug:"feature",title:"Packed feature",description:"Exercise installed collaboration"});await call("task_set_status",{task:"feature",status:"ready"});
 const claimed=await call("task_claim_next",{actor:"packaged",session:"smoke",request:"once"});assert.equal(claimed.payload.result,"task-claimed");const claim=claimed.payload.claim as {id:string};await call("task_claim_release",{task:"feature",actor:"packaged",session:"smoke",claim:claim.id});assert.equal((await call("task_claim_next",{actor:"packaged",session:"smoke",request:"once"})).payload.result,"task-already-claimed");
 const cli=(...args:string[])=>{
  const result=spawnSync(process.execPath,[join(entry,"cli.js"),"task",...args,"--root",root],{encoding:"utf8",windowsHide:true});
  assert.equal(result.status,0,result.stderr||result.stdout);return JSON.parse(result.stdout);
 };
 cli("start-time","--task","feature","--actor","packaged","--started","2026-01-01T10:00:00Z");
 cli("stop-time","--task","feature","--finished","2026-01-01T10:15:00Z");
 cli("time-summary","--task","feature");
 const discovery={system:"github",host:"https://github.com",resource:"issue",scope:{kind:"repository",id:"R_packed",key:"example/repository"},statuses:[{id:"open",name:"Open",category:"open",position:0},{id:"closed",name:"Closed",category:"closed",position:1}],fields:[],capabilities:{}};
 writeFileSync(join(root,"tracker-discovery.json"),JSON.stringify(discovery));
 const profile=await call("task_tracker_init",{tracker:"github",system:"github",discoveryFile:"tracker-discovery.json",mode:"bidirectional",authority:"repository",default:true});
 assert.equal(profile.exitCode,0,JSON.stringify(profile.payload));
 cli("link-external","--task","feature","--id","I_packed","--key","42","--url","https://github.com/example/repository/issues/42","--relationship","contribution");
 const verifyLink=()=>{
  const {external}=cli("tracker","inspect-external","--task","feature","--remote-id","I_packed");
  assert.equal(external[0]?.relationship,"contribution");
 };
 verifyLink();
 await call("task_comment_add",{task:"feature",actor:"human",body:"Installed package discussion"});writeFileSync(join(root,"evidence.txt"),"Installed attachment");const attachment=(await call("task_attachment_add",{task:"feature",actor:"human",source:"evidence.txt"})).payload.attachment as {id:string};
 const preview=await call("okf_project_migrate_preview",{mode:"external"});await call("okf_project_migrate",{mode:"external",expectedDigest:preview.payload.digest});assert.equal(Buffer.from(String((await call("task_attachment_get",{task:"feature",attachment:attachment.id})).payload.base64),"base64").toString(),"Installed attachment");
 await call("task_document_set",{private:true,document:"plan.md",content:"---\ntype: Concept\ntitle: Private packed design\n---\n# Private packed design\n"});const privateDocument=(await call("task_document_get",{private:true,document:"docs/knowledge/plan.md"})).payload.record as {metadata:{visibility:string}};assert.equal(privateDocument.metadata.visibility,"private");
 await call("task_init_bundle",{private:true});await call("task_create",{private:true,slug:"private",title:"Private packed task",description:"Separate collection"});const exported=await call("repo_visualisation_export");
 const offline=readFileSync(join(root,String(exported.payload.output)),"utf8");
 assert.ok(offline.includes("I_packed"));assert.ok(!offline.includes("Private packed task"));
 verifyLink();
 const returnPreview=await call("okf_project_migrate_preview",{mode:"repository"});
 assert.equal(returnPreview.exitCode,0,JSON.stringify(returnPreview.payload));
 const returned=await call("okf_project_migrate",{mode:"repository",expectedDigest:returnPreview.payload.digest});
 assert.equal(returned.exitCode,0,JSON.stringify(returned.payload));
 assert.ok(existsSync(join(root,"tasks/feature/task.md")));
 verifyLink();
 console.log(JSON.stringify({result:"packed-task-collaboration-passed",tarball,operations:api.OPERATIONS.length,runtimeIdentityMatched:true,remoteRequired:false,standaloneRuntimeOnPath:false}));
}finally{await api.releaseRepository(root);}
