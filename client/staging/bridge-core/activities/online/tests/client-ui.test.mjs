import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';
const here=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const source=readFileSync(resolve(here,'client.js'),'utf8').replace("import { WebGLCourse } from '/renderer.mjs';",'');
class Element {
 constructor(id){this.id=id;this.value=id==='angle'?'0':id==='power'?'4':'';this.disabled=true;this.textContent='';this.children=[];this.events={};}
 addEventListener(name,cb){this.events[name]=cb;}
 click(){this.events.click?.();}
 change(value){this.value=String(value);this.events.input?.();}
 append(...items){this.children.push(...items);}
 replaceChildren(...items){this.children=items;}
}
const TOKEN='a'.repeat(64);
const newState=()=>({sessionId:'golf_123',version:0,currentPlayerId:'alice',finished:false,players:[
 {id:'alice',ball:{x:1,y:5},strokes:0,holed:false,finished:false},
 {id:'bob',ball:{x:1,y:5},strokes:0,holed:false,finished:false},
]});
function makeUi({hash=`#invite=${TOKEN}`,actor='alice',webgl=true}={}){
 const elements=Object.fromEntries(['view','renderStatus','you','turn','version','angle','angleValue','power','powerValue','shoot','reset','scores','status'].map(id=>[id,new Element(id)]));
 const calls=[],renders=[];let state=newState(),interval;
 const fetch=async(url,opts)=>{
  calls.push({url,opts});
  if(url==='/api/shot'){
   const body=JSON.parse(opts.body);
   if(body.version!==state.version)return{ok:false,status:409,json:async()=>({error:'stale_version'})};
   state=structuredClone(state);
   state.players.find(p=>p.id===actor).strokes++;
   state.currentPlayerId=actor==='alice'?'bob':'alice';state.version++;
  }
  return{ok:true,status:200,json:async()=>({you:actor,snapshot:structuredClone(state)})};
 };
 const doc={getElementById:id=>elements[id],createElement:tag=>new Element(tag)};
 class WebGLCourse{constructor(){if(!webgl)throw new Error('unavailable');}render(...args){renders.push(args);}}
 const context=vm.createContext({document:doc,location:{hash},fetch,setInterval:cb=>{interval=cb;},WebGLCourse,Math});
 new vm.Script(source,{filename:'client.js'}).runInContext(context);
 return{elements,calls,renders,get state(){return state;},get interval(){return interval;}};
}
const tick=async()=>{await new Promise(resolve=>setImmediate(resolve));};
test('missing invitation stays default deny and does not contact server',async()=>{
 const ui=makeUi({hash:''});await tick();
 assert.equal(ui.calls.length,0);
 assert.equal(ui.elements.shoot.disabled,true);
 assert.match(ui.elements.status.textContent,/Davet bağlantısı eksik/);
});
test('3D online UI authenticates via header, renders, and sends no user-supplied identity or score',async()=>{
 const ui=makeUi();await tick();
 assert.equal(ui.elements.you.textContent,'Oyuncu 1');
 assert.equal(ui.elements.shoot.disabled,false);
 assert.ok(ui.renders.length>=1);
 ui.elements.angle.change(45);
 ui.elements.power.change(3.2);
 ui.elements.shoot.click();await tick();
 assert.equal(ui.elements.version.textContent,'1');
 assert.equal(ui.elements.shoot.disabled,true);
 const call=ui.calls.find(r=>r.url==='/api/shot');
 assert.ok(call);
 assert.equal(call.opts.headers.Authorization,`Bearer ${TOKEN}`);
 const body=JSON.parse(call.opts.body);
 assert.deepEqual(Object.keys(body).sort(),['sessionId','vector','version']);
 assert.equal(body.version,0);
 assert.ok(body.vector.x>2&&body.vector.y>2);
 assert.equal(ui.elements.scores.children[0].children[1].textContent,'1 vuruş');
});
test('viewer is denied a shot until a newer server state grants their turn',async()=>{
 const ui=makeUi({actor:'bob'});await tick();
 assert.equal(ui.elements.shoot.disabled,true);
 ui.elements.shoot.click();await tick();
 assert.equal(ui.calls.filter(r=>r.url==='/api/shot').length,0);
 assert.equal(typeof ui.interval,'function');
});
test('missing WebGL disables blind shots and preserves an explicit fallback',async()=>{
 const ui=makeUi({webgl:false});await tick();
 assert.equal(ui.elements.shoot.disabled,true);
 assert.match(ui.elements.renderStatus.textContent,/WebGL kullanılamıyor/);
 assert.equal(ui.elements.turn.textContent,'Oyuncu 1');
});
