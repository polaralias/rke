(()=>{
 const main=document.querySelector("main"),theme=document.body.classList[0],view=document.body.dataset.shortlistView;
 const head=document.querySelector("header"),nav=head.querySelector(".nav"),brand=head.querySelector(".brand");
 const shell=document.createElement("div");shell.className="desktop-shell";main.before(shell);
 const rail=document.createElement("aside");rail.className="workspace-rail";shell.append(rail,main);
 const mast=document.createElement("div");mast.className="rail-brand";mast.append(brand);
 const name=document.createElement("span");name.textContent=theme[0].toUpperCase()+theme.slice(1);mast.append(name);
 const picker=document.createElement("select");picker.setAttribute("aria-label","Appearance");
 for(const t of ["studio","current","signal"])picker.add(new Option(t[0].toUpperCase()+t.slice(1),t));picker.value=theme;
 picker.onchange=()=>parent.postMessage({type:"rke-review-route",design:picker.value,view},"*");
 const label=document.createElement("label");label.className="appearance";label.append("Appearance",picker);
 rail.append(mast,nav);const commands=head.querySelector(".launch-commands");if(commands)rail.append(commands);rail.append(label);head.hidden=true;
 const heading=document.createElement("header");heading.className="workspace-heading";
 const path=document.createElement("span");path.textContent="RKE  /  Workspace";const title=document.createElement("h1");
 title.textContent={kanban:"Task board",reader:"Document reader",graph:"Relationship graph"}[view];heading.append(path,title);main.prepend(heading);
 function mountPanel(panel){
  const slot=document.createElement("div");
  slot.className="panel-slot";
  panel.before(slot);
  slot.append(panel);
  panel.hidden=false;
  slot.inert=true;
  return open=>{
   slot.inert=!open;
   slot.parentElement.classList.toggle("panel-open",open);
  };
 }
 if(view==="kanban"){
  const board=main.querySelector(".board"),toolbar=main.querySelector(".toolbar"),actions=main.querySelector(".page-title .actions");
  const laneTitles=[...board.querySelectorAll(".column-head h2")];
  const laneTitleObserver=new ResizeObserver(()=>{
   const height=Math.max(0,...laneTitles.map(title=>title.getBoundingClientRect().height));
   board.style.setProperty("--lane-title-height",height+"px");
  });
  laneTitles.forEach(title=>laneTitleObserver.observe(title));
  if(actions)heading.append(actions);
  const tray=document.createElement("section");tray.className="selection-tray";tray.setAttribute("aria-label","Selected task");
  const data=JSON.parse(document.querySelector("#prototype-data").textContent);
  const id=document.createElement("small"),title=document.createElement("h2"),desc=document.createElement("p"),details=document.createElement("div"),meta=document.createElement("div"),open=document.createElement("button");
  details.append(id,title,desc);meta.className="selection-meta";open.textContent="Open task";const layout=document.createElement("div");
  layout.className="selection-layout";
  board.before(layout);
  const close=document.createElement("button");
  close.textContent="Close details";
  tray.append(close,details,meta,open);
  layout.append(board,tray);
  const showPanel=mountPanel(tray);
  let selected,opening=false;
  function clear(returnFocus=false){
   if(returnFocus)selected?.focus({preventScroll:true});
   selected?.removeAttribute("aria-pressed");
   selected=null;
   showPanel(false);
  }
  close.onclick=()=>clear(true);
  layout.addEventListener("keydown",event=>{
   if(event.key==="Escape"&&selected)clear(true);
  });
  function select(card){
   if(card===selected){clear();return;}
   showPanel(true);
   const task=data.tasks.find(t=>t[0]===card.dataset.task);if(!task)return;
   selected?.removeAttribute("aria-pressed");selected=card;card.setAttribute("aria-pressed","true");
   id.textContent=task[0]+"  /  "+data.states[task[3]];title.textContent=task[1];desc.textContent=task[2];
   meta.replaceChildren();for(const [term,value] of [["Owner",task[5]],["Estimate",task[6]],["Area",task[4]]]){const group=document.createElement("div"),key=document.createElement("small"),val=document.createElement("strong");key.textContent=term;val.textContent=value;group.append(key,val);meta.append(group);}
  }
  board.addEventListener("click",e=>{const card=e.target.closest(".task");if(card&&!opening){e.stopImmediatePropagation();select(card);}},true);
  document.addEventListener("click",event=>{
   if(selected&&!event.target.closest(".task,.selection-tray,dialog"))clear();
  },true);
  open.onclick=()=>{opening=true;try{selected?.click();}finally{opening=false;}};
  function reconcile(){if(selected&&!selected.getClientRects().length)clear();}
  new MutationObserver(reconcile).observe(board,{childList:true,subtree:true});
  toolbar?.addEventListener("input",()=>requestAnimationFrame(reconcile));toolbar?.addEventListener("change",()=>requestAnimationFrame(reconcile));
 }
 if(view==="reader"&&main.classList.contains("focus-mode"))main.querySelector("#focus-toggle")?.click();
 if(view==="graph"){
  const inspector=main.querySelector(".graph-inspector");
  const canvas=main.querySelector("#graph-canvas");
  const panel=document.createElement("section");
  panel.className="record-panel";
  panel.setAttribute("aria-label","Record details");
  panel.hidden=true;
  const close=document.createElement("button");
  close.textContent="Close details";
  inspector.before(panel);
  inspector.hidden=false;
  panel.append(close,inspector);
  main.querySelector('[aria-controls="graph-inspector"]')?.remove();
  main.querySelector(".close-graph-details")?.remove();
  const focus=main.querySelector("#graph-focus");
  const showPanel=mountPanel(panel);
  function show(open){
   showPanel(open);
   focus.disabled=!open;
  }
  function clear(restoreFocus){
   const id=canvas.querySelector(".graph-node.selected")?.dataset.node;
   document.dispatchEvent(new Event("clear-graph-selection"));
   if(restoreFocus)(canvas.querySelector('[data-node="'+id+'"]')||canvas).focus({preventScroll:true});
  }
  close.onclick=()=>clear(true);
  main.addEventListener("keydown",event=>{
   if(event.key==="Escape"&&!panel.parentElement.inert){event.stopPropagation();clear(true);}
  },true);
  canvas.addEventListener("click",event=>{
   if(!panel.parentElement.inert&&!event.target.closest(".graph-node,button,a"))clear(false);
  });
  document.addEventListener("graph-selection",event=>show(event.detail!==null));
  show(false);
  document.dispatchEvent(new Event("desktop-graph-mounted"));
 }
})();
