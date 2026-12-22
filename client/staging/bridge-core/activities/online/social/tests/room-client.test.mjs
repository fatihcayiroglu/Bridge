import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';
const dir=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const source=readFileSync(resolve(dir,'client.js'),'utf8').replace("import { SocialRoomRenderer } from '/social/renderer.mjs';",'');
const TOKEN='a'.repeat(64);
class Element{
 constructor(id,dir){this.id=id;this.dataset=dir?{dir}:{};this.events={};this.disabled=true;this.href='';this.children=[];this.textContent='';this.style={};}
 addEventListener(name,handler){(this.events[name]??=[]).push(handler);}
 click(){for(const handler of this.events.click??[])handler({preventDefault(){}});}
 append(...kids){this.children.push(...kids);}
 replaceChildren(...kids){this.children=kids;}
}
function make({hash=`#invite=${TOKEN}`,webgl=true,portalMode='valid',actorId='alice',privateMode=false}={}){
 const names=['view','renderStatus','golfLink','network','you','count','revision','join','leave','avatars','status','district','worldGuide','worldDot','portalList','portalStatus','privacyStatus','privacy','requestInvite','approveInvite','denyInvite','kickGuest','inviteStatus'];
 const elements=Object.fromEntries(names.map(name=>[name,new Element(name)]));
 const directions=['up','left','down','right'].map(d=>new Element(d,d));
 const windowListeners={},intervals=[],calls=[],renders=[],history=[];
 let networkDown=false,joinGeneration=0;
 let state={you:actorId,room:{roomId:'lounge_unit',revision:0,avatars:[]},membershipId:null,party:{isPrivate:privateMode,isHost:actorId==='alice',pendingGuest:null,requestState:'none'}};
 const clone=object=>JSON.parse(JSON.stringify(object));
 const fetch=async(url,opts)=>{
  calls.push({url,opts});
  if(networkDown)throw new Error('network_offline');
  let status=200,data={};
  if(url==='/api/room/join'){
   if(privateMode && actorId!=='alice' && state.party.requestState!=='approved'){
    status=403;data={error:'invite_required'};
   }else if(!state.membershipId){
    state.membershipId=++joinGeneration===1?'b'.repeat(32):'c'.repeat(32);
    state.room.avatars.push({userId:actorId,position:{x:-8,z:-8},sequence:0});state.room.revision++;
    if(state.party.requestState==='approved')state.party.requestState='none';
   }
  }else if(url==='/api/room/privacy'){
   state.party.isPrivate=JSON.parse(opts.body).enabled;
  }else if(url==='/api/room/invite/request'){
   state.party.requestState='pending';
  }else if(url==='/api/room/invite/approve'){
   state.party.pendingGuest=null;
  }else if(url==='/api/room/invite/deny'){
   state.party.pendingGuest=null;
  }else if(url==='/api/room/invite/revoke'){
   state.party.pendingGuest=null;
  }else if(url==='/api/room/heartbeat'){
   const cmd=JSON.parse(opts.body);
   if(!state.membershipId){status=403;data={error:'not_a_member'};}
   else if(cmd.membershipId!==state.membershipId){status=409;data={error:'stale_membership'};}
   else data={alive:true,revision:state.room.revision};
  }else if(url==='/api/room/move'){
   const body=JSON.parse(opts.body);
   if(body.membershipId!==state.membershipId||body.sequence!==state.room.avatars[0].sequence+1){
    status=409;data={error:'stale_membership'};
   }else{
    state.room.avatars[0].position=body.position;
    state.room.avatars[0].sequence=body.sequence;
    state.room.revision++;
   }
  }else if(url==='/api/room/portal'){
   const cmd=JSON.parse(opts.body);
   if(portalMode==='valid' && cmd.portalId==='mini-golf' && cmd.membershipId===state.membershipId) data={gameId:'mini-golf',launchPath:'/'};
   else if(portalMode==='evil') data={gameId:'mini-golf',launchPath:'https://evil.example/'};
   else {status=409;data={error:'portal_too_far'};}
  }else if(url==='/api/room/leave'){
   state.membershipId=null;state.room.avatars=[];state.room.revision++;
  }
  if(status===200&&url!=='/api/room/portal'&&url!=='/api/room/heartbeat')data=clone(state);
  return{ok:status===200,status,json:async()=>data};
 };
 const document={getElementById:id=>elements[id],querySelectorAll:query=>query==='[data-dir]'?directions:[],createElement:tag=>new Element(tag)};
 const window={addEventListener:(type,cb)=>windowListeners[type]=cb};
 class SocialRoomRenderer{
  constructor(){if(!webgl)throw new Error('gpu unavailable');}
  render(...args){renders.push(args);}
 }
 const location={hash,pathname:'/social/',search:'',href:''};
 const context=vm.createContext({document,window,SocialRoomRenderer,
  location,history:{replaceState:(...args)=>history.push(args)},
  fetch,setInterval:(callback,ms)=>intervals.push({callback,ms}),Math});
 new vm.Script(source,{filename:'social/client.js'}).runInContext(context);
 return{elements,directions,windowListeners,intervals,calls,renders,history,location,
  setOffline(value){networkDown=value;},
  expireMembership(){state.membershipId=null;state.room.avatars=[];state.room.revision++;},
  get state(){return state;}};
}
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('without an invitation no network requests are made or interactive controls enabled',async()=>{
 const ui=make({hash:''});await tick();
 assert.equal(ui.calls.length,0);
 assert.equal(ui.elements.join.disabled,true);
 assert.equal(ui.elements.leave.disabled,true);
 assert.match(ui.elements.status.textContent,/Davet bağlantısı eksik/);
});
test('valid invitation remains in memory, is removed from URL and is only used as a bearer header',async()=>{
 const ui=make();await tick();
 assert.equal(ui.history.length,1);
 assert.equal(ui.history[0][2],'/social/');
 assert.equal(ui.elements.golfLink.href,`/#invite=${TOKEN}`);
 assert.equal(ui.elements.join.disabled,false);
 ui.elements.join.click();await tick();
 assert.equal(ui.elements.leave.disabled,false);
 assert.equal(ui.elements.count.textContent,'1 / 16');
 assert.equal(ui.renders.length>=1,true);
 const join=ui.calls.find(c=>c.url==='/api/room/join');
 assert.deepEqual(JSON.parse(join.opts.body),{});
 assert.equal(join.opts.headers.Authorization,`Bearer ${TOKEN}`);
 assert.ok(!join.url.includes(TOKEN));
});
test('movement is sent with server-issued membership ID and increasing sequence, without impersonation fields',async()=>{
 const ui=make();await tick();
 ui.elements.join.click();await tick();
 ui.directions.find(d=>d.dataset.dir==='right').click();await tick();
 const move=ui.calls.find(c=>c.url==='/api/room/move');
 assert.ok(move);
 const body=JSON.parse(move.opts.body);
 assert.deepEqual(Object.keys(body).sort(),['membershipId','position','sequence']);
 assert.equal(body.membershipId,'b'.repeat(32));
 assert.equal(body.position.x,-7.7);
 assert.equal(body.sequence,1);
 assert.equal(ui.state.room.avatars[0].position.x,-7.7);
 assert.equal(ui.elements.revision.textContent,'2');
 ui.elements.leave.click();await tick();
 assert.equal(ui.elements.leave.disabled,true);
 assert.equal(ui.elements.join.disabled,false);
 const postLeave=ui.calls.length;
 ui.directions.find(d=>d.dataset.dir==='right').click();await tick();
 assert.equal(ui.calls.length,postLeave);
});
test('keyboard movement and WebGL fallback obey local control safety',async()=>{
 const ui=make();await tick();ui.elements.join.click();await tick();
 ui.windowListeners.keydown({key:'w',preventDefault(){}});
 ui.intervals.find(t=>t.ms===180).callback();await tick();
 assert.equal(ui.state.room.avatars[0].position.z,-8.3);
 ui.windowListeners.blur();
 const calls=ui.calls.length;
 ui.intervals.find(t=>t.ms===180).callback();await tick();
 assert.equal(ui.calls.length,calls);
 const withoutGpu=make({webgl:false});await tick();withoutGpu.elements.join.click();await tick();
 assert.match(withoutGpu.elements.renderStatus.textContent,/3D görünüm kullanılamıyor/);
 assert.equal(withoutGpu.directions.every(button=>button.disabled),true);
 withoutGpu.windowListeners.keydown({key:'w',preventDefault(){}});
 withoutGpu.intervals.find(t=>t.ms===180).callback();await tick();
 assert.equal(withoutGpu.calls.filter(c=>c.url==='/api/room/move').length,0);
});

test('the expanded world UI tracks the current district and places the map marker from server bounds',async()=>{
 const ui=make();await tick();ui.elements.join.click();await tick();
 ui.state.room.world={bounds:{minX:-16,maxX:48,minZ:-16,maxZ:48},districts:[
  {id:'plaza',title:'Merkez Meydan',subtitle:'Buluşma'},
  {id:'park',title:'Yeşil Park',subtitle:'Yürüyüş'},
  {id:'arcade',title:'Oyun Salonu',subtitle:'Mini oyunlar'},
  {id:'festival',title:'Etkinlik Meydanı',subtitle:'Festival'}]};
 ui.state.room.avatars[0].position={x:32,z:0};
 ui.state.room.avatars[0].districtId='park';
 ui.intervals.find(t=>t.ms===550).callback();await tick();
 assert.equal(ui.elements.district.textContent,'Yeşil Park');
 assert.match(ui.elements.worldGuide.textContent,/Yürüyüş/);
 assert.equal(ui.elements.worldDot.style.left,'75%');
 assert.equal(ui.elements.worldDot.style.top,'25%');
});

test('the UI refuses locally out-of-bound steps even when invited and joined',async()=>{
 const ui=make();await tick();ui.elements.join.click();await tick();
 ui.state.room.world={bounds:{minX:-16,maxX:48,minZ:-16,maxZ:48},districts:[]};
 ui.state.room.avatars[0].position={x:47.9,z:0};
 ui.intervals.find(t=>t.ms===550).callback();await tick();
 const count=ui.calls.filter(c=>c.url==='/api/room/move').length;
 ui.directions.find(d=>d.dataset.dir==='right').click();await tick();
 assert.equal(ui.calls.filter(c=>c.url==='/api/room/move').length,count);
});

test('portal cards require nearby avatar and membership; only lab Mini Golf launches via allowlisted local path',async()=>{
 const ui=make();await tick();ui.elements.join.click();await tick();
 ui.state.room.world={bounds:{minX:-16,maxX:48,minZ:-16,maxZ:48},districts:[],portals:[
  {id:'mini-golf',title:'Mini Golf 3D',stage:'lab',position:{x:-12,z:23},activationRadius:2},
  {id:'eight-ball-pool',title:'8-Ball Pool 3D',stage:'planned',position:{x:-6,z:23},activationRadius:2}
 ]};
 ui.intervals.find(t=>t.ms===550).callback();await tick();
 let gates=ui.elements.portalList.children;
 assert.equal(gates.length,2);
 assert.equal(gates[0].children[1].disabled,true);
 assert.equal(gates[1].children[1].disabled,true);
 assert.equal(ui.location.href,'');
 // The server already accepted this location; frontend only mirrors the capability.
 ui.state.room.avatars[0].position={x:-12,z:23};
 ui.intervals.find(t=>t.ms===550).callback();await tick();
 gates=ui.elements.portalList.children;
 assert.equal(gates[0].children[1].disabled,false);
 assert.equal(gates[1].children[1].disabled,true);
 gates[0].children[1].click();await tick();
 const request=ui.calls.find(c=>c.url==='/api/room/portal');
 assert.deepEqual(JSON.parse(request.opts.body),{membershipId:'b'.repeat(32),portalId:'mini-golf'});
 assert.equal(request.opts.headers.Authorization,`Bearer ${TOKEN}`);
 assert.equal(ui.location.href,`/#invite=${TOKEN}`);
});

test('malicious portal response is not allowed to navigate outside the local demo',async()=>{
 const ui=make({portalMode:'evil'});await tick();ui.elements.join.click();await tick();
 ui.state.room.world={bounds:{minX:-16,maxX:48,minZ:-16,maxZ:48},districts:[],portals:[
  {id:'mini-golf',title:'Mini Golf 3D',stage:'lab',position:{x:-12,z:23},activationRadius:2}
 ]};
 ui.state.room.avatars[0].position={x:-12,z:23};
 ui.intervals.find(t=>t.ms===550).callback();await tick();
 ui.elements.portalList.children[0].children[1].click();await tick();
 assert.equal(ui.location.href,'');
 assert.match(ui.elements.status.textContent,/invalid_portal_response/);
});


test('UI renews membership using a heartbeat without leaking identity or resetting movement',async()=>{
 const ui=make();await tick();ui.elements.join.click();await tick();
 const timer=ui.intervals.find(t=>t.ms===3000);
 assert.ok(timer,'a dedicated membership heartbeat is required');
 timer.callback();await tick();
 const ping=ui.calls.find(c=>c.url==='/api/room/heartbeat');
 assert.equal(ping.opts.headers.Authorization,`Bearer ${TOKEN}`);
 assert.deepEqual(JSON.parse(ping.opts.body),{membershipId:'b'.repeat(32)});
 assert.equal(ui.elements.network.textContent,'Bağlı');
 assert.equal(ui.elements.revision.textContent,'1');
 assert.equal(ui.elements.leave.disabled,false);
});

test('network disconnect locks movement and portals; recovery restores only server-authorized control',async()=>{
 const ui=make();await tick();ui.elements.join.click();await tick();
 const poll=ui.intervals.find(t=>t.ms===550).callback;
 ui.setOffline(true);poll();await tick();
 assert.equal(ui.elements.network.textContent,'Bağlantı yok');
 assert.equal(ui.elements.leave.disabled,true);
 assert.equal(ui.directions[0].disabled,true);
 const before=ui.calls.length;
 ui.directions[3].click();await tick();
 assert.equal(ui.calls.length,before,'offline controls cannot issue commands');
 ui.setOffline(false);poll();await tick();
 assert.equal(ui.elements.network.textContent,'Bağlı');
 assert.equal(ui.elements.leave.disabled,false);
 assert.equal(ui.directions[0].disabled,false);
});

test('server-expired membership requires explicit new join, not automatic reauthorization',async()=>{
 const ui=make();await tick();ui.elements.join.click();await tick();
 const oldId=ui.state.membershipId;
 const poll=ui.intervals.find(t=>t.ms===550).callback;
 ui.expireMembership();poll();await tick();
 assert.equal(ui.elements.join.disabled,false);
 assert.equal(ui.elements.leave.disabled,true);
 assert.equal(ui.calls.filter(c=>c.url==='/api/room/join').length,1);
 ui.elements.join.click();await tick();
 assert.notEqual(ui.state.membershipId,oldId);
 assert.equal(ui.calls.filter(c=>c.url==='/api/room/join').length,2);
 const heart=ui.intervals.find(t=>t.ms===3000).callback;
 heart();await tick();
 assert.equal(ui.calls.filter(c=>c.url==='/api/room/heartbeat').at(-1).opts.body,JSON.stringify({membershipId:ui.state.membershipId}));
});


test('private-room owner can switch privacy and approve a pending guest without sending actor IDs',async()=>{
 const ui=make();await tick();
 assert.equal(ui.elements.privacy.disabled,true,'owner needs active membership');
 ui.elements.join.click();await tick();
 assert.equal(ui.elements.privacy.disabled,false);
 ui.elements.privacy.click();await tick();
 const priv=ui.calls.find(c=>c.url==='/api/room/privacy');
 assert.deepEqual(JSON.parse(priv.opts.body),{membershipId:'b'.repeat(32),enabled:true});
 assert.match(ui.elements.privacyStatus.textContent,/Özel oda/);
 assert.equal(ui.elements.requestInvite.disabled,true,'host must not request access');
 ui.state.party.pendingGuest='bob';
 ui.intervals.find(t=>t.ms===550).callback();await tick();
 assert.equal(ui.elements.approveInvite.disabled,false);
 ui.elements.approveInvite.click();await tick();
 const approval=ui.calls.find(c=>c.url==='/api/room/invite/approve');
 assert.deepEqual(JSON.parse(approval.opts.body),{membershipId:'b'.repeat(32),guest:'bob'});
 assert.equal(ui.elements.approveInvite.disabled,true);
});

test('private-room guest sees request flow, cannot toggle privacy, and must explicitly join after approval',async()=>{
 const ui=make({actorId:'bob',privateMode:true});await tick();
 assert.equal(ui.elements.privacy.disabled,true);
 ui.elements.join.click();await tick();
 assert.match(ui.elements.status.textContent,/invite_required/);
 assert.equal(ui.elements.leave.disabled,true);
 ui.elements.requestInvite.click();await tick();
 assert.equal(ui.calls.filter(c=>c.url==='/api/room/invite/request').length,1);
 assert.equal(ui.elements.requestInvite.disabled,true);
 assert.match(ui.elements.inviteStatus.textContent,/bekleniyor/);
 ui.state.party.requestState='approved';
 ui.intervals.find(t=>t.ms===550).callback();await tick();
 assert.match(ui.elements.inviteStatus.textContent,/Onay verildi/);
 assert.equal(ui.elements.join.disabled,false);
 ui.elements.join.click();await tick();
 assert.equal(ui.elements.leave.disabled,false);
 assert.equal(ui.elements.privacy.disabled,true);
});
