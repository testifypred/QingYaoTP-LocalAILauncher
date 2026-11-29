import WebSocket from "ws";
const BASE="http://127.0.0.1:8099", CDP="http://127.0.0.1:9333";
const list=await (await fetch(CDP+"/json/list")).json();
const page=list.find(t=>t.type==="page"&&t.url.includes("127.0.0.1:8099"));
if(!page){console.log("no page");process.exit(2);}
const ws=new WebSocket(page.webSocketDebuggerUrl,{perMessageDeflate:false});
await new Promise((r,j)=>{ws.once("open",r);ws.once("error",j);});
let id=0;const pend=new Map();
ws.on("message",(raw)=>{const m=JSON.parse(raw.toString());if(m.id&&pend.has(m.id)){pend.get(m.id)(m);pend.delete(m.id);}});
const send=(m,p={})=>new Promise(res=>{const i=++id;pend.set(i,res);ws.send(JSON.stringify({id:i,method:m,params:p}));});
const ev=async(e)=>{const r=await send("Runtime.evaluate",{expression:e,returnByValue:true,awaitPromise:true});if(r.result?.exceptionDetails)throw new Error(r.result.exceptionDetails.exception?.description||"eval fail");return r.result?.result?.value;};
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
const CODE=["function sum(list) {","  let total = 0;","  for (let i = 0; i <= list.length; i++) {","    total += list[i];","  }","  return total;","}","const out = sum([1, 2, 3]);","console.log(out);","// 尾部备注"].join("\n");
await ev("document.getElementById('codeBtn').click()");
for(let i=0;i<30;i++){ if(await ev("!document.getElementById('codeModal').hidden")) break; await sleep(200); }
await ev("cwApplyReviewOpen(true)"); await sleep(400);
await ev("cwEnsureEditor(); cwCM.setValue("+JSON.stringify(CODE)+"); cwCM.refresh(); 1");
await sleep(300);
await ev("cwTrackProgress({phase:'read',line:3,endLine:5,note:''})");
await sleep(500);
const out = await ev("(() => { const cm=cwCM; const n=cm.lineCount(); const t0=cm.charCoords({line:2,ch:0},'window'); const t1=cm.charCoords({line:4,ch:cm.getLine(4).length},'window'); const box=document.getElementById('cwTrackBox'); const info=cm.getScrollInfo(); return JSON.stringify({ n, t0top:t0.top, t0bot:t0.bottom, t1top:t1.top, t1bot:t1.bottom, delta:t1.bottom-t0.top, info, styleH:box.style.height, styleTop:box.style.top, rectH:Math.round(box.getBoundingClientRect().height), rectTop:Math.round(box.getBoundingClientRect().top), cls:box.className, barText:(document.getElementById('cwReadTitle')||{}).textContent }); })()");
console.log(out);
ws.close();