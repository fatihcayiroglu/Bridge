/** Bridge Activities V2 arcade — HTTP adapter for the ten-game match host.
 * LOOPBACK LAB ONLY. The actor always comes from the server-verified bearer
 * invitation; request bodies carry only intents, never identities.
 * Real-time state is pushed as newline-delimited JSON over a fetch() stream
 * (works with the Authorization header; EventSource cannot send one).
 */
import { randomBytes } from 'node:crypto';
import { Arcade } from '../generated/games/match.mjs';
import { GAME_MODULES } from '../generated/games/index.mjs';

const MATCH_ID=/^m_[a-f0-9]{24}$/;
const GEN=/^[a-f0-9]{32}$/;
const MAX_STREAMS_PER_ACTOR=3;
const STREAM_INTERVAL_MS=50;

const ARCADE_ERRORS={
  unknown_game:404, unknown_match:404, not_a_member:403, host_only:403, stale_membership:409, replayed_input:409,
  match_in_progress:409, match_full:409, arcade_full:503, not_enough_players:409, match_not_running:409, not_in_round:403,
  round_not_finished:409, invalid_input:400, rate_limited:429, wrong_turn:409, ball_in_motion:409, block_in_motion:409,
  round_finished:409, no_ball_in_hand:409, illegal_placement:400, too_far:409, code_required:400, keypad_cooldown:429,
  too_many_streams:429, invalid_identity:400,
};
export function arcadeErrorStatus(error){return ARCADE_ERRORS[error?.message];}

function exactKeys(value,keys){
  return value!==null&&typeof value==='object'&&!Array.isArray(value)&&
    Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k));
}
function memberCmd(cmd,extra=[]){
  if(!exactKeys(cmd,['matchId','generation',...extra])||typeof cmd.matchId!=='string'||!MATCH_ID.test(cmd.matchId)
     ||typeof cmd.generation!=='string'||!GEN.test(cmd.generation))throw new Error('invalid_payload');
  return cmd;
}

export function createArcade({ nowMs, maxMatches=64, tickMs=50 }){
  const arcade=new Arcade(GAME_MODULES,nowMs,()=>randomBytes(4).readUInt32LE(0),()=>`m_${randomBytes(12).toString('hex')}`,
    { tickMs, newGeneration:()=>randomBytes(16).toString('hex') },maxMatches);
  const streams=new Map(); // actor -> Set<res>
  // Advance every match on the server clock, even without client traffic, so
  // real-time games keep simulating and disconnect grace is enforced.
  const ticker=setInterval(()=>arcade.advanceAll(),tickMs);
  ticker.unref();

  function payload(match,actor){return {snapshot:match.snapshot(actor)};}

  async function handle(req,res,url,actor,{readJson,json,headers}){
    if(req.method==='GET'&&url.pathname==='/api/arcade/games'){
      json(res,200,{you:actor,games:arcade.games().map(g=>({...g,lobbies:arcade.lobbies(g.id)}))});return true;
    }
    if(req.method==='GET'&&url.pathname==='/api/arcade/state'){
      const match=arcade.get(url.searchParams.get('matchId'));
      json(res,200,payload(match,actor));return true;
    }
    if(req.method==='GET'&&url.pathname==='/api/arcade/stream'){
      const match=arcade.get(url.searchParams.get('matchId'));
      if(!match.isMember(actor))throw new Error('not_a_member');
      const mine=streams.get(actor)??new Set();
      if(mine.size>=MAX_STREAMS_PER_ACTOR)throw new Error('too_many_streams');
      mine.add(res);streams.set(actor,mine);
      res.writeHead(200,{...headers,'Content-Type':'application/x-ndjson; charset=utf-8'});
      let last=-1;
      let timer=null;
      const stop=()=>{if(timer)clearInterval(timer);mine.delete(res);if(!res.writableEnded)res.end();};
      const push=()=>{
        try{
          match.advance();
          if(!match.isMember(actor)){res.write(JSON.stringify({closed:'not_a_member'})+'\n');stop();return;}
          if(match.version===last)return;
          last=match.version;
          res.write(JSON.stringify(payload(match,actor))+'\n');
        }catch{stop();}
      };
      timer=setInterval(push,STREAM_INTERVAL_MS);
      req.on('close',stop);
      res.on('close',stop);
      push();
      return true;
    }
    if(req.method!=='POST')return false;
    const known=['/api/arcade/create','/api/arcade/join','/api/arcade/start','/api/arcade/restart','/api/arcade/leave','/api/arcade/heartbeat','/api/arcade/input'];
    if(!known.includes(url.pathname))return false;
    const cmd=await readJson(req);
    switch(url.pathname){
      case '/api/arcade/create':{
        if(!exactKeys(cmd,['game'])||typeof cmd.game!=='string')throw new Error('invalid_payload');
        const {match,generation}=arcade.create(cmd.game,actor);
        json(res,200,{generation,...payload(match,actor)});return true;
      }
      case '/api/arcade/join':{
        if(!exactKeys(cmd,['matchId'])||typeof cmd.matchId!=='string'||!MATCH_ID.test(cmd.matchId))throw new Error('invalid_payload');
        const match=arcade.get(cmd.matchId);
        const generation=match.join(actor);
        json(res,200,{generation,...payload(match,actor)});return true;
      }
      case '/api/arcade/input':{
        memberCmd(cmd,['sequence','input']);
        const match=arcade.get(cmd.matchId);
        match.input(actor,cmd.generation,cmd.sequence,cmd.input);
        // Inputs are acknowledged without a snapshot; state arrives on the stream.
        json(res,200,{ok:true,version:match.version});return true;
      }
      default:{
        memberCmd(cmd);
        const match=arcade.get(cmd.matchId);
        const op=url.pathname.slice('/api/arcade/'.length);
        if(op==='start')match.start(actor,cmd.generation);
        else if(op==='restart')match.restart(actor,cmd.generation);
        else if(op==='leave')match.leave(actor,cmd.generation);
        else match.heartbeat(actor,cmd.generation);
        json(res,200,payload(match,actor));return true;
      }
    }
  }
  return {
    handle,
    get size(){return arcade.size;},
    close(){clearInterval(ticker);for(const set of streams.values())for(const res of set)if(!res.writableEnded)res.end();streams.clear();},
  };
}
