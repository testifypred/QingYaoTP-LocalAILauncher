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
await ev("cwEnsureEditor(); cwCM.setValue("+JSON.stringify(CODE)+"); cwCM.clearHistory(); cwCM.refresh(); 1");
await sleep(300);
const snap = () => ev("(() => { const b=document.getElementById('cwTrackBox'); const r=b?b.getBoundingClientRect():null; const cs=b?getComputedStyle(b):null; return JSON.stringify({styleH:b?b.style.height:null, styleTop:b?b.style.top:null, rectH:r?Math.round(r.height):-1, rectTop:r?Math.round(r.top):-1, csH:cs?cs.height:null, tr:cs?cs.transition:null, on:b?b.className:null, title:(document.getElementById('cwReadTitle')||{}).textContent, scrollTop:cwCM.getScrollInfo().top}); })()");
const steps = [
  "{phase:'read',line:3,endLine:3,note:''}",
  "{phase:'read',line:7,endLine:7,note:'越界'}",
  "{phase:'read',line:3,endLine:5,note:''}",
];
for (const s of steps) {
  await ev("cwTrackProgress("+s+")");
  await sleep(120); const a = await snap();
  await sleep(300); const b = await snap();
  await sleep(500); const c = await snap();
  console.log("STEP", s); console.log("  120ms", a); console.log("  420ms", b); console.log("  920ms", c);
}
ws.close();
