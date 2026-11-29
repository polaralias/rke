import {readFileSync,writeFileSync} from "node:fs";
const read=name=>readFileSync(new URL(name,import.meta.url),"utf8");
const source=read("../08-mobile-workspace.html");
const payload=/(<script type="application\/json" id="review-data">)([\s\S]*?)(<\/script>)/;
const review=JSON.parse(source.match(payload)[2]),css=read("workspace.css"),script=read("workspace.js");
for(const key of Object.keys(review.pages)){
 if(key.endsWith("-graph")){
  // Adapt the embedded fixture controller only in the desktop study.
  const adapt=(before,after)=>{
   if(!review.pages[key].includes(before)) throw Error("Graph fixture changed: "+before);
   review.pages[key]=review.pages[key].replace(before,()=>after);
  };
  adapt("let selected='repo'","let selected=null");
  adapt("function choose(id){",`function announceSelection(){
   document.dispatchEvent(new CustomEvent('graph-selection',{detail:selected}));
  }
  function clearSelection(){selected=null;focus=false;render();announceSelection();$('graph-announcement').textContent='Selection cleared';}
  document.addEventListener('clear-graph-selection',clearSelection);
  function choose(id){if(selected===id){clearSelection();return;}`);
  adapt("selected=id;render();","selected=id;render();announceSelection();");
  adapt("host.replaceChildren();host.append(el('span','Selected '","if(!n)return;host.replaceChildren();host.append(el('span','Selected '");
  adapt("selected='repo';focus=false;zoom=1","selected=null;announceSelection();focus=false;zoom=1");
  // Wait for the rail and embedded fonts before revealing the fitted overview.
  adapt("new ResizeObserver(setup).observe(canvas);",`new ResizeObserver(setup).observe(canvas);
   document.addEventListener("desktop-graph-mounted",async()=>{
     await document.fonts.ready;
     setup();
     canvas.classList.add("camera-ready");
   },{once:true});`);
  adapt("const previous = size;","const previous = size, previousHome = home;");
  adapt("if (!camera || previous?.w !== size.w || previous?.h !== size.h) camera = { ...home };",`if (!camera) camera = { ...home };
    else if (previous.w !== size.w || previous.h !== size.h) {
      stop();
      const centerX = camera.x + camera.w/2;
      const centerY = camera.y + camera.w*previous.h/previous.w/2;
      const width = home.w * camera.w / previousHome.w;
      camera = { x:centerX-width/2, y:centerY-width*size.h/size.w/2, w:width };
    }`);
 }
 review.pages[key]=review.pages[key].replace("</head>",()=>"<style>"+css+"</style></head>")
   .replace("</body>",()=>"<script>"+script+"</script></body>");
}
const html=source.replace(payload,(_all,open,_data,close)=>open+JSON.stringify(review).replaceAll("<","\\u003c")+close)
 .replace("Mobile workspace study · 08","Desktop workspace study · 09")
 .replace("state.design='current';state.view='reader';state.viewport='390'","state.design=matchMedia('(max-width:700px)').matches?'current':'studio';state.view=matchMedia('(max-width:700px)').matches?'reader':'kanban';state.viewport='auto'");
writeFileSync(new URL("../09-desktop-workspace.html",import.meta.url),html);
