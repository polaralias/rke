const {theme,pages,tasks,states,graph,layouts}=JSON.parse(document.querySelector("#phone-data").textContent);
const screen=document.querySelector("#screen"),sheet=document.querySelector("#sheet");
tasks.push(["RKE-021","Separate generated and canonical records","",5,"Knowledge","James",""],["RKE-023","Keep source links repository-bound","",5,"Reader","James",""]);
const escape=text=>String(text).replace(/[&<>"']/g,char=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[char]));
let view="INITIAL_PHONE_VIEW",lane=theme==="signal"?1:2,owner="",taskQuery="",large=false,showDone=false,focus="repo",showAll=false,typeFilter="";
let saved=[],draftCount=0,review="Review required",category="Architecture",fixed=false;
const send=(type,extra={})=>parent.postMessage({type,view:view==="edit"?"reader":view,design:theme,...extra},"*");
const byId=id=>graph.nodes.find(n=>n.id===id);
function openSheet(title,body){
 sheet.innerHTML='<header><h2>'+escape(title)+'</h2><button aria-label="Close">Close</button></header>'+body;
 sheet.querySelector("button").onclick=()=>sheet.close();if(!sheet.open)sheet.showModal();
}
function choices(title,items,choose){
 openSheet(title,items.map((item,i)=>'<button class="choice" data-choice="'+i+'">'+escape(item)+'</button>').join(""));
 sheet.querySelectorAll("[data-choice]").forEach(button=>button.onclick=()=>{sheet.close();choose(items[+button.dataset.choice]);});
}
function route(next){if(view==="edit"&&draftCount&&next!=="edit"){choices("Discard unsaved changes?",["Keep editing","Discard changes"],choice=>{if(choice==="Discard changes"){draftCount=0;route(next);}});return;}
 view=next;paint();send("rke-review-route");}
function search(title,items,choose){
 openSheet(title,'<input aria-label="Search" type="search"><div class="results"></div>');
 const input=sheet.querySelector("input"),list=sheet.querySelector(".results");
 function update(){list.replaceChildren();for(const item of items.filter(s=>s.toLowerCase().includes(input.value.toLowerCase()))){const b=document.createElement("button");b.className="choice";b.textContent=item;b.onclick=()=>{sheet.close();choose(item);};list.append(b);}if(!list.children.length)list.textContent="No matches";}
 input.oninput=update;update();input.focus();
}
function taskDetail(task){openSheet(task[0],'<h3>'+escape(task[1])+'</h3><p>'+escape(task[2])+'</p><p>'+escape(states[task[3]]||"Completed")+' · '+escape(task[5])+' · '+escape(task[6])+'</p>');}
function board(){
 const main=screen.querySelector("main"),tabs=[...screen.querySelectorAll('[role=tab]')];
 if(tabs.length<states.length){for(let i=tabs.length;i<states.length;i++){const b=tabs[0].cloneNode(true);tabs[0].parentElement.append(b);tabs.push(b);}}
 tabs.forEach((b,i)=>{b.textContent=states[i]+" "+tasks.filter(t=>t[3]===i).length;b.setAttribute("aria-selected",String(lane===i));b.onclick=()=>{lane=i;showDone=false;board();};});
 const active=tabs[lane];if(active)active.parentElement.scrollLeft=Math.max(0,active.offsetLeft-active.parentElement.clientWidth*.45);
 main.replaceChildren();
 const matches=tasks.filter(t=>(showDone?t[3]>=states.length:t[3]===lane)&&(!owner||t[5]===owner)&&(!taskQuery||t.join(" ").toLowerCase().includes(taskQuery.toLowerCase())));
 for(const t of matches){const card=document.createElement("button");card.className="task-card";card.innerHTML='<span class="pair"><span>'+escape(t[0])+'</span>'+escape(t[6])+'</span><strong>'+escape(t[1])+'</strong><small>'+escape(t[2])+'</small><span class="pair"><span class="label">'+escape(t[4])+'</span>'+escape(t[5])+'</span>';card.onclick=()=>taskDetail(t);main.append(card);}
 if(!matches.length)main.append(document.createTextNode("No matching tasks."));
 const completed=document.createElement("button");completed.className="action";completed.textContent=showDone?"Back to "+states[lane]:"⌄  Completed · "+tasks.filter(t=>t[3]>=states.length).length+" tasks";completed.onclick=()=>{showDone=!showDone;board();};main.append(completed);
 if(owner||taskQuery){const reset=document.createElement("button");reset.className="action";reset.textContent="Clear filters";reset.onclick=()=>{owner=taskQuery="";board();};main.prepend(reset);}
 screen.querySelector('[aria-label="Search tasks"]').onclick=()=>{openSheet("Search tasks",'<form><input aria-label="Task search" type="search"><button>Apply</button></form>');sheet.querySelector("form").onsubmit=e=>{e.preventDefault();taskQuery=sheet.querySelector("input").value;sheet.close();board();};};
 screen.querySelector('[aria-label="Filter by owner"]').onclick=()=>choices("Filter by owner",["All owners",...new Set(tasks.map(t=>t[5]))],v=>{owner=v==="All owners"?"":v;board();});
 screen.querySelector("header button:last-child").onclick=()=>{openSheet("New task",'<form><label>Title<input required maxlength="120"></label><button>Create task</button></form>');sheet.querySelector("form").onsubmit=e=>{e.preventDefault();const title=sheet.querySelector("input").value.trim();if(!title)return;tasks.push(["LOCAL-"+(tasks.length+1),title,"",lane,"Local","Unassigned",""]);sheet.close();owner=taskQuery="";showDone=false;board();};};
}
function reader(){
 const main=screen.querySelector("main"),paragraphs=[...main.querySelectorAll("p")].slice(0,3);
 saved.forEach((value,i)=>{if(paragraphs[i])paragraphs[i].innerHTML=value;});
 if(view==="reader"){
  const badge=main.querySelector("h1+div");if(badge){const label=badge.firstElementChild;if(label)label.lastChild.textContent=review;const meta=badge.lastElementChild;if(meta!==label)meta.textContent=category+" · Authored";}
  const toc=[...main.querySelectorAll("button")].find(b=>b.textContent.includes("On this page"));
  if(toc)toc.onclick=()=>choices("On this page",[...main.querySelectorAll("h1,h2")].map(h=>h.textContent),v=>[...main.querySelectorAll("h1,h2")].find(h=>h.textContent===v)?.scrollIntoView({block:"center"}));
  screen.querySelector('[aria-label="Search"]').onclick=()=>search("Find a record",graph.nodes.map(n=>n.title),v=>{focus=graph.nodes.find(n=>n.title===v).id;route("graph");});
  screen.querySelector('[aria-label="Text size and reading options"]').onclick=()=>choices("Text size",["Standard","Large"],v=>{large=v==="Large";screen.classList.toggle("large",large);});
  main.querySelectorAll('a[href="#"]').forEach(a=>a.onclick=e=>{e.preventDefault();choices("Documents",graph.nodes.filter(n=>n.type==="Knowledge"||n.id==="repo").map(n=>n.title),v=>{focus=graph.nodes.find(n=>n.title===v).id;route("graph");});});
  return;
 }
 let nextReview=review,nextCategory=category,nextFixed=fixed;
 const status=screen.querySelector("header>span");
 function count(){draftCount++;status.textContent=draftCount+" unsaved change"+(draftCount===1?"":"s");}
 status.textContent="Editing";draftCount=0;
 paragraphs.forEach(p=>{p.querySelector('[aria-hidden]')?.remove();p.contentEditable="true";p.oninput=count;});
 for(const [i,a] of [...screen.querySelectorAll("header a")].entries())a.onclick=e=>{e.preventDefault();if(i){saved=paragraphs.map(p=>p.innerHTML);review=nextReview;category=nextCategory;fixed=nextFixed;draftCount=0;}route("reader");};
 const [statusButton,typeButton]=main.querySelectorAll("button");statusButton.textContent=review;typeButton.textContent=category;
 statusButton.onclick=()=>choices("Review status",["Review required","Reviewed"],v=>{nextReview=v;statusButton.textContent=v;count();});
 typeButton.onclick=()=>choices("Document type",["Architecture","Knowledge","Decision"],v=>{nextCategory=v;typeButton.textContent=v;count();});
 const fix=main.querySelector('a[href="#"]');if(fix){if(fixed)fix.parentElement.textContent="Linked to src/reader.ts";else fix.onclick=e=>{e.preventDefault();nextFixed=true;fix.parentElement.textContent="Linked to src/reader.ts";count();};}
 let activeParagraph=paragraphs[0];paragraphs.forEach(p=>{p.onfocus=()=>activeParagraph=p;p.onpaste=e=>{e.preventDefault();document.execCommand("insertText",false,e.clipboardData.getData("text/plain"));};p.ondrop=e=>e.preventDefault();});
 const tools=screen.querySelector('[role=toolbar]');tools.querySelectorAll("button").forEach(b=>{b.disabled=false;b.onmousedown=e=>e.preventDefault();b.onclick=()=>{activeParagraph.focus();const name=b.getAttribute("aria-label");if(name==="Link"){openSheet("Insert link",'<form><input aria-label="HTTPS address" type="url" required><button>Insert</button></form>');sheet.querySelector("form").onsubmit=e=>{e.preventDefault();const url=sheet.querySelector("input").value;if(!url.startsWith("https://"))return;sheet.close();activeParagraph.focus();const link=document.createElement("a");link.href=url;link.textContent=url;link.target="_blank";link.rel="noopener noreferrer";document.execCommand("insertHTML",false,link.outerHTML);};return;}const cmd={Heading:["formatBlock","h2"],Bold:["bold"],Italic:["italic"],List:["insertUnorderedList"],Code:["formatBlock","pre"],Undo:["undo"],Redo:["redo"]}[name];if(cmd)document.execCommand(cmd[0],false,cmd[1]);};});
}
let releaseCamera;
function graphCanvas(){
 const box=document.createElement("div");box.className="graph-card";box.id="graph-canvas";
 const edges=graph.edges.map(()=>'<path class="graph-edge" fill="none"/>').join("");
 const nodes=graph.nodes.map(n=>'<g class="graph-node" data-node="'+escape(n.id)+'" role="button" tabindex="0" aria-label="'+escape(n.title)+'"><title>'+escape(n.title)+'</title><rect class="hit" width="184" height="72"/><rect class="node-card" width="184" height="72" rx="'+(theme==="signal"?0:12)+'"/><text class="node-title" text-anchor="middle" x="92" y="33">'+escape(n.title)+'</text><text class="node-type" text-anchor="middle" x="92" y="55">'+escape(n.type)+'</text></g>').join("");
 box.innerHTML='<svg class="graph-svg" aria-label="Repository relationship graph" role="group"><defs><marker id="graph-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto"><path d="M0 0L10 5L0 10z" fill="var(--line)"/></marker></defs><g>'+edges+nodes+'</g></svg><div class="camera-controls" role="group" aria-label="Graph zoom"><button id="graph-out" aria-label="Zoom out">−</button><button id="graph-in" aria-label="Zoom in">+</button><button id="graph-reset" aria-label="Fit whole graph">Fit</button></div>';
 const dataset=document.createElement("script");dataset.type="application/json";dataset.id="graph-data";dataset.textContent=JSON.stringify({edges:graph.edges});box.append(dataset);
 return box;
}
function graphView(){
 const root=screen.firstElementChild,header=root.querySelector("header"),nav=root.querySelector('nav[aria-label=Workspace]');
 const existing=root.querySelector("#graph-canvas"),box=existing||graphCanvas();
 const node=byId(focus)||byId("repo");
 const connected=new Set(graph.edges.filter(e=>e.from===node.id||e.to===node.id).map(e=>e.from===node.id?e.to:e.from));
 const related=graph.nodes.filter(n=>connected.has(n.id));
 const list=(showAll?graph.nodes.filter(n=>n.id!==node.id):related).filter(n=>!typeFilter||n.type===typeFilter);
 const openNode=id=>{focus=id;graphView();};
 for(const g of box.querySelectorAll("[data-node]")){
   const id=g.dataset.node;g.setAttribute("aria-pressed",String(id===focus));g.classList.toggle("dim",Boolean(typeFilter&&byId(id).type!==typeFilter&&id!==focus));
   g.onclick=()=>openNode(id);g.onkeydown=e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();openNode(id);}};
 }
 box.querySelectorAll(".graph-edge").forEach((path,i)=>{const edge=graph.edges[i];path.classList.toggle("active",edge.from===focus||edge.to===focus);});
 const panel=document.createElement("section");panel.className="graph-list";panel.innerHTML='<div class="summary"><span>'+graph.nodes.length+' records · '+graph.edges.length+' relationships</span><button class="action">'+(showAll?"Focus":"Show all")+'</button></div><h1>'+escape(node.title)+'</h1><div class="summary"><span>'+escape(node.type)+'</span><button class="action">Open ›</button></div><h2 style="font-size:14px"> '+(showAll?"All records":"Connected")+' · '+list.length+'</h2>';
 panel.querySelector("button").onclick=()=>{showAll=!showAll;graphView();};
 panel.querySelectorAll("button")[1].onclick=()=>{if(node.id==="repo")return route("reader");const task=tasks.find(t=>t[1]===node.title);if(task)return taskDetail(task);openSheet(node.title,'<p>'+escape(node.description)+'</p><small>'+escape(node.path)+'</small>');};
 list.forEach(n=>{const b=document.createElement("button");b.className="row";b.innerHTML=(n.type==="Task"?"▪":n.type==="Source"?"◆":"●")+" "+escape(n.title)+'<small>'+escape(n.type)+'</small> ›';b.onclick=()=>openNode(n.id);panel.append(b);});
 if(existing)root.querySelector(".graph-list").replaceWith(panel);
 else{root.replaceChildren(header,box,panel,nav);releaseCamera=mountGraphCamera(layouts);}
 header.querySelector('[aria-label="Find a record"]').onclick=()=>search("Find a record",graph.nodes.map(n=>n.title),v=>openNode(graph.nodes.find(n=>n.title===v).id));
 header.querySelector('[aria-label="Filter by record type"]').onclick=()=>choices("Record type",["All types",...new Set(graph.nodes.map(n=>n.type))],v=>{typeFilter=v==="All types"?"":v;graphView();});
}
function paint(){
 releaseCamera?.();releaseCamera=undefined;
 screen.innerHTML=pages[view]||pages.reader;screen.classList.toggle("large",large);
 if(view==="kanban")board();else if(view==="graph")graphView();else reader();
 screen.querySelectorAll('nav[aria-label=Workspace] a').forEach((a,i)=>a.onclick=e=>{e.preventDefault();route(["kanban","reader","graph"][i]);});
 const brand=[...screen.querySelectorAll("header a")].find(a=>a.textContent.trim()==="RKE");
 if(brand){brand.title="Workspace appearance";brand.setAttribute("aria-label","Workspace appearance");brand.onclick=e=>{e.preventDefault();choices("Appearance",["Studio","Current","Signal"],v=>send("rke-review-route",{design:v.toLowerCase()}));};}
 if(view==="reader")screen.querySelector("header div a").onclick=e=>{e.preventDefault();view="edit";paint();};
}
window.addEventListener("message",e=>{if(e.source===parent&&e.data?.type==="phone-view"&&["kanban","reader","graph"].includes(e.data.view)&&view!==e.data.view){if(view==="edit"&&e.data.view==="reader")return;route(e.data.view);}});
paint();send("rke-review-ready");
