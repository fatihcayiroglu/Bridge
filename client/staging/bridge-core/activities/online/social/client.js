'use strict';
import { SocialRoomRenderer } from '/social/renderer.mjs';
const $=id=>document.getElementById(id);
const names={alice:'Oyuncu 1',bob:'Oyuncu 2'};
const token=(location.hash.match(/^#invite=([a-f0-9]{64})$/)||[])[1];
// Invitations are local bearer secrets. Don't leave them in the visible URL after page setup.
if(token && typeof history!=='undefined')history.replaceState(null,'',location.pathname+location.search);
const held=new Set();
let actor=null,room=null,membershipId=null,party=null,renderer=null,busy=false,retiredRoomId=null,connectionUp=true;
try{renderer=new SocialRoomRenderer($('view'));$('renderStatus').textContent='WebGL 3D ortamı hazır';}
catch(err){$('renderStatus').textContent='3D görünüm kullanılamıyor: '+err.message;}
if(token)$('golfLink').href='/#invite='+token;
function paint(message){
 $('network').textContent=connectionUp?'Bağlı':'Bağlantı yok';
 $('you').textContent=names[actor]??'—';
 $('count').textContent=(room?.occupantCount??room?.avatars?.length??0)+' / 16';
 $('revision').textContent=String(room?.revision??'—');
 const me=room?.avatars?.find(a=>a.userId===actor);
 const district=room?.world?.districts?.find(d=>d.id===me?.districtId);
 $('district').textContent=district?.title??'—';
 $('worldGuide').textContent=district ? `🌐 ${district.title} · ${district.subtitle}` : '🌐 4 bölgeyi keşfet';
 if(me&&room?.world?.bounds){
  const b=room.world.bounds;
  $('worldDot').style.left=(100*(me.position.x-b.minX)/(b.maxX-b.minX))+'%';
  $('worldDot').style.top=(100*(me.position.z-b.minZ)/(b.maxZ-b.minZ))+'%';
 }
 const portals=Array.isArray(room?.world?.portals)?room.world.portals:[];
 const portalEntries=portals.map(portal=>{
  const li=document.createElement('li');
  const name=document.createElement('span');
  const button=document.createElement('button');
  const dist=me?Math.hypot(me.position.x-portal.position.x,me.position.z-portal.position.z):Infinity;
  name.textContent=portal.title;
  button.textContent=portal.stage==='lab'?(dist<=portal.activationRadius?'Oyna':'Yaklaş'):'Yakında';
  button.disabled=!membershipId||!connectionUp||busy||portal.stage!=='lab'||dist>portal.activationRadius;
  button.addEventListener('click',()=>activatePortal(portal.id));
  li.append(name,button);
  return li;
 });
 $('portalList').replaceChildren(...portalEntries);
 $('portalStatus').textContent=me ?
   'Oyun Salonu’ndaki kapılara yürü. Yalnızca Mini Golf yerel laboratuvarda açılabilir.' :
   'Kapıları kullanmak için odaya katıl.';
 const joined=Boolean(membershipId);
 const privateRoom=party?.isPrivate===true;
 const host=party?.isHost===true;
 const requesting=party?.requestState==='pending';
 const pending=party?.pendingGuest==='bob';
 $('privacyStatus').textContent=privateRoom?'Özel oda · sadece onaylı katılım':'Açık laboratuvar odası';
 $('privacy').textContent=privateRoom?'Odayı herkese aç':'Özel oda yap';
 $('privacy').disabled=!host||!joined||!connectionUp||busy;
 $('requestInvite').disabled=host||joined||!privateRoom||!connectionUp||busy||requesting||party?.requestState==='approved';
 $('requestInvite').textContent=requesting?'İstek gönderildi':party?.requestState==='approved'?'Onaylandı — katıl':'Katılım izni iste';
 $('approveInvite').disabled=!host||!joined||!privateRoom||!pending||!connectionUp||busy;
 $('denyInvite').disabled=!host||!joined||!privateRoom||!pending||!connectionUp||busy;
 $('kickGuest').disabled=!host||!joined||!privateRoom||!connectionUp||busy||!(room?.avatars??[]).some(a=>a.userId==='bob');
 $('inviteStatus').textContent=host
   ?pending?'Oyuncu 2 katılmak istiyor.':'Bekleyen istek yok.'
   :requesting?'Oda sahibinin onayı bekleniyor.':party?.requestState==='approved'?'Onay verildi. Odaya katılabilirsin.':privateRoom?'Girmek için önce izin iste.':'Bu oda açık.';

 $('join').disabled=!token||!connectionUp||busy||joined;
 $('leave').disabled=!token||!connectionUp||busy||!joined;
 for(const b of document.querySelectorAll('[data-dir]'))b.disabled=!joined||!connectionUp||busy||!renderer;
 $('avatars').replaceChildren(...(room?.avatars??[]).map(avatar=>{
  const li=document.createElement('li'),label=document.createElement('strong'),pos=document.createElement('span');
  label.textContent=names[avatar.userId]??'Katılımcı';
  pos.textContent=`(${avatar.position.x.toFixed(1)}, ${avatar.position.z.toFixed(1)})${avatar.userId===actor?' • sen':''}`;
  li.append(label,pos);return li;
 }));
 if(message)$('status').textContent=message;
 else $('status').textContent=!connectionUp?'Bağlantı kesildi. Kontroller kilitlendi; yeniden bağlanma deneniyor…':joined?'Hareket için WASD veya yön tuşları. İstediğinde odadan ayrıl.':'Odaya katılmak için butona bas.';
 if(renderer&&room)try{renderer.render(room,actor);}catch(err){
   $('renderStatus').textContent='3D çizimi durdu: '+err.message;renderer=null;
 }
}
function accept(data){
 const next=data?.room;
 if(!next||!Array.isArray(next.avatars)||typeof next.roomId!=='string'||!Number.isSafeInteger(next.revision))return;
 if(retiredRoomId===next.roomId)return;
 if(room&&room.roomId!==next.roomId){retiredRoomId=room.roomId;room=null;}
 if(room&&next.revision<room.revision)return;
 actor=data.you;room=next;membershipId=data.membershipId??null;party=data.party??party;
 paint();
}
async function api(path,method='GET',body){
 const response=await fetch(path,{method,cache:'no-store',headers:{Authorization:`Bearer ${token}`,...(body!==undefined?{'Content-Type':'application/json'}:{})},body:body===undefined?undefined:JSON.stringify(body)});
 const data=await response.json();
 if(!response.ok)throw new Error(data.error??`HTTP ${response.status}`);
 return data;
}
async function poll(){
 if(!token||busy)return;
 try{const data=await api('/api/room/state');const recovered=!connectionUp;connectionUp=true;accept(data);if(recovered)paint('Bağlantı geri geldi. Oturum durumunu kontrol et.');}
 catch(err){connectionUp=false;held.clear();paint('Bağlantı kesildi: '+err.message+' · Kontroller kilitlendi.');}
}
/** Heartbeats renew only the currently approved membership; GET snapshots cannot. */
async function heartbeat(){
 if(!token||!connectionUp||!membershipId||busy)return;
 const expected=membershipId;
 try{await api('/api/room/heartbeat','POST',{membershipId:expected});}
 catch(err){
  connectionUp=false;held.clear();paint('Oturum denetimi başarısız: '+err.message+' · Tekrar bağlanılıyor…');
  // The grant may have expired; fetch server truth before enabling any controls.
  // Never silently rejoin or reuse an old membership generation.
  try{const data=await api('/api/room/state');connectionUp=true;accept(data);
   paint(data.membershipId===expected?'Bağlantı yenilendi.':'Oturum süresi doldu. Yeniden katıl.');}
  catch{connectionUp=false;paint('Bağlantı kesildi. Kontroller kilitlendi.');}
 }
}
async function action(path,body){
 if(!token||!connectionUp||busy)return;
 busy=true;paint('Sunucudan onay bekleniyor…');
 let message;
 try{accept(await api(path,'POST',body));}
 catch(err){message='İşlem reddedildi: '+err.message;try{accept(await api('/api/room/state'));}catch{/* report original error */}}
 finally{busy=false;paint(message);}
}
async function activatePortal(portalId){
 if(!token||!connectionUp||!membershipId||busy)return;
 busy=true;paint('Portal yetkisi sunucuda doğrulanıyor…');
 let message;
 try {
  const launch=await api('/api/room/portal','POST',{membershipId,portalId});
  // An explicit local path allowlist prevents hostile server URLs becoming navigation.
  // Only two local shapes are ever navigable: the legacy Mini Golf lab ('/') or
  // the arcade for exactly the portal that was activated. Anything else is refused.
  if(launch.gameId!==portalId)throw new Error('invalid_portal_response');
  if(launch.gameId==='mini-golf'&&launch.launchPath==='/'){location.href=`/#invite=${token}`;return;}
  if(!/^[a-z0-9-]{1,40}$/.test(launch.gameId)||launch.launchPath!==`/arcade/#game=${launch.gameId}`)throw new Error('invalid_portal_response');
  location.href=`/arcade/#game=${launch.gameId}&invite=${token}`;
  return;
 }catch(err){message='Portal reddedildi: '+err.message;}
 finally{busy=false;paint(message);}
}
async function move(dx,dz){
 if(!connectionUp||!membershipId||!room||!actor||busy||!renderer)return;
 const me=room.avatars.find(a=>a.userId===actor);
 if(!me)return;
 const target={x:me.position.x+dx,z:me.position.z+dz};
 const b=room.world?.bounds;
 if(b){if(target.x<b.minX||target.x>b.maxX||target.z<b.minZ||target.z>b.maxZ)return;}
 else if(Math.abs(target.x)>16||Math.abs(target.z)>16)return;
 await action('/api/room/move',{membershipId,sequence:me.sequence+1,position:target});
}
function direction(){
 const x=Number(held.has('arrowright')||held.has('d')||held.has('right'))-Number(held.has('arrowleft')||held.has('a')||held.has('left'));
 const z=Number(held.has('arrowdown')||held.has('s')||held.has('down'))-Number(held.has('arrowup')||held.has('w')||held.has('up'));
 const len=Math.hypot(x,z);
 return len?{x:x/len*.30,z:z/len*.30}:null;
}
$('join').addEventListener('click',()=>{if(!membershipId)action('/api/room/join',{});});
$('leave').addEventListener('click',()=>{if(membershipId){held.clear();action('/api/room/leave',{membershipId});}});
$('privacy').addEventListener('click',()=>{if(party?.isHost&&membershipId)action('/api/room/privacy',{membershipId,enabled:!party.isPrivate});});
$('requestInvite').addEventListener('click',()=>{if(party?.isPrivate&&!party.isHost&&!membershipId)action('/api/room/invite/request',{});});
$('approveInvite').addEventListener('click',()=>{if(party?.isHost&&membershipId)action('/api/room/invite/approve',{membershipId,guest:'bob'});});
$('denyInvite').addEventListener('click',()=>{if(party?.isHost&&membershipId)action('/api/room/invite/deny',{membershipId,guest:'bob'});});
$('kickGuest').addEventListener('click',()=>{if(party?.isHost&&membershipId)action('/api/room/invite/revoke',{membershipId,guest:'bob'});});
const keyNames=new Set(['w','a','s','d','arrowleft','arrowright','arrowup','arrowdown']);
window.addEventListener('keydown',event=>{const k=event.key?.toLowerCase();if(keyNames.has(k)){event.preventDefault?.();held.add(k);}});
window.addEventListener('keyup',event=>{held.delete(event.key?.toLowerCase());});
window.addEventListener('blur',()=>held.clear());
document.addEventListener?.('visibilitychange',()=>{if(document.hidden)held.clear();});
for(const button of document.querySelectorAll('[data-dir]')){
 const dir=button.dataset.dir;
 button.addEventListener('pointerdown',event=>{if(button.disabled)return;event.preventDefault?.();held.add(dir);});
 for(const evt of ['pointerup','pointercancel','pointerleave'])button.addEventListener(evt,()=>held.delete(dir));
 // Keyboard/screen-reader click is a complete single step.
 button.addEventListener('click',()=>{
  if(button.disabled)return;
  const pair={up:[0,-.30],down:[0,.30],left:[-.30,0],right:[.30,0]}[dir];
  move(...pair);
 });
}
if(!token){paint('Davet bağlantısı eksik. Sunucu terminalindeki sosyal oda linkini aç.');}
else{poll();setInterval(poll,550);setInterval(()=>{const d=direction();if(d)move(d.x,d.z);},180);setInterval(heartbeat,3000);}
