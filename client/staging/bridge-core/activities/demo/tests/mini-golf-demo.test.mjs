import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import vm from 'node:vm';
const here=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const builder=resolve(here,'build-demo.mjs');
const generated=resolve(here,'mini-golf-playable.html');
class FakeElement {
  constructor(id,value=''){this.id=id;this.value=value;this.children=[];this.listeners={};this.dataset={};this.textContent='';this.className='';this.disabled=false;this.type=id==='angle'||id==='power'?'range':'';}
  addEventListener(name,fn){this.listeners[name]=fn;}
  click(){this.listeners.click?.();}
  change(value){this.value=String(value);this.listeners.input?.();}
  append(...children){this.children.push(...children);}
  replaceChildren(...children){this.children=children;}
}
function setup(options={}){
  const names=['view','status','angle','power','turn','angleValue','powerValue','scores','shoot','restart'];
  const elements=Object.fromEntries(names.map(n=>[n,new FakeElement(n,n==='angle'?'0':n==='power'?'4':'')]));
  const drawCounts=[], uploadedVertices=[];
  const gl={
    VERTEX_SHADER:1,FRAGMENT_SHADER:2,COMPILE_STATUS:3,LINK_STATUS:4,
    DEPTH_TEST:5,LEQUAL:6,COLOR_BUFFER_BIT:0x4000,DEPTH_BUFFER_BIT:0x0100,
    ARRAY_BUFFER:0x8892,DYNAMIC_DRAW:0x88E8,FLOAT:0x1406,TRIANGLES:4,
    drawingBufferWidth:960,drawingBufferHeight:600,
    createShader:()=>({}),shaderSource:()=>{},compileShader:()=>{},getShaderParameter:()=>true,getShaderInfoLog:()=>'',
    createProgram:()=>({}),attachShader:()=>{},linkProgram:()=>{},getProgramParameter:()=>true,
    getAttribLocation:()=>0,getUniformLocation:()=>({}),createBuffer:()=>({}),enable:()=>{},depthFunc:()=>{},
    viewport:()=>{},clearColor:()=>{},clear:()=>{},useProgram:()=>{},uniformMatrix4fv:(_,__,mat)=>{
      assert.equal(Object.prototype.toString.call(mat),'[object Float32Array]');assert.equal(mat.length,16);assert.ok([...mat].every(Number.isFinite));
    },
    bindBuffer:()=>{},bufferData:(_,vertices)=>{uploadedVertices.push(vertices);assert.ok([...vertices].every(Number.isFinite));},
    enableVertexAttribArray:()=>{},vertexAttribPointer:()=>{},drawArrays:(_,__,count)=>drawCounts.push(count),
  };
  elements.view.width=960;elements.view.height=600;
  elements.view.getContext=()=>options.webgl===false?null:gl;
  const documentListeners={};
  const document={getElementById:id=>elements[id]??null,
    createElement:name=>new FakeElement(name),addEventListener:(kind,fn)=>{documentListeners[kind]=fn;}};
  const context=vm.createContext({document,HTMLInputElement:FakeElement,URLSearchParams,location:{search:options.selftest?'?selftest=1':''}});
  const html=readFileSync(generated,'utf8');
  const script=html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script,'self-contained inline game script');
  new vm.Script(script,{filename:'mini-golf-playable.html'}).runInContext(context,{timeout:10000});
  return {elements,documentListeners,drawCounts,uploadedVertices,html};
}

test('offline demo regenerates reproducibly from the actual TypeScript MiniGolfRound',()=>{
  const before=readFileSync(generated);
  const r=spawnSync('node',[builder],{encoding:'utf8'});
  assert.equal(r.status,0,r.stderr||r.stdout);
  assert.deepEqual(readFileSync(generated),before);
  assert.ok(before.toString().includes('class MiniGolfRound'));
  assert.equal(before.toString().includes('/*__BRIDGE_GOLF_CORE__*/'),false);
  assert.equal(before.toString().includes('<script src='),false);
});
test('WebGL 3D scene builds real finite meshes and renderer processes the first shot',()=>{
  const app=setup({selftest:true});
  const {view,turn,scores}=app.elements;
  assert.equal(view.dataset.ready,'1');
  assert.equal(view.dataset.renderer,'webgl');
  assert.equal(view.dataset.selftest,'pass');
  assert.equal(view.dataset.gameVersion,'1');
  assert.equal(view.dataset.currentPlayer,'bob');
  assert.equal(turn.textContent,'Oyuncu 2');
  assert.equal(scores.children.length,2);
  assert.ok(app.drawCounts.some(n=>n>100),'nontrivial 3D mesh should render');
  assert.ok(app.uploadedVertices.some(v=>v.length>600),'actual terrain and ball triangles were submitted');
});
test('aim angle and power affect UI, keyboard controls; restart resets the round',()=>{
  const app=setup(); const {elements:el,documentListeners}=app;
  el.angle.change(45);el.power.change(3.2);
  assert.equal(el.angleValue.textContent,'45°');assert.equal(el.powerValue.textContent,'3.2');
  el.shoot.click();assert.equal(el.view.dataset.gameVersion,'1');
  let prevented=false;
  documentListeners.keydown({target:el.shoot,key:'ArrowRight',code:'ArrowRight',preventDefault(){prevented=true;}});
  assert.ok(prevented);assert.equal(el.angle.value,'50');
  el.restart.click();assert.equal(el.view.dataset.gameVersion,'0');
  assert.equal(el.view.dataset.currentPlayer,'alice');
  assert.equal(el.scores.children[0].children[1].textContent,'0 vuruş');
});
test('repeated turns respect twelve-stroke cap and stop when both finish',()=>{
  const app=setup();const el=app.elements;
  el.angle.change(180);el.power.change(8);
  for(let i=0;i<24;i++)el.shoot.click();
  assert.equal(el.view.dataset.gameVersion,'24');
  assert.equal(el.view.dataset.currentPlayer,'finished');
  assert.equal(el.shoot.disabled,true);
  assert.equal(el.scores.children[0].children[1].textContent,'12 vuruş');
  assert.equal(el.scores.children[1].children[1].textContent,'12 vuruş');
  el.shoot.click();assert.equal(el.view.dataset.gameVersion,'24');
});
test('missing WebGL displays fallback and does not enable control actions',()=>{
  const app=setup({webgl:false}); const el=app.elements;
  assert.equal(el.view.dataset.renderer,'unavailable');
  assert.equal(el.shoot.disabled,true);
  assert.equal(el.view.dataset.gameVersion,'0');
  assert.equal(el.view.dataset.ready,'1');
  assert.equal(el.status.textContent.includes('Oyuncu 1'),true);
});
