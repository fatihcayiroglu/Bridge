/**
 * Bridge arcade — one dependency-free WebGL renderer for all ten mini-games.
 * It draws the primitive list produced by each game's scene builder (rules
 * never live here). Lit boxes, spheres and cylinders; orbit camera; a 2D
 * top-down minimap. Resources are created once and released by dispose().
 */
export function multiply(a,b){
  const out=new Float32Array(16);
  for(let c=0;c<4;c++)for(let r=0;r<4;r++){let v=0;for(let k=0;k<4;k++)v+=a[k*4+r]*b[c*4+k];out[c*4+r]=v;}
  return out;
}
export function perspective(fov,aspect,near,far){
  const f=1/Math.tan(fov/2),nf=1/(near-far);
  return new Float32Array([f/aspect,0,0,0, 0,f,0,0, 0,0,(far+near)*nf,-1, 0,0,2*far*near*nf,0]);
}
export function lookAt(eye,target){
  const sub=(a,b)=>[a[0]-b[0],a[1]-b[1],a[2]-b[2]];
  const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
  const norm=a=>{const l=Math.hypot(...a)||1;return a.map(v=>v/l);};
  const z=norm(sub(eye,target)),x=norm(cross([0,1,0],z)),y=cross(z,x);
  const dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
  return new Float32Array([x[0],y[0],z[0],0, x[1],y[1],z[1],0, x[2],y[2],z[2],0, -dot(x,eye),-dot(y,eye),-dot(z,eye),1]);
}
/** Model matrix: translate · rotateY · rotateZ · scale (`r` about Y, the tilt `t` about Z). */
export function model(p,d,r=0,t=0){
  const c=Math.cos(r),s=Math.sin(r),ct=Math.cos(t),st=Math.sin(t);
  return new Float32Array([c*ct*d[0],st*d[0],-s*ct*d[0],0, -c*st*d[1],ct*d[1],s*st*d[1],0, s*d[2],0,c*d[2],0, p[0],p[1],p[2],1]);
}
/** Camera eye for an orbit around the scene focus. */
export function cameraEye(focus,zoom,yaw,pitch=0.75){
  return [focus.x+Math.cos(yaw)*Math.cos(pitch)*zoom, focus.y+Math.sin(pitch)*zoom, focus.z+Math.sin(yaw)*Math.cos(pitch)*zoom];
}

function unitCube(){
  const F=[[[0,0,1],[[-1,-1,1],[1,-1,1],[1,1,1],[-1,1,1]]],[[0,0,-1],[[1,-1,-1],[-1,-1,-1],[-1,1,-1],[1,1,-1]]],
    [[1,0,0],[[1,-1,1],[1,-1,-1],[1,1,-1],[1,1,1]]],[[-1,0,0],[[-1,-1,-1],[-1,-1,1],[-1,1,1],[-1,1,-1]]],
    [[0,1,0],[[-1,1,1],[1,1,1],[1,1,-1],[-1,1,-1]]],[[0,-1,0],[[-1,-1,-1],[1,-1,-1],[1,-1,1],[-1,-1,1]]]];
  const v=[];
  for(const [n,q] of F)for(const i of [0,1,2,0,2,3])v.push(q[i][0]*.5,q[i][1]*.5,q[i][2]*.5,...n);
  return new Float32Array(v);
}
function unitSphere(seg=14){
  const v=[];
  const pt=(i,j)=>{const th=i/seg*Math.PI,ph=j/seg*2*Math.PI;return [Math.sin(th)*Math.cos(ph),Math.cos(th),Math.sin(th)*Math.sin(ph)];};
  for(let i=0;i<seg;i++)for(let j=0;j<seg;j++){
    const a=pt(i,j),b=pt(i+1,j),c=pt(i+1,j+1),d=pt(i,j+1);
    for(const p of [a,b,c,a,c,d])v.push(p[0]*.5,p[1]*.5,p[2]*.5,p[0],p[1],p[2]);
  }
  return new Float32Array(v);
}
function unitCylinder(seg=18){
  const v=[];
  for(let j=0;j<seg;j++){
    const a0=j/seg*2*Math.PI,a1=(j+1)/seg*2*Math.PI;
    const x0=Math.cos(a0)*.5,z0=Math.sin(a0)*.5,x1=Math.cos(a1)*.5,z1=Math.sin(a1)*.5;
    const n0=[Math.cos(a0),0,Math.sin(a0)],n1=[Math.cos(a1),0,Math.sin(a1)];
    v.push(x0,-.5,z0,...n0, x1,-.5,z1,...n1, x1,.5,z1,...n1, x0,-.5,z0,...n0, x1,.5,z1,...n1, x0,.5,z0,...n0);
    v.push(0,.5,0,0,1,0, x1,.5,z1,0,1,0, x0,.5,z0,0,1,0);
    v.push(0,-.5,0,0,-1,0, x0,-.5,z0,0,-1,0, x1,-.5,z1,0,-1,0);
  }
  return new Float32Array(v);
}
export const MESHES=Object.freeze({box:unitCube(),ball:unitSphere(),cyl:unitCylinder()});

const VS=`attribute vec3 p;attribute vec3 n;uniform mat4 mvp;uniform mat4 m;varying vec3 vn;
void main(){gl_Position=mvp*vec4(p,1.0);vn=mat3(m)*n;}`;
const FS=`precision mediump float;uniform vec3 c;varying vec3 vn;
void main(){vec3 l=normalize(vec3(0.4,1.0,0.3));float d=max(dot(normalize(vn),l),0.0);gl_FragColor=vec4(c*(0.38+0.62*d),1.0);}`;

export class ArcadeRenderer {
  constructor(canvas,minimap=null){
    const gl=canvas.getContext('webgl',{antialias:true});
    if(!gl)throw new Error('webgl_unavailable');
    this.gl=gl;this.canvas=canvas;this.minimap=minimap;this.yaw=Math.PI/2;
    const sh=(type,src)=>{const s=gl.createShader(type);gl.shaderSource(s,src);gl.compileShader(s);
      if(!gl.getShaderParameter(s,gl.COMPILE_STATUS))throw new Error('shader_compile_failed');return s;};
    const prog=gl.createProgram();
    gl.attachShader(prog,sh(gl.VERTEX_SHADER,VS));gl.attachShader(prog,sh(gl.FRAGMENT_SHADER,FS));gl.linkProgram(prog);
    if(!gl.getProgramParameter(prog,gl.LINK_STATUS))throw new Error('shader_link_failed');
    this.prog=prog;
    this.loc={p:gl.getAttribLocation(prog,'p'),n:gl.getAttribLocation(prog,'n'),mvp:gl.getUniformLocation(prog,'mvp'),m:gl.getUniformLocation(prog,'m'),c:gl.getUniformLocation(prog,'c')};
    this.buffers={};
    for(const [k,data] of Object.entries(MESHES)){const b=gl.createBuffer();gl.bindBuffer(gl.ARRAY_BUFFER,b);gl.bufferData(gl.ARRAY_BUFFER,data,gl.STATIC_DRAW);this.buffers[k]={b,count:data.length/6};}
    gl.enable(gl.DEPTH_TEST);
  }
  rotate(delta){this.yaw+=delta;}
  draw(scene){
    const gl=this.gl,c=this.canvas;
    const w=c.clientWidth||c.width,h=c.clientHeight||c.height;
    if(c.width!==w||c.height!==h){c.width=w;c.height=h;}
    gl.viewport(0,0,c.width,c.height);
    gl.clearColor(0.62,0.78,0.92,1);gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
    gl.useProgram(this.prog);
    const eye=cameraEye(scene.focus,scene.zoom,this.yaw);
    const vp=multiply(perspective(0.9,c.width/Math.max(1,c.height),0.1,400),lookAt(eye,[scene.focus.x,scene.focus.y,scene.focus.z]));
    let drawn=0;
    for(const shape of ['box','ball','cyl']){
      const {b,count}=this.buffers[shape];
      gl.bindBuffer(gl.ARRAY_BUFFER,b);
      gl.enableVertexAttribArray(this.loc.p);gl.vertexAttribPointer(this.loc.p,3,gl.FLOAT,false,24,0);
      gl.enableVertexAttribArray(this.loc.n);gl.vertexAttribPointer(this.loc.n,3,gl.FLOAT,false,24,12);
      for(const prim of scene.prims){
        if(prim.s!==shape)continue;
        const m=model(prim.p,prim.d,prim.r??0,prim.t??0);
        gl.uniformMatrix4fv(this.loc.mvp,false,multiply(vp,m));
        gl.uniformMatrix4fv(this.loc.m,false,m);
        gl.uniform3fv(this.loc.c,prim.c);
        gl.drawArrays(gl.TRIANGLES,0,count);drawn++;
      }
    }
    if(this.minimap)drawMinimap(this.minimap,scene);
    return drawn;
  }
  dispose(){const gl=this.gl;for(const {b} of Object.values(this.buffers))gl.deleteBuffer(b);gl.deleteProgram(this.prog);this.buffers={};}
}

/** Top-down overview: footprints of large boxes plus every ball/cylinder. */
export function drawMinimap(canvas,scene){
  const ctx=canvas.getContext('2d');if(!ctx)return;
  const xs=scene.prims.flatMap(p=>[p.p[0]-p.d[0]/2,p.p[0]+p.d[0]/2]),zs=scene.prims.flatMap(p=>[p.p[2]-p.d[2]/2,p.p[2]+p.d[2]/2]);
  const minX=Math.max(-60,Math.min(...xs)),maxX=Math.min(120,Math.max(...xs)),minZ=Math.max(-60,Math.min(...zs)),maxZ=Math.min(120,Math.max(...zs));
  const s=Math.min(canvas.width/(maxX-minX||1),canvas.height/(maxZ-minZ||1));
  ctx.fillStyle='#10161f';ctx.fillRect(0,0,canvas.width,canvas.height);
  for(const p of scene.prims){
    const [r,g,b]=p.c.map(v=>Math.round(v*255));
    ctx.fillStyle=`rgb(${r},${g},${b})`;
    ctx.fillRect((p.p[0]-p.d[0]/2-minX)*s,(p.p[2]-p.d[2]/2-minZ)*s,Math.max(2,p.d[0]*s),Math.max(2,p.d[2]*s));
  }
  ctx.strokeStyle='#fff';ctx.lineWidth=2;
  ctx.strokeRect((scene.focus.x-minX)*s-4,(scene.focus.z-minZ)*s-4,8,8);
}
