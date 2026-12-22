'use strict';
import { WebGLCourse } from '/renderer.mjs';
const $=id=>document.getElementById(id);
const names={alice:'Oyuncu 1',bob:'Oyuncu 2'};
const canvas=$('view');
const angle=$('angle'),power=$('power');
const token=(location.hash.match(/^#invite=([a-f0-9]{64})$/)||[])[1];
let actor=null, snapshot=null, inFlight=false,renderer=null;
const retired=new Set();
try{renderer=new WebGLCourse(canvas);$('renderStatus').textContent='WebGL sahası hazır';}
catch(err){$('renderStatus').textContent='WebGL kullanılamıyor: '+err.message;}
function vector(){const a=Number(angle.value)*Math.PI/180,p=Number(power.value);return{x:Math.cos(a)*p,y:Math.sin(a)*p};}
function paint(message){
  if(!snapshot)return;
  const turn=snapshot.currentPlayerId;
  $('you').textContent=names[actor]||'—';
  $('turn').textContent=turn?names[turn]:'Tur tamamlandı';
  $('version').textContent=String(snapshot.version);
  $('angleValue').textContent=angle.value+'°';$('powerValue').textContent=Number(power.value).toFixed(1);
  $('scores').replaceChildren(...snapshot.players.map(p=>{
    const item=document.createElement('li');const n=document.createElement('span');const s=document.createElement('strong');
    n.textContent=names[p.id]+(p.holed?' ✓':'');s.textContent=`${p.strokes} vuruş`;item.append(n,s);return item;
  }));
  const myTurn=!snapshot.finished && turn===actor;
  $('shoot').disabled=inFlight||!myTurn||!renderer;
  $('reset').disabled=inFlight||actor!=='alice';
  if(message) $('status').textContent=message;
  else if(snapshot.finished){
    const sorted=[...snapshot.players].sort((a,b)=>a.strokes-b.strokes);
    const winners=sorted.filter(p=>p.strokes===sorted[0].strokes);
    $('status').textContent=winners.length>1?'Beraberlik!':names[winners[0].id]+' kazandı!';
  } else $('status').textContent=myTurn?'Sıra sende! Açıyı/gücü seç ve Vur.':`${names[turn]} oynuyor; oyun durumu otomatik yenileniyor.`;
  if(renderer)renderer.render(snapshot,Number(angle.value)*Math.PI/180,Number(power.value));
}
function accept(state,reason){
  const fresh=state?.snapshot;
  if(!fresh||retired.has(fresh.sessionId))return;
  actor=state.you;
  if(snapshot&&snapshot.sessionId===fresh.sessionId&&fresh.version<snapshot.version)return;
  if(snapshot&&snapshot.sessionId!==fresh.sessionId)retired.add(snapshot.sessionId);
  snapshot=fresh;
  paint(reason);
}
async function api(path,method='GET',body){
  const response=await fetch(path,{method,headers:{Authorization:`Bearer ${token}`,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined,cache:'no-store'});
  const data=await response.json();
  if(!response.ok)throw new Error(data.error||`HTTP ${response.status}`);
  return data;
}
async function poll(){
  if(!token || inFlight)return;
  try{accept(await api('/api/state'));}
  catch(err){$('status').textContent='Bağlantı sorunu: '+err.message;$('shoot').disabled=true;}
}
async function command(path,body){
  if(!snapshot||inFlight)return;
  inFlight=true;paint('Sunucu yanıtı bekleniyor…');
  let message;
  try{accept(await api(path,'POST',body));}
  catch(err){message='İşlem reddedildi: '+err.message;await pollAfterError();}
  finally{inFlight=false;paint(message);}
}
async function pollAfterError(){try{accept(await api('/api/state'));}catch{/* show original error */}}
$('shoot').addEventListener('click',()=>{if(snapshot?.currentPlayerId===actor&&!inFlight)command('/api/shot',{sessionId:snapshot.sessionId,version:snapshot.version,vector:vector()});});
$('reset').addEventListener('click',()=>{if(actor==='alice'&&!inFlight&&snapshot)command('/api/reset',{sessionId:snapshot.sessionId});});
for(const item of [angle,power])item.addEventListener('input',()=>paint());
if(!token){$('status').textContent='Davet bağlantısı eksik. Sunucunun terminalde gösterdiği iki ayrı bağlantıdan birini aç.';}
else {poll();setInterval(poll,800);}
