import test from 'node:test';
import assert from 'node:assert/strict';
import {SocialRoomRenderer,multiply} from '../renderer.mjs';
const I=new Float32Array([1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1]);
function fakeGl(){
 const matrices=[],colors=[];
 let draws=0;
 const gl={
 VERTEX_SHADER:1,FRAGMENT_SHADER:2,COMPILE_STATUS:3,LINK_STATUS:4,ARRAY_BUFFER:5,
 STATIC_DRAW:6,FLOAT:7,DEPTH_TEST:8,TRIANGLES:9,COLOR_BUFFER_BIT:10,DEPTH_BUFFER_BIT:20,
 createShader:()=>({}),shaderSource(){},compileShader(){},getShaderParameter:()=>true,deleteShader(){},
 createProgram:()=>({}),attachShader(){},linkProgram(){},getProgramParameter:()=>true,
 deleteProgram(){},createBuffer:()=>({}),bindBuffer(){},bufferData(target,data){assert.equal(data.length,144);},
 useProgram(){},getAttribLocation:(_,name)=>name==='aPos'?0:1,enableVertexAttribArray(){},
 vertexAttribPointer(){},enable(){},getUniformLocation:(_,name)=>name,
 uniformMatrix4fv(_,transpose,data){assert.equal(transpose,false);assert.ok(data.every(Number.isFinite));matrices.push([...data]);},
 uniform3fv(_,color){assert.equal(color.length,3);assert.ok(color.every(Number.isFinite));colors.push([...color]);},
 drawArrays(type,begin,count){assert.equal(type,9);assert.equal(begin,0);assert.equal(count,36);draws++;},
 viewport(){},clearColor(){},clear(){}
 };
 return {gl,get draws(){return draws;},matrices,colors};
}
test('3D matrix combination maintains identity and finite outputs',()=>{
 const a=new Float32Array([2,0,0,0,0,3,0,0,0,0,4,0,5,6,7,1]);
 assert.deepEqual([...multiply(a,I)],[...a]);
 assert.deepEqual([...multiply(I,a)],[...a]);
});
test('rendering room avatars uses actual 3D WebGL draw calls with distinct avatar colors',()=>{
 const fake=fakeGl();
 const scene=new SocialRoomRenderer({width:960,height:600,getContext:()=>fake.gl});
 scene.render({roomId:'room_1',revision:3,avatars:[
  {userId:'alice',position:{x:-8,z:-8},sequence:1},
  {userId:'bob',position:{x:-4,z:-8},sequence:1}
 ]},'alice');
 assert.ok(fake.draws>40,`draws: ${fake.draws}`);
 assert.ok(fake.colors.some(c=>c[1]>.8));
 assert.ok(fake.colors.some(c=>c[0]>.9));
 const before=fake.draws;
 scene.render({roomId:'room_1',revision:4,avatars:[]},'alice');
 assert.ok(fake.draws>before);
});
test('no WebGL fails explicitly and invalid snapshots never trigger rendering',()=>{
 assert.throws(()=>new SocialRoomRenderer({getContext:()=>null}),/WebGL/);
 const fake=fakeGl();const scene=new SocialRoomRenderer({width:800,height:500,getContext:()=>fake.gl});
 assert.throws(()=>scene.render(null,'alice'),/invalid_room_snapshot/);
 assert.equal(fake.draws,0);
});

test('expanded district rendering follows local avatar and distance-culls other districts',()=>{
 const fake=fakeGl(),canvas={width:960,height:600,getContext:()=>fake.gl};
 const scene=new SocialRoomRenderer(canvas);
 const world={districts:[{id:'plaza'},{id:'park'},{id:'arcade'},{id:'festival'}]};
 const at=(x,z,zone)=>({roomId:'world',revision:1,world,avatars:[{userId:'alice',position:{x,z},sequence:1,districtId:zone}]});
 scene.render(at(-8,-8,'plaza'),'alice');
 const first=fake.draws;assert.ok(first>15);
 const firstMatrices=fake.matrices.slice(-7).map(m=>m.join(':'));
 scene.render(at(44,44,'festival'),'alice');
 assert.ok(fake.draws>first);
 const secondMatrices=fake.matrices.slice(-7).map(m=>m.join(':'));
 assert.notDeepEqual(firstMatrices,secondMatrices);
 assert.ok(fake.colors.some(c=>c[0]>.9)); // Festival lanterns
});

import {nextAvatarPose} from '../renderer.mjs';
test('avatar pose follows accepted movement direction and clears stride while stationary',()=>{
 const first=nextAvatarPose(null,0,0);
 const east=nextAvatarPose(first,.3,0);
 assert.ok(Math.abs(east.heading-Math.PI/2)<.0001);
 assert.ok(Math.abs(east.stride)>0);
 const idle=nextAvatarPose(east,.3,0);
 assert.equal(idle.stride,0);
 assert.equal(idle.heading,east.heading);
 const giant=nextAvatarPose(idle,9,0);
 assert.equal(giant.stride,0,'no walking animation for discontinuous position jumps');
});
test('3D arcade renders game gates and clears departed avatar pose state',()=>{
 const fake=fakeGl();const scene=new SocialRoomRenderer({width:960,height:600,getContext:()=>fake.gl});
 const snap=avatars=>({roomId:'portals',revision:5,world:{districts:[{id:'arcade'}]},avatars});
 scene.render(snap([{userId:'alice',position:{x:-12,z:23},sequence:1}]),'alice');
 assert.ok(fake.draws>55,'ten 3D portals add draw calls to arcade');
 assert.ok(scene.poses.has('alice'));
 scene.render(snap([]),'alice');
 assert.equal(scene.poses.size,0,'no stale pose state for departed peers');
});
