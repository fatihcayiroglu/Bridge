import { visibleWorldDistricts, WORLD_PORTALS } from '../generated/world-map.mjs';

/**
 * Lightweight, dependency-free 3D WebGL scene for Bridge's isolated social-room lab.
 * This visualizes authoritative server positions; it never decides movement rules.
 * Deliberately separate from production renderer and the Mini Golf game renderer.
 */
const FACE = [
  [[-1,-1,1],[1,-1,1],[1,1,1],[-1,1,1],1.0],
  [[1,-1,-1],[-1,-1,-1],[-1,1,-1],[1,1,-1],0.60],
  [[1,-1,1],[1,-1,-1],[1,1,-1],[1,1,1],0.82],
  [[-1,-1,-1],[-1,-1,1],[-1,1,1],[-1,1,-1],0.70],
  [[-1,1,1],[1,1,1],[1,1,-1],[-1,1,-1],1.12],
  [[-1,-1,-1],[1,-1,-1],[1,-1,1],[-1,-1,1],0.45],
];
const cubeVertices = new Float32Array(FACE.flatMap(([a,b,c,d,shade]) =>
  [a,b,c,a,c,d].flatMap(point=>[point[0]*.5,point[1]*.5,point[2]*.5,shade])));
const dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const normal=a=>{const length=Math.hypot(...a);return a.map(v=>v/length);};
export function multiply(a,b){
  const out=new Float32Array(16);
  for(let col=0;col<4;col++)for(let row=0;row<4;row++){
    let sum=0;
    for(let k=0;k<4;k++)sum+=a[k*4+row]*b[col*4+k];
    out[col*4+row]=sum;
  }
  return out;
}
function perspective(fov,aspect,near,far){
  const f=1/Math.tan(fov/2),nf=1/(near-far);
  return new Float32Array([f/aspect,0,0,0,0,f,0,0,0,0,(far+near)*nf,-1,0,0,2*far*near*nf,0]);
}
function viewMatrix(eye,target){
  const z=normal(eye.map((v,i)=>v-target[i]));
  const x=normal(cross([0,1,0],z));
  const y=cross(z,x);
  return new Float32Array([
    x[0],y[0],z[0],0,x[1],y[1],z[1],0,x[2],y[2],z[2],0,
    -dot(x,eye),-dot(y,eye),-dot(z,eye),1
  ]);
}
function modelMatrix(x,y,z,sx,sy,sz){
  return new Float32Array([sx,0,0,0,0,sy,0,0,0,0,sz,0,x,y,z,1]);
}
function shader(gl,type,source){
  const s=gl.createShader(type);if(!s)throw new Error('shader_alloc_failed');
  gl.shaderSource(s,source);gl.compileShader(s);
  if(!gl.getShaderParameter(s,gl.COMPILE_STATUS)){
    const detail=gl.getShaderInfoLog(s)||'unknown';gl.deleteShader(s);throw new Error('shader_compile_failed: '+detail);
  }
  return s;
}
/** Visual-only avatar pose; input is server-accepted positions, not predicted motion. */
export function nextAvatarPose(previous, x, z){
  const dx=previous?x-previous.x:0, dz=previous?z-previous.z:0;
  const distance=Math.hypot(dx,dz);
  const heading=distance>0.001?Math.atan2(dx,dz):(previous?.heading??0);
  const phase=(previous?.phase??0)+Math.min(distance,2)*9;
  return {x,z,heading,phase,stride:distance>0.01&&distance<=1.01?Math.sin(phase)*.23:0};
}
export class SocialRoomRenderer {
  constructor(canvas){
    const gl=canvas?.getContext?.('webgl',{antialias:true,alpha:false});
    if(!gl)throw new Error('WebGL not available');
    const vertex=shader(gl,gl.VERTEX_SHADER,`attribute vec3 aPos;
attribute float aShade;
uniform mat4 uMvp;
varying float vShade;
void main(){gl_Position=uMvp*vec4(aPos,1.0);vShade=aShade;}`);
    const fragment=shader(gl,gl.FRAGMENT_SHADER,`precision mediump float;
uniform vec3 uColor;
varying float vShade;
void main(){gl_FragColor=vec4(uColor*vShade,1.0);}`);
    const program=gl.createProgram();if(!program)throw new Error('program_alloc_failed');
    gl.attachShader(program,vertex);gl.attachShader(program,fragment);gl.linkProgram(program);
    if(!gl.getProgramParameter(program,gl.LINK_STATUS))throw new Error('program_link_failed: '+(gl.getProgramInfoLog(program)||''));
    gl.deleteShader(vertex);gl.deleteShader(fragment);
    const buffer=gl.createBuffer();if(!buffer)throw new Error('buffer_alloc_failed');
    gl.bindBuffer(gl.ARRAY_BUFFER,buffer);gl.bufferData(gl.ARRAY_BUFFER,cubeVertices,gl.STATIC_DRAW);
    gl.useProgram(program);
    const pos=gl.getAttribLocation(program,'aPos'),shade=gl.getAttribLocation(program,'aShade');
    if(pos<0||shade<0)throw new Error('missing_shader_attribute');
    gl.enableVertexAttribArray(pos);gl.vertexAttribPointer(pos,3,gl.FLOAT,false,16,0);
    gl.enableVertexAttribArray(shade);gl.vertexAttribPointer(shade,1,gl.FLOAT,false,16,12);
    gl.enable(gl.DEPTH_TEST);
    this.gl=gl;this.canvas=canvas;this.poses=new Map();
    this.matrixLoc=gl.getUniformLocation(program,'uMvp');this.colorLoc=gl.getUniformLocation(program,'uColor');
    this.projection=perspective(Math.PI/3,canvas.width/canvas.height,.1,150);
    this.camera=multiply(this.projection,viewMatrix([26,29,34],[0,0,0]));
  }
  draw(x,y,z,sx,sy,sz,color){
    const gl=this.gl;
    gl.uniformMatrix4fv(this.matrixLoc,false,multiply(this.camera,modelMatrix(x,y,z,sx,sy,sz)));
    gl.uniform3fv(this.colorLoc,color);
    gl.drawArrays(gl.TRIANGLES,0,36);
  }
  render(snapshot,you){
    if(!snapshot||!Array.isArray(snapshot.avatars))throw new Error('invalid_room_snapshot');
    const gl=this.gl;
    gl.viewport(0,0,this.canvas.width,this.canvas.height);
    gl.clearColor(.055,.105,.17,1);gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
    const me=snapshot.avatars.find(a=>a.userId===you);
    const px=Number.isFinite(me?.position?.x)?me.position.x:0;
    const pz=Number.isFinite(me?.position?.z)?me.position.z:0;
    const expanded=Boolean(snapshot.world?.districts?.length);
    // Tracking the local avatar lets the playable world extend beyond one room.
    this.camera=multiply(this.projection,viewMatrix([px+23,27,pz+30],[px,0,pz]));
    if(expanded){
      const districts=visibleWorldDistricts({x:px,z:pz},29);
      for(const district of districts)this.renderDistrict(district,px,pz);
    }else{
      this.draw(0,-.3,0,32,.55,32,[.09,.22,.27]);
      for(let i=-16;i<=16;i+=4){
        this.draw(i,.002,0,.035,.01,32,[.16,.34,.39]);
        this.draw(0,.002,i,32,.01,.035,[.16,.34,.39]);
      }
      this.draw(0,.24,-14,7,.5,2,[.19,.42,.51]);
      this.draw(-12,.5,11,3,1.1,2,[.22,.42,.48]);
      this.draw(12,.5,11,3,1.1,2,[.22,.42,.48]);
      for(const x of [-14,14])for(const z of [-14,14]){
        this.draw(x,.75,z,.8,1.5,.8,[.23,.58,.58]);
        this.draw(x,1.55,z,1.2,.2,1.2,[.41,.84,.73]);
      }
    }
    const live=new Set();
    for(const a of snapshot.avatars){
      const x=a.position?.x,z=a.position?.z;
      if(!Number.isFinite(x)||!Number.isFinite(z))continue;
      if(expanded&&Math.hypot(x-px,z-pz)>29)continue;
      live.add(a.userId);
      const pose=nextAvatarPose(this.poses.get(a.userId),x,z);
      this.poses.set(a.userId,pose);
      const own=a.userId===you;
      const body=own?[.19,.88,.73]:[.93,.51,.34];
      const bounce=Math.abs(pose.stride)*.2;
      this.draw(x,.12,z,1.0,.15,1.0,own?[.27,.75,.69]:[.62,.4,.29]);
      this.draw(x,1.12+bounce,z,.85,1.45,.60,body);
      this.draw(x,2.14+bounce,z,.75,.65,.75,own?[.56,1,.88]:[1,.79,.63]);
      this.draw(x-.56,1.04+bounce,z+.1*pose.stride,.19,1.15,.22,body);
      this.draw(x+.56,1.04+bounce,z-.1*pose.stride,.19,1.15,.22,body);
      this.draw(x-.22,.25,z+pose.stride,.25,.48,.32,[.19,.27,.34]);
      this.draw(x+.22,.25,z-pose.stride,.25,.48,.32,[.19,.27,.34]);
      // Facing marker makes remote movement direction legible without skeletal assets.
      this.draw(x+Math.sin(pose.heading)*.38,1.55+bounce,z+Math.cos(pose.heading)*.38,.16,.16,.16,[.10,.18,.23]);
    }
    for(const id of this.poses.keys())if(!live.has(id))this.poses.delete(id);
  }
  renderDistrict(district,px,pz){
    const b=district.bounds, cx=(b.minX+b.maxX)/2,cz=(b.minZ+b.maxZ)/2;
    const palette={plaza:[.10,.26,.33],park:[.14,.36,.24],arcade:[.24,.17,.37],festival:[.32,.25,.21]};
    this.draw(cx,-.28,cz,32,.5,32,palette[district.id]);
    // Connecting footpaths make the four world tiles feel continuous.
    this.draw(cx,.01,cz,32,.04,2,[.36,.45,.48]);
    this.draw(cx,.02,cz,2,.04,32,[.36,.45,.48]);
    const near=(x,z,range=27)=>Math.hypot(x-px,z-pz)<=range;
    const obj=(x,y,z,w,h,d,color,range=27)=>{
      if(near(x,z,range))this.draw(x,y,z,w,h,d,color);
    };
    if(district.id==='plaza'){
      // Stage, fountain and lit arrival columns.
      obj(0,.38,-11,8,.65,3,[.21,.50,.57]);
      obj(0,.48,8,6,.65,6,[.19,.48,.62]);
      obj(0,1.3,8,1.2,1.25,1.2,[.40,.78,.96]);
      for(const x of [-12,12])for(const z of [-12,12]){
        obj(x,.85,z,.85,1.8,.85,[.25,.58,.60]);
        obj(x,1.85,z,1.3,.25,1.3,[.85,.78,.41]);
      }
    }else if(district.id==='park'){
      // Stylized trees, benches and a raised garden, away from the main path.
      for(const x of [20,28,36,44])for(const z of [-12,12]){
        obj(x,.75,z,.85,1.5,.85,[.43,.34,.24]);
        obj(x,2.2,z,3,2,3,[.23,.70,.44]);
        obj(x,3.4,z,2.1,1.3,2.1,[.43,.82,.52]);
      }
      for(const z of [-7,7]){
        obj(32,.65,z,4,.6,.8,[.47,.32,.21]);
        obj(32,.42,z,3.7,.7,.5,[.29,.48,.52]);
      }
    }else if(district.id==='arcade'){
      // Arcade booths; portal activation is separately authorized on the server.
      for(const x of [-11,-5,5,11]){
        obj(x,1.2,36,3,2.4,4,[.29,.33,.64]);
        obj(x,1.8,33.8,2.2,1,0.3,[.28,.91,.91]);
        obj(x,.4,33.5,2.1,.7,.7,[.85,.46,.64]);
      }
      for(const portal of WORLD_PORTALS){
        const x=portal.position.x,z=portal.position.z;
        const active=portal.stage==='lab';
        const edge=active?[.24,.95,.69]:[.55,.48,.75];
        const glow=active?[.22,.88,.71]:[.39,.30,.60];
        obj(x-1,1.3,z,.35,2.6,.35,edge);
        obj(x+1,1.3,z,.35,2.6,.35,edge);
        obj(x,2.65,z,2.4,.40,.5,edge);
        obj(x,1.2,z,1.4,2.0,.12,glow);
        obj(x,.14,z,2.5,.22,1.3,active?[.42,.66,.48]:[.34,.31,.48]);
      }
      obj(0,2.2,46,6,4.4,1.1,[.77,.39,.83]);
      obj(0,2.2,45.1,4.2,3.4,.4,[.20,.12,.33]);
    }else if(district.id==='festival'){
      // Festival stage, arches and rows of illuminated blocks.
      obj(32,.6,43,17,1.1,5,[.57,.36,.27]);
      obj(32,3,46,17,1,2,[.91,.57,.27]);
      for(const x of [21,27,37,43])for(const z of [22,30]){
        obj(x,.4,z,2,.65,2,[.80,.57,.40]);
        obj(x,1,z,.4,1.2,.4,[.99,.82,.50]);
      }
    }
    // Intentionally bounded draw distance: don't render faraway districts' props.
  }}
