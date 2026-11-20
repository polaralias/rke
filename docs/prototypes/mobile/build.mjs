import {signalGraphLayouts} from "../../ui-shortlist/signal-graph.js";
import {readFileSync,writeFileSync} from "node:fs";
import {gunzipSync} from "node:zlib";

const read=name=>readFileSync(new URL(name,import.meta.url),"utf8");
const reference=readFileSync(process.argv[2],"utf8");
const packed=(html,key)=>JSON.parse(html.match(new RegExp('<script type="__bundler/'+key+'">([\\s\\S]*?)</script>'))[1]);
const manifest=packed(reference,"manifest");
const surfaces=packed(reference,"page_order").map(id=>{
  const page=gunzipSync(Buffer.from(manifest[id].data,"base64")).toString();
  const template=packed(page,"template");
  const body=template.split("</helmet>")[1].split("</x-dc>")[0].replaceAll("sc-camel-view-box","viewBox");
  if(/<script\b|\son\w+=|(?:src|href)="(?:https?:|javascript:)/i.test(body))throw Error("Unexpected active content in supplied screen");
  return body;
});
if(surfaces.length!==6)throw Error("Expected six Fable reference screens");
const source=read("../07-workspace-contrast.html");
const payload=/(<script type="application\/json" id="review-data">)([\s\S]*?)(<\/script>)/;
const data=JSON.parse(source.match(payload)[2]);
const fixture=(key,id)=>JSON.parse(data.pages[key].match(new RegExp('id="'+id+'">([\\s\\S]*?)</script>'))[1]);
const tasks=fixture("current-kanban","prototype-data"),graph=fixture("current-graph","graph-data");
const json=value=>JSON.stringify(value).replaceAll("<","\\u003c");
const css=read("phone.css"),script="function mountGraphCamera(graphLayouts){"+read("../refined/graph-camera.js")+"}\n"+read("phone.js");
const palette={
 studio:{"10191d":"eee9e1","1b282e":"fffcf6","293a42":"e1d9cc","f4faf8":"29241f","9de3c6":"9d3825","c4d2d4":"574e46","d3dfde":"3f3830","2c3d44":"b1a394","24403b":"ffe2d2","9fb1b4":"786b60","f5cf85":"5e3b00","3b3320":"f3dfae","f2c46d":"9a6200","56696d":"786b60","40262a":"ffe2d2","f8d3ce":"602921","f4a99f":"993324","5d9482":"88685b","8fc7f0":"315976","f09a8f":"9d3825"},
 signal:{"10191d":"dfdfd8","1b282e":"fffffa","293a42":"eeeee8","f4faf8":"20231f","9de3c6":"a22220","c4d2d4":"4e554d","d3dfde":"252921","2c3d44":"9b9f92","24403b":"ffede4","9fb1b4":"64675e","f5cf85":"573900","3b3320":"f3dfae","f2c46d":"8a5a00","56696d":"64675e","40262a":"ffede4","f8d3ce":"602921","f4a99f":"993324","5d9482":"64675e","8fc7f0":"315976","f09a8f":"a22220"}
};
data.phone={};
for(const theme of ["studio","current","signal"]){
 const pages={};
 for(const [view,index] of Object.entries({reader:0,edit:1,kanban:2,graph:3})){
  const supplied=theme==="studio"&&view==="reader"?4:theme==="signal"&&view==="kanban"?5:index;
  let body=surfaces[supplied];
  if(supplied===index&&theme!=="current")body=body.replace(/#([a-f0-9]{6})/gi,(color,key)=>"#"+(palette[theme][key]??key));
  pages[view]=body;
 }
 data.phone[theme]='<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>RKE mobile workspace</title><style>'+css+'</style><body class="'+theme+'"><div id="screen"></div><dialog id="sheet"></dialog><script id="phone-data" type="application/json">'+json({theme,pages,tasks:tasks.tasks,states:tasks.states,graph,layouts:{network:signalGraphLayouts.network}})+'</script><script>'+script+'</script></body></html>';
}
let output=source.replace(payload,(_m,open,_d,close)=>open+json(data)+close);
output=output.replace('Workspace contrast study · 07','Mobile workspace study · 08')
 .replace("const source=data.pages[key];","const source=phone?data.phone[design]:data.pages[key];")
 .replace("if(previous.dataset.key===key)return;",`const phone=state.viewport==='390'||(state.viewport==='auto'&&matchMedia('(max-width:700px)').matches);
 if(previous.dataset.key===key&&previous.dataset.phone===String(phone))return;
 if(phone&&previous.dataset.phone==='true'&&previous.dataset.theme===design){previous.dataset.key=key;previous.contentWindow.postMessage({type:'phone-view',view:state.view},'*');return;}`)
 .replace("node.dataset.key=key;","node.dataset.key=key;node.dataset.phone=String(phone);node.dataset.theme=design;")
 .replace("node.srcdoc=source.replace", "node.srcdoc=source.replace('INITIAL_PHONE_VIEW',state.view).replace")
 .replace(" readAddress();render();"," readAddress();if(!location.hash){state.design='current';state.view='reader';state.viewport='390';}matchMedia('(max-width:700px)').addEventListener('change',render);render();")
 .replace("</head>",'<style>.frame-surface[data-width="390"] iframe[data-phone="true"]{height:min(844px,85dvh);min-height:450px} @media(max-width:700px){body:has(#primary-preview[data-phone="true"]):not(:has(#overview:not([hidden]))) :is(.review-header,.design-strip,.review-caption,#preview-mode){display:none!important}body:has(#primary-preview[data-phone="true"]) #frames:not(.compare){padding:0!important;margin:0!important}#frames:not(.compare) .frame-surface:has(iframe[data-phone="true"]){width:100%!important;max-width:none!important;padding:0;border:0}#frames:not(.compare) iframe[data-phone="true"]{height:100dvh;min-height:0;border:0}}</style></head>');
writeFileSync(new URL("../08-mobile-workspace.html",import.meta.url),output);
