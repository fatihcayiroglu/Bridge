'use strict';
/* Local 3D proof of gameplay. Game rules are the compiled MiniGolfRound source. */
(function () {
  const $ = id => document.getElementById(id);
  const canvas = $('view');
  const status = $('status');
  const angleSlider = $('angle');
  const powerSlider = $('power');
  const players = ['alice', 'bob'];
  const playerNames = { alice: 'Oyuncu 1', bob: 'Oyuncu 2' };
  let round = new MiniGolfRound('demo_local', STARTER_COURSE, players);

  /* BRIDGE_RENDERER_START */
  function mul4(a,b) {
    const out = new Float32Array(16);
    for (let c=0;c<4;c++) for (let r=0;r<4;r++) {
      let n=0; for (let k=0;k<4;k++) n += a[k*4+r]*b[c*4+k];
      out[c*4+r]=n;
    }
    return out;
  }
  function perspective(fov, aspect, near, far) {
    const f=1/Math.tan(fov/2), nf=1/(near-far);
    return new Float32Array([f/aspect,0,0,0,0,f,0,0,0,0,(far+near)*nf,-1,0,0,2*far*near*nf,0]);
  }
  function lookAt(eye,target) {
    function unit(v){const n=Math.hypot(...v);return v.map(x=>x/n);}
    function cross(a,b){return [a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];}
    const z=unit(eye.map((v,i)=>v-target[i])),x=unit(cross([0,1,0],z)),y=cross(z,x);
    return new Float32Array([x[0],y[0],z[0],0,x[1],y[1],z[1],0,x[2],y[2],z[2],0,-x.reduce((s,v,i)=>s+v*eye[i],0),-y.reduce((s,v,i)=>s+v*eye[i],0),-z.reduce((s,v,i)=>s+v*eye[i],0),1]);
  }
  class WebGLCourse {
    constructor(target) {
      const gl=target.getContext('webgl',{alpha:false,antialias:true}) || target.getContext('experimental-webgl');
      if (!gl) throw new Error('WebGL desteklenmiyor');
      this.gl=gl;
      const shader=(kind,src)=>{const s=gl.createShader(kind);gl.shaderSource(s,src);gl.compileShader(s);if(!gl.getShaderParameter(s,gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));return s;};
      const program=gl.createProgram();
      gl.attachShader(program,shader(gl.VERTEX_SHADER,'attribute vec3 aPos;attribute vec3 aColor;uniform mat4 uVP;varying vec3 vColor;void main(){vColor=aColor;gl_Position=uVP*vec4(aPos,1.0);}'));
      gl.attachShader(program,shader(gl.FRAGMENT_SHADER,'precision mediump float;varying vec3 vColor;void main(){gl_FragColor=vec4(vColor,1.0);}'));
      gl.linkProgram(program);if(!gl.getProgramParameter(program,gl.LINK_STATUS))throw new Error('shader link failed');
      this.program=program;this.pos=gl.getAttribLocation(program,'aPos');this.color=gl.getAttribLocation(program,'aColor');this.vp=gl.getUniformLocation(program,'uVP');this.buffer=gl.createBuffer();
      this.viewProj=mul4(perspective(Math.PI/3.25,target.width/target.height,0.1,130),lookAt([10,20,29],[10,0,5]));
      gl.enable(gl.DEPTH_TEST);gl.depthFunc(gl.LEQUAL);
      this.vertices=[];
    }
    tri(a,b,c,color) {for(const p of [a,b,c])this.vertices.push(...p,...color);}
    quad(a,b,c,d,color){this.tri(a,b,c,color);this.tri(a,c,d,color);}
    box(x,y,z,w,h,d,c) {
      const X=x+w,Y=y+h,Z=z+d,p=(a,b,e)=>[a,b,e];
      const shade=(k)=>c.map(v=>Math.min(1,v*k));
      this.quad(p(x,Y,z),p(X,Y,z),p(X,Y,Z),p(x,Y,Z),shade(1.06));
      this.quad(p(x,y,Z),p(X,y,Z),p(X,Y,Z),p(x,Y,Z),shade(.8));
      this.quad(p(x,y,z),p(x,y,Z),p(x,Y,Z),p(x,Y,z),shade(.65));
      this.quad(p(X,y,Z),p(X,y,z),p(X,Y,z),p(X,Y,Z),shade(.93));
      this.quad(p(X,y,z),p(x,y,z),p(x,Y,z),p(X,Y,z),shade(.72));
    }
    disc(x,y,z,r,c,segments=28) {
      for(let i=0;i<segments;i++){
        const a=2*Math.PI*i/segments,b=2*Math.PI*(i+1)/segments;
        this.tri([x,y,z],[x+r*Math.cos(a),y,z+r*Math.sin(a)],[x+r*Math.cos(b),y,z+r*Math.sin(b)],c);
      }
    }
    ball(x,y,z,r,color){
      const segments=13,rings=9;
      for(let j=0;j<rings;j++) for(let i=0;i<segments;i++) {
        const a0=2*Math.PI*i/segments,a1=2*Math.PI*(i+1)/segments;
        const v0=-Math.PI/2+Math.PI*j/rings,v1=-Math.PI/2+Math.PI*(j+1)/rings;
        const point=(a,v)=>[x+r*Math.cos(v)*Math.cos(a),y+r*Math.sin(v),z+r*Math.cos(v)*Math.sin(a)];
        const c=color.map(t=>Math.min(1,t*(0.67+0.38*(Math.sin(v1)+1)/2)));
        this.quad(point(a0,v0),point(a1,v0),point(a1,v1),point(a0,v1),c);
      }
    }
    arrow(p,angle,power){
      const dx=Math.cos(angle),dz=Math.sin(angle),len=power*0.65;
      const x=p.x,z=p.y,y=0.34,w=.11;
      const n=[-dz*w,dx*w],a=[x+n[0],y,z+n[1]],b=[x-n[0],y,z-n[1]],c=[x+dx*len-n[0],y,z+dz*len-n[1]],d=[x+dx*len+n[0],y,z+dz*len+n[1]];
      this.quad(a,b,c,d,[.99,.82,.26]);
      const tip=[x+dx*(len+.42),y,z+dz*(len+.42)];this.tri([c[0]-n[0],y,c[2]-n[1]],[d[0]+n[0],y,d[2]+n[1]],tip,[1,.96,.48]);
    }
    render(snapshot, angle,power){
      this.vertices.length=0;
      this.box(-.45,-.7,-.45,20.9,.74,10.9,[.1,.28,.29]);
      this.box(0,-.04,0,20,.09,10,[.15,.58,.39]);
      for(let i=1;i<20;i+=2)this.box(i,.014,0,.025,.008,10,[.17,.62,.41]);
      for(let j=2;j<10;j+=2)this.box(0,.014,j,20,.008,.025,[.17,.62,.41]);
      this.box(-.4,0,-.4,20.8,.38,.4,[.25,.69,.63]);this.box(-.4,0,10,20.8,.38,.4,[.25,.69,.63]);
      this.box(-.4,0,0,.4,.38,10,[.25,.69,.63]);this.box(20,0,0,.4,.38,10,[.25,.69,.63]);
      for(const o of STARTER_COURSE.obstacles){
        this.box(o.x,0,o.y,o.width,.88,o.height,[.78,.48,.29]);
        this.box(o.x,.88,o.y,o.width,.1,o.height,[.98,.69,.43]);
      }
      const hole=STARTER_COURSE.cup;
      this.disc(hole.x,.075,hole.y,STARTER_COURSE.cupRadius+.12,[.86,.9,.57]);
      this.disc(hole.x,.08,hole.y,STARTER_COURSE.cupRadius,[.035,.12,.16]);
      this.box(hole.x-.033,.08,hole.y-.033,.066,2.0,.066,[.94,.95,.95]);
      this.quad([hole.x,2.05,hole.y],[hole.x+1.2,1.77,hole.y],[hole.x,1.55,hole.y],[hole.x,2.05,hole.y],[.98,.39,.39]);
      for(let i=0;i<snapshot.players.length;i++) {
        const player=snapshot.players[i];if(player.holed)continue;
        const selected=player.id===snapshot.currentPlayerId;
        this.disc(player.ball.x,.1,player.ball.y,.4,[.06,.29,.27]);
        this.ball(player.ball.x,.42,player.ball.y,.32,i===0?[.95,.98,1]:[1,.56,.35]);
        if(selected)this.arrow(player.ball,angle,power);
      }
      const gl=this.gl;
      gl.viewport(0,0,gl.drawingBufferWidth,gl.drawingBufferHeight);
      gl.clearColor(.035,.11,.18,1);gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
      gl.useProgram(this.program);gl.uniformMatrix4fv(this.vp,false,this.viewProj);
      gl.bindBuffer(gl.ARRAY_BUFFER,this.buffer);
      gl.bufferData(gl.ARRAY_BUFFER,new Float32Array(this.vertices),gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(this.pos);gl.vertexAttribPointer(this.pos,3,gl.FLOAT,false,24,0);
      gl.enableVertexAttribArray(this.color);gl.vertexAttribPointer(this.color,3,gl.FLOAT,false,24,12);
      gl.drawArrays(gl.TRIANGLES,0,this.vertices.length/6);
    }
  }

  /* BRIDGE_RENDERER_END */
  let renderer;
  try {
    renderer = new WebGLCourse(canvas);
    canvas.dataset.renderer = 'webgl';
  } catch (err) {
    canvas.dataset.renderer = 'unavailable';
    status.textContent = '3D görüntü başlatılamadı: ' + String(err.message);
  }

  const angle=()=>Number(angleSlider.value)*Math.PI/180;
  const power=()=>Number(powerSlider.value);
  const textShot=(id)=> `${playerNames[id]} vuruş yaptı.`;
  function update(message) {
    const snap=round.snapshot;
    $('turn').textContent=snap.finished?'Bitti':playerNames[snap.currentPlayerId];
    $('scores').replaceChildren(...snap.players.map(p=>{
      const li=document.createElement('li'),name=document.createElement('span'),value=document.createElement('span');
      name.textContent=playerNames[p.id]+(p.holed?' ✅':'');value.className='score';value.textContent=`${p.strokes} vuruş`;li.append(name,value);return li;
    }));
    if(snap.finished){
      const ranked=[...snap.players].sort((a,b)=>a.strokes-b.strokes);
      const winning=ranked.filter(p=>p.strokes===ranked[0].strokes);
      status.textContent=winning.length===1?`${playerNames[winning[0].id]} kazandı!`: 'Beraberlik!';
    }else status.textContent=message||`${playerNames[snap.currentPlayerId]} için açıyı ve gücü belirle, ardından Vur.`;
    $('shoot').disabled=snap.finished||!renderer;
    $('angleValue').textContent=angleSlider.value+'°';$('powerValue').textContent=power().toFixed(1);
    canvas.dataset.gameVersion=String(snap.version);
    canvas.dataset.currentPlayer=snap.currentPlayerId||'finished';
    if(renderer)renderer.render(snap,angle(),power());
  }
  function shoot(){
    const snap=round.snapshot;
    if(snap.finished)return;
    const vector={x:Math.cos(angle())*power(),y:Math.sin(angle())*power()};
    try{round.shoot(snap.currentPlayerId,snap.version,vector);update(textShot(snap.currentPlayerId));}
    catch(err){status.textContent='Geçersiz vuruş: '+err.message;}
  }
  $('shoot').addEventListener('click',shoot);
  $('restart').addEventListener('click',()=>{round=new MiniGolfRound('demo_local',STARTER_COURSE,players);update('Yeni tur başladı.');});
  for(const slider of [angleSlider,powerSlider])slider.addEventListener('input',()=>update());
  document.addEventListener('keydown',event=>{
    if(event.target instanceof HTMLInputElement&&event.target.type==='range')return;
    if(event.key==='ArrowLeft'||event.key==='ArrowRight'){
      event.preventDefault();angleSlider.value=String(Math.max(-180,Math.min(180,Number(angleSlider.value)+(event.key==='ArrowLeft'?-5:5))));update();
    }else if(event.key==='ArrowUp'||event.key==='ArrowDown'){
      event.preventDefault();powerSlider.value=String(Math.max(.2,Math.min(8,power()+(event.key==='ArrowUp'?.2:-.2))));update();
    }else if(event.code==='Space'){event.preventDefault();shoot();}
  });
  update();
  canvas.dataset.ready='1';
  // Local E2E: Chrome --headless --dump-dom file://...?... verifies actual UI & game core linkage.
  if(new URLSearchParams(location.search).has('selftest')){
    const before=round.snapshot;
    $('shoot').click();
    const after=round.snapshot;
    const ok=before.version===0 && after.version===1 && before.currentPlayerId==='alice'
      && after.currentPlayerId==='bob' && after.players[0].strokes===1
      && $('scores').children.length===2;
    canvas.dataset.selftest=ok?'pass':'fail';
  }
})();
