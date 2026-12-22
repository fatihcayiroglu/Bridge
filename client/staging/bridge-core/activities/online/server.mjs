#!/usr/bin/env node
/** Bridge Activities V2: real two-browser HTTP multiplayer laboratory.
 * LOOPBACK ONLY. Ephemeral invitation capabilities are NOT Bridge identities.
 * This does not bypass the disabled production feature gate or register sockets.
 */
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MiniGolfRound, STARTER_COURSE } from './generated/core.mjs';
import { SocialRoom } from './generated/social-room.mjs';
import { PartyAccess } from './generated/party-access.mjs';
import { createArcade, arcadeErrorStatus } from './arcade/routes.mjs';
const here=dirname(fileURLToPath(import.meta.url));
const ASSETS=new Map([
  ['/', ['index.html','text/html; charset=utf-8']],
  ['/client.js',['client.js','text/javascript; charset=utf-8']],
  ['/core.mjs',['generated/core.mjs','text/javascript; charset=utf-8']],
  ['/renderer.mjs',['generated/renderer.mjs','text/javascript; charset=utf-8']],
  ['/social/',['social/index.html','text/html; charset=utf-8']],
  ['/social/client.js',['social/client.js','text/javascript; charset=utf-8']],
  ['/social/renderer.mjs',['social/renderer.mjs','text/javascript; charset=utf-8']],
  ['/generated/world-map.mjs',['generated/world-map.mjs','text/javascript; charset=utf-8']],
  ['/arcade/',['arcade/index.html','text/html; charset=utf-8']],
  ['/arcade/client.js',['arcade/client.js','text/javascript; charset=utf-8']],
  ['/arcade/renderer.mjs',['arcade/renderer.mjs','text/javascript; charset=utf-8']],
  // Fixed allowlist of generated game modules (rules + scene builders), read once at start.
  ...readdirSync(join(dirname(fileURLToPath(import.meta.url)),'generated','games')).filter(f=>/^[a-z0-9-]+\.mjs$/.test(f))
    .map(f=>[`/generated/games/${f}`,[`generated/games/${f}`,'text/javascript; charset=utf-8']]),
]);
const HEADER={
  'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff',
  'Referrer-Policy':'no-referrer', 'X-Frame-Options':'DENY',
  'Content-Security-Policy':"default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};
function json(res,status,data){res.writeHead(status,{...HEADER,'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(data));}
function errorStatus(error){
  const arcadeStatus=arcadeErrorStatus(error);
  if(arcadeStatus)return arcadeStatus;
  switch(error?.message){
    case 'stale_version': case 'stale_round': case 'blocked_by_obstacle': case 'portal_too_far': case 'portal_unavailable': return 409;
    case 'wrong_turn': case 'round_finished': return 409;
    case 'invalid_shot': case 'invalid_json': case 'invalid_payload': case 'payload_too_large': case 'invalid_position': case 'invalid_identity': case 'unknown_portal': return 400;
    case 'room_full': case 'no_pending_request': case 'already_pending': case 'already_approved': case 'room_not_private': case 'already_member': return 409;
    case 'rate_limited': return 429;
    case 'not_a_member': case 'invite_required': case 'host_only': case 'host_offline': return 403;
    case 'invalid_guest': return 400;
    case 'stale_membership': case 'replayed_move': case 'movement_too_fast': return 409;
    default:return 500;
  }
}
async function readJson(req){
  if(!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']??''))throw new Error('invalid_payload');
  let buffer='';let size=0;
  for await(const chunk of req){
    size+=chunk.length;
    if(size>1024)throw new Error('payload_too_large');
    buffer+=chunk.toString('utf8');
  }
  try{const value=JSON.parse(buffer);if(value===null||typeof value!=='object'||Array.isArray(value))throw 0;return value;}
  catch{throw new Error('invalid_json');}
}
function exactKeys(value,keys){
  return value!==null&&typeof value==='object'&&!Array.isArray(value)&&
    Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k));
}
function sameOrigin(req,port){
  const host=req.headers.host;
  if(host!==`127.0.0.1:${port}`&&host!==`localhost:${port}`)return false;
  const origin=req.headers.origin;
  if(origin!==undefined && origin!==`http://${host}`)return false;
  return true;
}
/** Only names and positions are public. Never return bearer invitations to clients. */
export async function startDemoServer({ port=0, nowMs=()=>Date.now(), presenceTimeoutMs=15000, arcadeSeats=4 }={}) {
  if(!Number.isSafeInteger(port)||port<0||port>65535)throw new TypeError('invalid_port');
  if(typeof nowMs!=='function')throw new TypeError('invalid_clock');
  if(!Number.isSafeInteger(presenceTimeoutMs)||presenceTimeoutMs<1000||presenceTimeoutMs>300000)throw new TypeError('invalid_presence_timeout');
  const players=['alice','bob'];
  const invitations=players.map(id=>({id,token:randomBytes(32).toString('hex')}));
  if(!Number.isSafeInteger(arcadeSeats)||arcadeSeats<2||arcadeSeats>16)throw new TypeError('invalid_arcade_seats');
  // Extra lab seats (guest3…guestN) may use ONLY the arcade. Alice and Bob keep
  // their original golf/social capabilities and may also play in the arcade.
  const guests=Array.from({length:arcadeSeats-2},(_,i)=>({id:`guest${i+3}`,token:randomBytes(32).toString('hex')}));
  const arcadeOnly=new Set(guests.map(g=>g.id));
  const tokens=new Map([...invitations,...guests].map(p=>[p.token,p.id]));
  const arcade=createArcade({nowMs});
  let round=new MiniGolfRound(`golf_${randomBytes(12).toString('hex')}`,STARTER_COURSE,players);
  let hits=0;
  const socialRoom=new SocialRoom(`lounge_${randomBytes(12).toString('hex')}`,nowMs, {expandedWorld:true});
  const party=new PartyAccess(nowMs);
  const roomView=(actor)=>{
    if(memberships.has(actor))return socialRoom.snapshotFor(actor);
    const snapshot=socialRoom.snapshot;
    // In a private party, invited-but-unapproved browsers must not inspect
    // live avatar locations or member counts through read-only polling.
    return actor!=='alice'&&party.state(actor).isPrivate
      ? {...snapshot,avatars:[],occupantCount:0}:snapshot;
  };
  const memberships=new Map();
  const roomResponse=(actor)=>({you:actor,room:roomView(actor),membershipId:memberships.get(actor)??null,party:party.state(actor)});
  const hostMembership=(actor,cmd)=>{
    if(actor!=='alice')throw new Error('host_only');
    if(!memberships.has(actor))throw new Error('not_a_member');
    if(memberships.get(actor)!==cmd.membershipId)throw new Error('stale_membership');
  };
  // The bearer invitation authenticates this local demo. Each join receives a separate,
  // expiring membership generation, so delayed commands from a disconnected tab fail.
  const expirePresence=()=>{
    for(const actor of socialRoom.expireInactive(presenceTimeoutMs))memberships.delete(actor);
    if(party.state('alice').isPrivate && !memberships.has('alice')){
      party.revoke('alice','bob');
      if(memberships.has('bob')){socialRoom.leave('bob');memberships.delete('bob');}
    }
  };
  const http=createServer(async(req,res)=>{
    try {
      const activePort=http.address()?.port;
      if(!sameOrigin(req,activePort)){json(res,403,{error:'invalid_origin'});return;}
      const url=new URL(req.url??'/',`http://127.0.0.1:${activePort}`);
      if(req.method==='GET' && ASSETS.has(url.pathname)){
        const [file,mime]=ASSETS.get(url.pathname);
        res.writeHead(200,{...HEADER,'Content-Type':mime});res.end(readFileSync(join(here,file)));return;
      }
      const header=req.headers.authorization;
      const actor=typeof header==='string'&&/^Bearer [a-f0-9]{64}$/.test(header)
        ? tokens.get(header.slice(7)):undefined;
      if(!actor){json(res,401,{error:'not_authenticated'});return;}
      if(url.pathname.startsWith('/api/arcade/')){
        if(await arcade.handle(req,res,url,actor,{readJson,json,headers:HEADER}))return;
        json(res,404,{error:'not_found'});return;
      }
      if(arcadeOnly.has(actor)){json(res,403,{error:'arcade_only'});return;}
      expirePresence();
      if(req.method==='GET'&&url.pathname==='/api/room/state'){
        json(res,200,roomResponse(actor));return;
      }
      if(req.method==='POST'&&url.pathname==='/api/room/join'){
        const cmd=await readJson(req);
        if(Object.keys(cmd).length!==0)throw new Error('invalid_payload');
        if(!memberships.has(actor)){
          if(!party.canJoin(actor))throw new Error('invite_required');
          if(actor!=='alice'&&party.state(actor).isPrivate&&!memberships.has('alice'))throw new Error('host_offline');
          socialRoom.join(actor);
          party.consumeJoin(actor);
          memberships.set(actor,randomBytes(16).toString('hex'));
        }
        json(res,200,roomResponse(actor));return;
      }
      if(req.method==='POST'&&url.pathname==='/api/room/privacy'){
        const cmd=await readJson(req);
        if(!exactKeys(cmd,['membershipId','enabled'])||typeof cmd.membershipId!=='string'||typeof cmd.enabled!=='boolean')throw new Error('invalid_payload');
        hostMembership(actor,cmd);
        party.setPrivate(actor,cmd.enabled);
        // Turning an open room private invalidates any existing guest membership.
        // Joining again requires a NEW explicit request and host approval.
        if(cmd.enabled && memberships.has('bob')){
          socialRoom.leave('bob');memberships.delete('bob');
        }
        json(res,200,roomResponse(actor));return;
      }
      if(req.method==='POST'&&url.pathname==='/api/room/invite/request'){
        const cmd=await readJson(req);
        if(!exactKeys(cmd,[]))throw new Error('invalid_payload');
        if(actor==='alice')throw new Error('invalid_guest');
        if(memberships.has(actor))throw new Error('already_member');
        if(!memberships.has('alice'))throw new Error('host_offline');
        party.request(actor);
        json(res,200,roomResponse(actor));return;
      }
      if(req.method==='POST'&&['/api/room/invite/approve','/api/room/invite/deny','/api/room/invite/revoke'].includes(url.pathname)){
        const cmd=await readJson(req);
        if(!exactKeys(cmd,['membershipId','guest'])||typeof cmd.membershipId!=='string'||cmd.guest!=='bob')throw new Error('invalid_payload');
        hostMembership(actor,cmd);
        if(url.pathname.endsWith('/approve'))party.approve(actor,'bob');
        else if(url.pathname.endsWith('/deny'))party.deny(actor,'bob');
        else{
          party.revoke(actor,'bob');
          if(memberships.has('bob')){socialRoom.leave('bob');memberships.delete('bob');}
        }
        json(res,200,roomResponse(actor));return;
      }
      if(req.method==='POST'&&url.pathname==='/api/room/heartbeat'){
        const cmd=await readJson(req);
        if(!exactKeys(cmd,['membershipId'])||typeof cmd.membershipId!=='string')throw new Error('invalid_payload');
        if(!memberships.has(actor)){json(res,403,{error:'not_a_member'});return;}
        if(memberships.get(actor)!==cmd.membershipId)throw new Error('stale_membership');
        socialRoom.heartbeat(actor);
        // Heartbeats intentionally avoid sending world snapshots or membership secrets.
        json(res,200,{alive:true,revision:socialRoom.snapshot.revision});return;
      }
      if(req.method==='POST'&&url.pathname==='/api/room/move'){
        const cmd=await readJson(req);
        if(!exactKeys(cmd,['membershipId','sequence','position']) ||
            typeof cmd.membershipId!=='string'||!Number.isSafeInteger(cmd.sequence)||
            !exactKeys(cmd.position,['x','z']) ||
            typeof cmd.position.x!=='number'||typeof cmd.position.z!=='number')throw new Error('invalid_payload');
        if(memberships.get(actor)!==cmd.membershipId)throw new Error('stale_membership');
        socialRoom.move(actor,cmd.sequence,cmd.position);
        const room=roomView(actor);
        json(res,200,roomResponse(actor));return;
      }
      if(req.method==='POST'&&url.pathname==='/api/room/portal'){
        const cmd=await readJson(req);
        if(!exactKeys(cmd,['membershipId','portalId']) ||
           typeof cmd.membershipId!=='string' || typeof cmd.portalId!=='string')throw new Error('invalid_payload');
        if(!memberships.has(actor)){json(res,403,{error:'not_a_member'});return;}
        if(memberships.get(actor)!==cmd.membershipId)throw new Error('stale_membership');
        // Authority comes from the room membership and last accepted position.
        json(res,200,socialRoom.activatePortal(actor,cmd.portalId));return;
      }
      if(req.method==='POST'&&url.pathname==='/api/room/leave'){
        const cmd=await readJson(req);
        if(!exactKeys(cmd,['membershipId'])||typeof cmd.membershipId!=='string')throw new Error('invalid_payload');
        if(memberships.get(actor)!==cmd.membershipId)throw new Error('stale_membership');
        socialRoom.leave(actor);memberships.delete(actor);
        if(actor==='alice'&&party.state('alice').isPrivate){
          party.revoke('alice','bob');
          if(memberships.has('bob')){socialRoom.leave('bob');memberships.delete('bob');}
        }
        json(res,200,roomResponse(actor));return;
      }
      if(req.method==='GET'&&url.pathname==='/api/state'){
        json(res,200,{you:actor,snapshot:round.snapshot});return;
      }
      if(req.method==='POST'&&url.pathname==='/api/shot'){
        const cmd=await readJson(req);
        if(typeof cmd.sessionId!=='string'||cmd.sessionId!==round.snapshot.sessionId)throw new Error('stale_round');
        if(!Number.isSafeInteger(cmd.version) || !cmd.vector || typeof cmd.vector!=='object'
           || typeof cmd.vector.x!=='number'||typeof cmd.vector.y!=='number')throw new Error('invalid_payload');
        // ACTOR COMES FROM THE BEARER TOKEN, never from untrusted JSON.
        const snapshot=round.shoot(actor,cmd.version,cmd.vector);
        hits++;json(res,200,{you:actor,snapshot});return;
      }
      if(req.method==='POST'&&url.pathname==='/api/reset'){
        if(actor!=='alice'){json(res,403,{error:'host_only'});return;}
        const cmd=await readJson(req);
        if(cmd.sessionId!==round.snapshot.sessionId)throw new Error('stale_round');
        round=new MiniGolfRound(`golf_${randomBytes(12).toString('hex')}`,STARTER_COURSE,players);
        json(res,200,{you:actor,snapshot:round.snapshot});return;
      }
      json(res,404,{error:'not_found'});
    }catch(err){
      if(res.headersSent){if(!res.writableEnded)res.end();return;}
      json(res,errorStatus(err),{error:errorStatus(err)===500?'server_error':err.message});
    }
  });
  await new Promise((resolve,reject)=>{http.once('error',reject);http.listen(port,'127.0.0.1',resolve);});
  // Expire abandoned users even if nobody sends another request. No remote IO.
  const reaper=setInterval(()=>expirePresence(),Math.min(presenceTimeoutMs,1000));
  reaper.unref();
  const actualPort=http.address().port;
  return {
    url:`http://127.0.0.1:${actualPort}/`,
    invitations:invitations.map(p=>({...p,url:`http://127.0.0.1:${actualPort}/#invite=${p.token}`,socialUrl:`http://127.0.0.1:${actualPort}/social/#invite=${p.token}`,arcadeUrl:`http://127.0.0.1:${actualPort}/arcade/#invite=${p.token}`})),
    // Arcade-only lab seats for 3–16 player matches on the same computer.
    arcadeInvitations:guests.map(p=>({...p,arcadeUrl:`http://127.0.0.1:${actualPort}/arcade/#invite=${p.token}`})),
    // Diagnostics for tests only, never sent to browsers.
    get acceptedShots(){return hits;},
    close:()=>{clearInterval(reaper);arcade.close();socialRoom.close();memberships.clear();return new Promise((resolve,reject)=>http.close(err=>err?reject(err):resolve()));},
  };
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const port=process.argv[2]===undefined?0:Number(process.argv[2]);
  const seats=process.argv[3]===undefined?4:Number(process.argv[3]);
  const demo=await startDemoServer({port,arcadeSeats:seats});
  process.stdout.write('Bridge Mini Golf 3D ONLINE LAB — LOOPBACK ONLY, no Bridge accounts, no public Internet.\n');
  for(const invite of demo.invitations)process.stdout.write(`${invite.id.toUpperCase()}: ${invite.url}\n`);
  process.stdout.write('SOCIAL ROOM 3D (same computer):\n');
  for(const invite of demo.invitations)process.stdout.write(`${invite.id.toUpperCase()}: ${invite.socialUrl}\n`);
  process.stdout.write('ARCADE — ten 3D mini-games (same computer):\n');
  for(const invite of [...demo.invitations,...demo.arcadeInvitations])process.stdout.write(`${invite.id.toUpperCase()}: ${invite.arcadeUrl}\n`);
  process.stdout.write('Open these links in separate browser windows on THIS computer. Ctrl+C to stop.\n');
}
