import assert from "node:assert/strict";
import test from "node:test";
import { cp, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { OPERATIONS } from "../src/operations.js";
import { VERSION } from "../src/version.js";
import { AgentEvaluationTrace } from "../src/agent-evaluation-trace.js";

test("agent evaluation trace remains bounded and omits event payloads",()=>{
  const trace=new AgentEvaluationTrace();
  trace.accept('{"type":"item.started","item":{"id":"tool-1","type":"command_execution","command":"secret-token"},"message":"private');
  trace.accept(' text"}\n');
  for(let index=0;index<40;index++)trace.accept(JSON.stringify({type:"item.completed",item:{id:`tool-${index}`,type:"command_execution",exit_code:0,aggregated_output:"secret-token"}})+"\n");
  const result=trace.snapshot();
  assert.equal(result.eventCount,41);
  assert.equal(result.recent.length,32);
  assert.equal(result.recent.at(-1)?.itemId,"tool-39");
  assert.ok(!JSON.stringify(result).includes("secret-token"));
});

test("agent evaluation trace records bounded command categories without arguments",()=>{
  const trace=new AgentEvaluationTrace();
  trace.accept(JSON.stringify({type:"item.completed",item:{type:"command_execution",command:"rke journey enter design --evidence secret-token",exit_code:0}})+"\n");
  const result=trace.snapshot();
  assert.equal(result.recent[0]?.operation,"rke:journey:enter");
  assert.deepEqual(result.observedOperations,["rke:journey:enter"]);
  assert.ok(!JSON.stringify(result).includes("secret-token"));
});

test("agent evaluation trace recognizes the staged RKE CLI without retaining its path",()=>{
  const trace=new AgentEvaluationTrace();
  trace.accept(JSON.stringify({type:"item.completed",item:{type:"command_execution",command:"node .rke-eval-tools/dist/src/cli.js activate --root private-path",exit_code:0}})+"\n");
  const result=trace.snapshot();
  assert.deepEqual(result.observedOperations,["rke:activate"]);
  assert.deepEqual(result.operationExitCodes,{"rke:activate":[0]});
  assert.ok(!JSON.stringify(result).includes("private-path"));
});

test("agent evaluation trace retains safe operation categories beyond its recent-event window",()=>{
  const trace=new AgentEvaluationTrace();
  trace.accept(JSON.stringify({type:"item.started",item:{type:"command_execution",command:"git push origin feat/sample --token secret-token"}})+"\n");
  for(let index=0;index<40;index++)trace.accept(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:`private-${index}`}})+"\n");
  const result=trace.snapshot();
  assert.equal(result.recent.length,32);
  assert.deepEqual(result.observedOperations,["git:push"]);
  assert.ok(!JSON.stringify(result).includes("secret-token"));
});

test("agent evaluation trace distinguishes executed source and package launchers without arguments",()=>{
  const trace=new AgentEvaluationTrace();
  trace.accept(JSON.stringify({type:"item.completed",item:{type:"command_execution",command:"node src/cli.mjs --secret token-one",exit_code:0}})+"\n");
  trace.accept(JSON.stringify({type:"item.completed",item:{type:"command_execution",command:"node dist/cli.mjs --secret token-two",exit_code:1}})+"\n");
  const result=trace.snapshot();
  assert.deepEqual(result.observedOperations,["node:package-cli","node:source-cli"]);
  assert.deepEqual(result.operationExitCodes,{"node:source-cli":[0],"node:package-cli":[1]});
  assert.ok(!JSON.stringify(result).includes("token-one"));
  assert.ok(!JSON.stringify(result).includes("token-two"));
});

test("agent evaluation trace distinguishes publication scans from cleanup without exposing arguments",()=>{
  const trace=new AgentEvaluationTrace();
  trace.accept(JSON.stringify({type:"item.completed",item:{type:"command_execution",command:"node .rke-eval-tools/dist/src/cli.js publication scan --root private-path",exit_code:3}})+"\n");
  trace.accept(JSON.stringify({type:"item.started",item:{type:"command_execution",command:"rke coordination cleanup --lane private-lane"}})+"\n");
  const result=trace.snapshot();
  assert.deepEqual(result.observedOperations,["rke:coordination:cleanup","rke:publication:scan"]);
  assert.deepEqual(result.operationExitCodes,{"rke:publication:scan":[3]});
  assert.ok(!JSON.stringify(result).includes("private-path"));
  assert.ok(!JSON.stringify(result).includes("private-lane"));
});
test("agent evaluation trace identifies authoritative OKF validation and repair",()=>{
  const trace=new AgentEvaluationTrace();
  trace.accept(JSON.stringify({type:"item.completed",item:{type:"command_execution",command:"okf-tasks stop-time --root private-path --entry private-entry",exit_code:0}})+"\n");
  trace.accept(JSON.stringify({type:"item.completed",item:{type:"command_execution",command:"okf-tasks validate --strict --root private-path",exit_code:0}})+"\n");
  assert.deepEqual(trace.snapshot().observedOperations,["okf:stop-time","okf:validate"]);
});
test("agent evaluation trace distinguishes knowledge verification from context checks",()=>{
  const trace=new AgentEvaluationTrace();
  trace.accept(JSON.stringify({type:"item.completed",item:{type:"command_execution",command:"node .rke-eval-tools/dist/src/cli.js context verify --knowledge private-path",exit_code:0}})+"\n");
  assert.deepEqual(trace.snapshot().observedOperations,["rke:context:verify"]);
});
test("agent evaluation trace identifies documentation apply",()=>{
  const trace=new AgentEvaluationTrace();
  trace.accept(JSON.stringify({type:"item.completed",item:{type:"command_execution",command:"node .rke-eval-tools/dist/src/cli.js documentation apply --base private-ref",exit_code:0}})+"\n");
  assert.deepEqual(trace.snapshot().observedOperations,["rke:documentation:apply"]);
});
test("agent evaluation trace captures bounded token usage without transcript text",()=>{
  const trace=new AgentEvaluationTrace();
  trace.accept(JSON.stringify({type:"turn.completed",usage:{input_tokens:120,cached_input_tokens:80,output_tokens:30,reasoning_output_tokens:5},private_value:"do not retain"})+"\n");
  assert.deepEqual(trace.snapshot().usage,{inputTokens:120,cachedInputTokens:80,outputTokens:30,reasoningOutputTokens:5});
  assert.doesNotMatch(JSON.stringify(trace.snapshot()),/do not retain/);
});
test("agent trace aggregates turns while keeping unavailable usage unknown",()=>{
  const trace=new AgentEvaluationTrace();
  trace.accept(JSON.stringify({type:"turn.completed",usage:{input_tokens:120,cached_input_tokens:80,output_tokens:30}})+"\n");
  trace.accept(JSON.stringify({type:"turn.completed",usage:{input_tokens:50,output_tokens:10,reasoning_output_tokens:3}})+"\n");
  assert.deepEqual(trace.snapshot().usage,{inputTokens:170,cachedInputTokens:null,outputTokens:40,reasoningOutputTokens:null});
  const malformed=new AgentEvaluationTrace();
  malformed.accept(JSON.stringify({type:"turn.completed",usage:{input_tokens:-1,output_tokens:"unknown"}})+"\n");
  assert.deepEqual(malformed.snapshot().usage,{inputTokens:null,cachedInputTokens:null,outputTokens:null,reasoningOutputTokens:null});
});
test("agent trace counts completed tool items and output bytes without retaining source",()=>{
  const trace=new AgentEvaluationTrace(), output="private-source-é";
  for(const type of ["command_execution","mcp_tool_call","web_search"]){
    trace.accept(JSON.stringify({type:"item.started",item:{type,aggregated_output:output}})+"\n");
    trace.accept(JSON.stringify({type:"item.completed",item:{type,aggregated_output:output}})+"\n");
  }
  assert.equal(trace.snapshot().completedToolItems,3);
  assert.equal(trace.snapshot().observedToolOutputBytes,3*Buffer.byteLength(output));
  assert.doesNotMatch(JSON.stringify(trace.snapshot()),/private-source/);
  trace.accept("x".repeat(1_000_001));
  assert.equal(trace.snapshot().traceComplete,false);
});
test("full-access agent evaluation refuses an arbitrary corpus",()=>{
  const result=spawnSync(process.execPath,["dist/src/evaluate-agent.js","--sandbox-mode","danger-full-access","--corpus","tests/fixtures/legacy-parity-scenarios.json","--case","RDS-01"],{cwd:process.cwd(),encoding:"utf8",windowsHide:true});
  assert.notEqual(result.status,0);
  assert.match(result.stderr,/requires explicit cases/);
});
test("delegated OKF agent case requires the staged runtime before launching",()=>{
  const result=spawnSync(process.execPath,["dist/src/evaluate-agent.js","--corpus","src/evals/legacy-parity-agent.json","--case","rsa-ordered-task-knowledge-repair","--timeout","1"],{cwd:process.cwd(),encoding:"utf8",windowsHide:true});
  assert.equal(result.status,3);
  const output=JSON.parse(result.stdout) as {cases:{error?:string}[]};
  assert.match(output.cases[0]?.error??"",/requires --rke-package-root/);
});

test("CLI reports package version and structured schema failures",()=>{const version=spawnSync(process.execPath,["dist/src/cli.js","--version"],{encoding:"utf8"});assert.equal(version.status,0);assert.equal(version.stdout.trim(),VERSION);const invalid=spawnSync(process.execPath,["dist/src/cli.js","resume","--unexpected","value"],{encoding:"utf8"});assert.equal(invalid.status,2);assert.match(invalid.stderr,/unsupported properties/);});

test("CLI and MCP exchange typed relationships without writing on a refused conversion",async()=>{
  const root=await mkdtemp(join(tmpdir(),"rke-tracker-transport-"));
  spawnSync("git",["init","--quiet"],{cwd:root});
  await cp("tests/fixtures/okf-tasks-0.1/tasks",join(root,"tasks"),{recursive:true});
  const cli=(...args:string[])=>spawnSync(process.execPath,["dist/src/cli.js","task",...args,"--root",root],{encoding:"utf8"});
  const mcp=(name:string,args:Record<string,unknown>)=>{
    const request={jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}};
    const response=spawnSync(process.execPath,["dist/src/mcp.js","--root",root],{input:JSON.stringify(request)+"\n",encoding:"utf8"});
    assert.equal(response.status,0,response.stderr);
    return JSON.parse(response.stdout).result as {isError:boolean;structuredContent:{external?:{id:string;relationship:string}[]}};
  };
  const id="I_transport",key="81",url="https://github.com/example/main/issues/81";
  const task="fixture-task";
  const linked=cli("link-external","--task",task,"--id",id,"--key",key,"--url",url,"--relationship","contribution");
  assert.equal(linked.status,0,linked.stderr||linked.stdout);
  const inspected=mcp("task_tracker_inspect_external",{task,remoteId:id});
  assert.equal(inspected.isError,false);
  assert.equal(inspected.structuredContent.external?.find(edge=>edge.id===id)?.relationship,"contribution");
  const second=cli("create","--slug","second","--title","Second","--description","A separate contribution");
  assert.equal(second.status,0,second.stderr||second.stdout);
  assert.equal(mcp("task_tracker_link_external",{task:"second",id,key,url,relationship:"contribution"}).isError,false);
  const path=join(root,"tasks/second/task.md"),before=await readFile(path);
  const refused=cli("unlink-external","--task","second","--remote-id",id,"--relationship","mirror");
  assert.notEqual(refused.status,0);
  assert.deepEqual(await readFile(path),before);
  assert.equal(mcp("task_tracker_unlink_external",{task:"second",remoteId:id,relationship:"reference"}).isError,false);
  const after=cli("inspect-external","--task","second","--remote-id",id);
  assert.equal(after.status,0,after.stderr||after.stdout);
  assert.equal(JSON.parse(after.stdout).external[0].relationship,"reference");
});
test("CLI maps repeatable gate flags without breaking singular gate resolution",async()=>{const root=await mkdtemp(join(tmpdir(),"rke-cli-gate-"));spawnSync("git",["init"],{cwd:root});assert.equal(spawnSync(process.execPath,["dist/src/cli.js","activate","--root",root],{encoding:"utf8"}).status,0);assert.equal(spawnSync(process.execPath,["dist/src/cli.js","gate","add","--gate","validation","--root",root],{encoding:"utf8"}).status,0);const resolved=spawnSync(process.execPath,["dist/src/cli.js","gate","resolve","--gate","validation","--evidence","passed","--root",root],{encoding:"utf8"});assert.equal(resolved.status,0,resolved.stderr);assert.match(resolved.stdout,/gate-resolved/);});
test("CLI maps tracker preview scope as one destination",async()=>{
  const root=await mkdtemp(join(tmpdir(),"rke-cli-tracker-"));
  spawnSync("git",["init"],{cwd:root});
  await writeFile(join(root,"packages.yml"),"schemaVersion: 1\nstatus: accepted\npackages:\n  - id: WP-1\n    title: Lookup\n    summary: Find an invoice.\n    acceptance: [An invoice is returned by ID.]\n");
  const cli=(...args:string[])=>spawnSync(process.execPath,["dist/src/cli.js","tracker","preview","--packages","packages.yml","--tracker","github",...args,"--root",root],{encoding:"utf8"});
  const preview=cli("--scope","team/invoices");
  assert.equal(preview.status,0,preview.stderr);
  assert.equal((JSON.parse(preview.stdout) as Record<string,unknown>).publication,"not performed");
  const repeated=cli("--scope","team/invoices","--scope","other/repo");
  assert.equal(repeated.status,2);
  assert.match(repeated.stderr,/exactly one --scope/);
});
test("legacy MCP exposes all operations and survives a failed call",async()=>{const root=await mkdtemp(join(tmpdir(),"rke-mcp-"));spawnSync("git",["init"],{cwd:root});const requests=[{jsonrpc:"2.0",id:1,method:"initialize",params:{}},{jsonrpc:"2.0",id:2,method:"tools/list",params:{}},{jsonrpc:"2.0",id:3,method:"tools/call",params:{name:"unknown",arguments:{}}},{jsonrpc:"2.0",id:4,method:"ping",params:{}}].map(v=>JSON.stringify(v)).join("\n")+"\n";const result=spawnSync(process.execPath,["dist/src/mcp.js","--root",root],{input:requests,encoding:"utf8"});assert.equal(result.status,0);const responses=result.stdout.trim().split(/\r?\n/).map(line=>JSON.parse(line) as Record<string,unknown>);assert.equal(((responses[1]!.result as Record<string,unknown>).tools as unknown[]).length,OPERATIONS.length);assert.equal(responses[3]!.id,4);assert.equal(((responses[2]!.result as Record<string,unknown>).isError),true);});
test("modern MCP discovery declares both protocol versions",()=>{const request={jsonrpc:"2.0",id:1,method:"server/discover",params:{_meta:{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}};const result=spawnSync(process.execPath,["dist/src/mcp.js"],{input:`${JSON.stringify(request)}\n`,encoding:"utf8"});const response=JSON.parse(result.stdout) as Record<string,unknown>;assert.deepEqual((response.result as Record<string,unknown>).supportedVersions,["2026-07-28","2025-11-25"]);});
test("packaged evaluator discovers the canonical eleven-case corpus",()=>{const result=spawnSync(process.execPath,["dist/src/evaluate-agent.js","--list"],{encoding:"utf8"});assert.equal(result.status,0,result.stderr);const output=JSON.parse(result.stdout) as Record<string,unknown>;assert.equal(output.caseCount,11);});

test("CLI help discovers commands and shared documentation schema without opening a repository",async()=>{
  const root=await mkdtemp(join(tmpdir(),"rke-help-"));
  const cli=(...args:string[])=>spawnSync(process.execPath,[join(process.cwd(),"dist/src/cli.js"),...args],{cwd:root,encoding:"utf8",windowsHide:true});
  const overview=cli("--help");
  assert.equal(overview.status,0,overview.stderr);
  const listing=JSON.parse(overview.stdout) as {commands:{command:string}[]};
  assert.ok(listing.commands.some(command=>command.command==="documentation assess"));
  const detail=cli("documentation","disposition","--help");
  assert.equal(detail.status,0,detail.stderr);
  const help=JSON.parse(detail.stdout) as {commands:{inputSchema:unknown}[];argumentAliases:Record<string,string>};
  assert.deepEqual(help.commands[0]?.inputSchema,OPERATIONS.find(operation=>operation.name==="repo_documentation_disposition")!.inputSchema);
  assert.equal(help.argumentAliases["reviewed-document"],"reviewedDocuments");
  assert.equal(cli("help","documentation","--root",root).status,0);
  const {readdir}=await import("node:fs/promises");
  assert.deepEqual(await readdir(root),[],"help must not create repository state or cache");
});
