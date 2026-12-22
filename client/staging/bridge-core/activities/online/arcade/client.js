/** Bridge arcade browser client (loopback lab). It never decides game state:
 * it sends intents, receives server snapshots over a streamed fetch, and
 * renders them via each game's scene builder. Keyboard, mouse and touch input.
 */
import { SCENES, CONTROLS, nearestInteractable } from '/generated/games/index.mjs';
import { ArcadeRenderer } from '/arcade/renderer.mjs';

const KEYS={KeyW:[0,-1],ArrowUp:[0,-1],KeyS:[0,1],ArrowDown:[0,1],KeyA:[-1,0],ArrowLeft:[-1,0],KeyD:[1,0],ArrowRight:[1,0]};

export function bootArcade(env){
  const {document:doc,window:win,fetch:http,location:loc,Renderer=ArcadeRenderer,setInterval:every=setInterval,clearInterval:stopEvery=clearInterval}=env;
  const $=id=>doc.getElementById(id);
  const params=new URLSearchParams(String(loc.hash||'').replace(/^#/,''));
  const token=params.get('invite');
  const wantedGame=params.get('game');
  const state={match:null,generation:null,snapshot:null,seq:0,held:new Set(),tapped:new Set(),touch:[0,0],jump:false,action:false,lastSent:'',streamAbort:null,error:''};
  let renderer=null;
  try{renderer=new Renderer($('view'),$('minimap'));}catch{state.error='WebGL unavailable: the game still runs, but the 3D view is disabled.';}

  async function api(path,method='GET',body){
    const res=await http(path,{method,headers:{Authorization:`Bearer ${token}`,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
    const data=await res.json();
    if(!res.ok)throw new Error(data?.error??`http_${res.status}`);
    return data;
  }
  const show=msg=>{$('error').textContent=msg??'';};

  function accept(snapshot){
    state.snapshot=snapshot;
    const s=snapshot;
    const me=s.you;
    $('matchInfo').textContent=`${s.title} · ${s.phase}${s.round?` · round ${s.round}`:''} · ${s.players.length}/${s.maxPlayers} players`;
    $('roster').replaceChildren(...s.players.map(p=>{const li=doc.createElement('li');li.textContent=`${p.id}${p.id===s.host?' (host)':''}${p.id===me?' (you)':''}${p.connected?'':' — reconnecting'}`;return li;}));
    $('start').disabled=!(s.phase==='lobby'&&s.host===me&&s.players.length>=s.minPlayers);
    $('restart').disabled=!(s.phase==='finished'&&s.host===me);
    $('leave').disabled=!state.match;
    const scheme=CONTROLS[s.game];
    $('aimControls').hidden=scheme!=='aim'||s.phase!=='playing';
    $('dropControls').hidden=scheme!=='drop'||s.phase!=='playing';
    $('escapeControls').hidden=s.game!=='escape-room'||s.phase!=='playing';
    $('placeControls').hidden=!(s.view&&s.view.ballInHand&&s.view.shooter===me);
    let hud=[];
    if(s.view&&SCENES[s.game]){
      const scene=SCENES[s.game](s.view);
      hud=[...scene.hud];
      if(renderer)renderer.draw(scene);
    }else if(s.phase==='lobby'){hud=[`Lobby: waiting for ${Math.max(0,s.minPlayers-s.players.length)} more player(s)`];}
    if(s.result)hud.push(s.result.winners.length?`Winner: ${s.result.winners.join(', ')}`:'Draw / no winner',
      `Scores: ${Object.entries(s.result.scores).map(([k,v])=>`${k} ${v}`).join(' · ')}`);
    $('hud').replaceChildren(...hud.map(t=>{const p=doc.createElement('p');p.textContent=t;return p;}));
  }

  async function stream(){
    if(state.streamAbort)state.streamAbort.abort();
    const ctrl=new AbortController();state.streamAbort=ctrl;
    try{
      const res=await http(`/api/arcade/stream?matchId=${encodeURIComponent(state.match)}`,{headers:{Authorization:`Bearer ${token}`},signal:ctrl.signal});
      if(!res.ok||!res.body)throw new Error('stream_failed');
      const reader=res.body.getReader();const dec=new TextDecoder();let buf='';
      for(;;){
        const {value,done}=await reader.read();if(done)break;
        buf+=dec.decode(value,{stream:true});
        let i;while((i=buf.indexOf('\n'))>=0){const line=buf.slice(0,i);buf=buf.slice(i+1);if(!line)continue;
          const msg=JSON.parse(line);if(msg.snapshot)accept(msg.snapshot);if(msg.closed){state.match=null;state.generation=null;show('You left the match.');return;}}
      }
    }catch(err){if(ctrl.signal.aborted)return;show(`Connection lost (${err.message}); rejoining…`);}
    // Reconnect with a fresh membership generation; old commands become invalid.
    if(state.match&&!ctrl.signal.aborted){win.setTimeout(()=>join(state.match).catch(e=>show(e.message)),1000);}
  }

  async function refreshLobbies(){
    const data=await api('/api/arcade/games');
    $('who').textContent=`You are ${data.you}.`;
    const sel=$('game');
    if(!sel.options||sel.options.length===0){
      sel.replaceChildren(...data.games.map(g=>{const o=doc.createElement('option');o.value=g.id;o.textContent=`${g.title} (${g.minPlayers}–${g.maxPlayers})`;return o;}));
      if(wantedGame&&data.games.some(g=>g.id===wantedGame))sel.value=wantedGame;
    }
    const game=data.games.find(g=>g.id===sel.value)??data.games[0];
    $('lobbies').replaceChildren(...(game?game.lobbies:[]).map(l=>{
      const div=doc.createElement('div');div.className='lobby';
      const b=doc.createElement('button');b.textContent=l.phase==='lobby'?'Join':'Rejoin';
      b.disabled=l.players>=l.maxPlayers&&l.phase==='lobby';
      b.addEventListener('click',()=>join(l.matchId).catch(e=>show(e.message)));
      div.append(`${l.phase} · ${l.players}/${l.maxPlayers} `,b);return div;
    }));
  }
  async function join(matchId){
    const data=await api('/api/arcade/join','POST',{matchId});
    state.match=matchId;state.generation=data.generation;state.seq=0;accept(data.snapshot);show('');stream();
  }
  async function create(){
    const data=await api('/api/arcade/create','POST',{game:$('game').value});
    state.match=data.snapshot.matchId;state.generation=data.generation;state.seq=0;accept(data.snapshot);show('');stream();
  }
  const member=()=>({matchId:state.match,generation:state.generation});
  async function op(name){if(!state.match)return;const d=await api(`/api/arcade/${name}`,'POST',member());if(name==='leave'){state.streamAbort?.abort();state.match=null;state.generation=null;$('leave').disabled=true;refreshLobbies();}else accept(d.snapshot);}
  async function send(input){
    if(!state.match||state.snapshot?.phase!=='playing')return;
    state.seq++;
    try{await api('/api/arcade/input','POST',{...member(),sequence:state.seq,input});}
    catch(err){if(err.message!=='rate_limited')show(err.message);}
  }

  // ---- input ----
  function stickInput(){
    let x=state.touch[0],z=state.touch[1];
    // Keys held now, plus keys tapped since the last sample, so quick taps are never lost.
    const keys=new Set([...state.held,...state.tapped]);
    for(const k of keys){const d=KEYS[k];if(d){x+=d[0];z+=d[1];}}
    const l=Math.hypot(x,z);if(l>1){x/=l;z/=l;}
    // Rotate the stick into world space so "up" always means away from the camera.
    const yaw=renderer?renderer.yaw:Math.PI/2;
    const fwd=[-Math.cos(yaw),-Math.sin(yaw)],right=[-fwd[1],fwd[0]];
    const wx=right[0]*x-fwd[0]*z,wz=right[1]*x-fwd[1]*z;
    const r=v=>Math.round(Math.max(-1,Math.min(1,v))*1000)/1000;
    return {kind:'stick',x:r(wx),z:r(wz),jump:state.jump||keys.has('Space'),action:state.action||keys.has('KeyE')||keys.has('Enter')};
  }
  const pump=every(()=>{
    const s=state.snapshot;
    if(!s||s.phase!=='playing'||CONTROLS[s.game]!=='stick')return;
    const input=stickInput();state.tapped.clear();const key=JSON.stringify(input);
    // Send on change, plus a slow keep-alive (every 500 ms) so held keys survive a lost request.
    state.idleTicks=(state.idleTicks??0)+1;
    if(key!==state.lastSent||state.idleTicks>=10){state.lastSent=key;state.idleTicks=0;send(input);}
  },50);
  const beat=every(()=>{if(state.match)api('/api/arcade/heartbeat','POST',member()).then(d=>accept(d.snapshot)).catch(()=>{});},2000);

  function shoot(){const a=Number($('angle').value)*Math.PI/180,p=Number($('power').value)/100;send({kind:'shot',angle:a,power:p});}
  function interact(){
    const s=state.snapshot;const me=s?.view?.players?.find(p=>p.id===s.you);if(!me)return;
    const target=nearestInteractable(me.x,me.z);if(!target){show('Nothing within reach.');return;}
    const code=target==='keypad'?$('code').value:null;
    if(target==='keypad'&&!/^[0-9]{3}$/.test(code??'')){show('Enter a 3-digit code first.');return;}
    send({kind:'interact',target,code});
  }
  win.addEventListener('keydown',e=>{
    if(e.target&&['INPUT','SELECT'].includes(e.target.tagName)&&e.code!=='Escape')return;
    if(e.code==='KeyQ')renderer?.rotate(-0.15);
    if(e.code==='KeyR')renderer?.rotate(0.15);
    const scheme=CONTROLS[state.snapshot?.game];
    if(e.code==='Space'&&scheme==='aim'){shoot();e.preventDefault?.();return;}
    if(e.code==='Space'&&scheme==='drop'){send({kind:'drop'});e.preventDefault?.();return;}
    if(scheme==='aim'&&(e.code==='ArrowLeft'||e.code==='ArrowRight')){$('angle').value=String(Number($('angle').value)+(e.code==='ArrowLeft'?-3:3));return;}
    if(scheme==='aim'&&(e.code==='ArrowUp'||e.code==='ArrowDown')){$('power').value=String(Number($('power').value)+(e.code==='ArrowUp'?3:-3));return;}
    if(state.snapshot?.game==='escape-room'&&(e.code==='KeyE'||e.code==='Enter')){interact();return;}
    state.held.add(e.code);state.tapped.add(e.code);
  });
  win.addEventListener('keyup',e=>state.held.delete(e.code));
  win.addEventListener('blur',()=>state.held.clear());
  for(const b of doc.querySelectorAll('[data-dir]')){
    const [dx,dz]=b.dataset.dir.split(',').map(Number);
    b.addEventListener('pointerdown',()=>{state.touch=[dx,dz];});
    for(const ev of ['pointerup','pointerleave','pointercancel'])b.addEventListener(ev,()=>{state.touch=[0,0];});
  }
  for(const [id,flag] of [['tJump','jump'],['tAction','action']]){
    const b=$(id);if(!b)continue;
    b.addEventListener('pointerdown',()=>{state[flag]=true;if(CONTROLS[state.snapshot?.game]==='drop')send({kind:'drop'});else if(CONTROLS[state.snapshot?.game]==='aim'&&flag==='action')shoot();});
    for(const ev of ['pointerup','pointerleave','pointercancel'])b.addEventListener(ev,()=>{state[flag]=false;});
  }
  // Mouse: drag on the view to orbit the camera.
  let dragX=null;
  $('view').addEventListener('pointerdown',e=>{dragX=e.clientX;});
  $('view').addEventListener('pointermove',e=>{if(dragX!==null){renderer?.rotate((e.clientX-dragX)*0.01);dragX=e.clientX;}});
  $('view').addEventListener('pointerup',()=>{dragX=null;});

  $('create').addEventListener('click',()=>create().catch(e=>show(e.message)));
  $('game').addEventListener('change',()=>refreshLobbies().catch(e=>show(e.message)));
  for(const name of ['start','restart','leave'])$(name).addEventListener('click',()=>op(name).catch(e=>show(e.message)));
  $('shoot').addEventListener('click',shoot);
  $('drop').addEventListener('click',()=>send({kind:'drop'}));
  $('interact').addEventListener('click',interact);
  $('place').addEventListener('click',()=>send({kind:'place',x:Number($('px').value),z:Number($('pz').value)}));

  if(!token||!/^[a-f0-9]{64}$/.test(token)){show('Missing or invalid invitation in the link.');}
  else{
    // Strip the capability from the visible address bar.
    try{win.history?.replaceState?.(null,'',`/arcade/${wantedGame?`#game=${wantedGame}`:''}`);}catch{/* not fatal */}
    refreshLobbies().catch(e=>show(e.message));
    if(state.error)show(state.error);
  }
  return {state,create,join,op,send,stickInput,refreshLobbies,dispose(){stopEvery(pump);stopEvery(beat);state.streamAbort?.abort();renderer?.dispose();}};
}

if(typeof document!=='undefined'&&typeof window!=='undefined'&&!globalThis.__BRIDGE_ARCADE_TEST__){
  bootArcade({document,window,fetch:window.fetch.bind(window),location});
}
