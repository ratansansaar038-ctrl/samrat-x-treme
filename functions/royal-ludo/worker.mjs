import { randomInt } from 'node:crypto';
import { DurableObject } from 'cloudflare:workers';
import { initialRoom, transition } from './main.mjs';
const PROJECT='6a7f2add0011a7bfc21a';
const ORIGINS=new Set(['https://samratxtreme.online','https://www.samratxtreme.online']);
const ROOM=/^[A-HJ-NP-Z2-9]{6}$/;
const ALPHABET='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const quickActions=new Set(['quick-find','quick-cancel']);
const actions=new Set(['create','join','get','roll','move','leave',...quickActions]);
const QUEUE_TTL=25000, ASSIGN_TTL=120000, MAX_WAITING=256;
const error=(status,message)=>Object.assign(new Error(message),{status});
function makeCode(){return Array.from({length:6},()=>ALPHABET[randomInt(ALPHABET.length)]).join('')}
function snapshot(s,uid){return {room:s.room,rev:s.rev,status:s.status,mode:s.mode,count:s.count,joined:s.seats.length,me:s.seats.indexOf(uid),game:s.game,deadline:s.deadline,expires:s.expires,serverNow:Date.now(),notice:s.notice}}
function reply(value,status=200,headers={}){return Response.json(value,{status,headers:{'Cache-Control':'no-store',...headers}})}
function fail(e,headers={}){const status=e.status||500;return reply({ok:false,error:status>=500?'Online room service temporarily unavailable.':e.message},status>=500?503:status,headers)}
export class RoyalRoom extends DurableObject{
 constructor(ctx,env){super(ctx,env);this.storage=ctx.storage;this.env=env;this.queueLock=Promise.resolve();}
 async fetch(req){
  try{
   const {uid,body}=await req.json();
   if(new URL(req.url).pathname==='/quick'){
    const task=this.queueLock.then(()=>this.quick(uid,body));
    this.queueLock=task.catch(()=>{});
    return await task;
   }
   const now=Date.now();
   const result=await this.storage.transaction(async txn=>{
    const prior=await txn.get('state');
    let s,changed;
    if(body.action==='create'||body.action==='quick-create'){
     const quick=body.action==='quick-create';
     if(prior){
      if(quick&&prior.quickId===body.quickId&&JSON.stringify(prior.seats)===JSON.stringify(body.seats))return {s:prior,created:true};
      throw error(409,'Room code collision.');
     }
     s=initialRoom(body.room,uid,body.mode,body.count,now);changed=true;
     if(quick){
      if(body.seats.length!==body.count||new Set(body.seats).size!==body.count||body.seats[0]!==uid)throw error(400,'Invalid match.');
      for(const seat of body.seats.slice(1))s=transition(s,seat,{action:'join'},now).s;
      s.quickId=body.quickId;
     }
    }else{
     if(!prior||prior.expires<=now)throw error(404,'Room not found or expired.');
     ({s,changed}=transition(prior,uid,body,now));
    }
    if(changed)await txn.put('state',s);
    return {s,created:body.action==='create'||body.action==='quick-create'};
   });
   if(result.created)await this.storage.setAlarm(result.s.expires);
   return reply({ok:true,room:snapshot(result.s,uid)});
  }catch(e){return fail(e)}
 }
 async roomRequest(room,uid,body){
  return this.env.ROOMS.get(this.env.ROOMS.idFromName(room)).fetch('https://internal/room',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({uid,body:{...body,room}})});
 }
 async quick(uid,body){
  const now=Date.now();
  const q=await this.storage.get('queue')||{waiting:[],assigned:[],pending:null};
  q.waiting=q.waiting.filter(p=>p.until>now);
  q.assigned=q.assigned.filter(p=>p.until>now);
  const save=()=>this.storage.put('queue',q);
  // Persist the allocation before the cross-object call; idempotent quick-create recovers retries.
  if(q.pending){
   let ready=false;
   for(let attempt=0;attempt<3;attempt++){
    const p=q.pending;
    const res=await this.roomRequest(p.room,p.seats[0],{action:'quick-create',quickId:p.id,seats:p.seats,mode:p.mode,count:p.count});
    if(res.status===409){p.room=makeCode();await save();continue}
    if(!res.ok)throw error(503,'Matchmaking unavailable. Try again.');
    q.assigned.push(...p.seats.map(id=>({uid:id,room:p.room,until:Date.now()+ASSIGN_TTL})));
    q.pending=null;await save();ready=true;break;
   }
   if(!ready)throw error(503,'Matchmaking unavailable. Try again.');
  }
  const a=q.assigned.find(x=>x.uid===uid);
  if(a){
   const res=await this.roomRequest(a.room,uid,{action:'get'});
   if(res.ok){
    const data=await res.json();
    if(data.room.status==='active'){
     await save();return reply({ok:true,room:data.room});
    }
   }else if(res.status!==404&&res.status!==403)throw error(503,'Matchmaking unavailable. Try again.');
   q.assigned=q.assigned.filter(x=>x.uid!==uid);
  }
  const existing=q.waiting.find(x=>x.uid===uid);
  q.waiting=q.waiting.filter(x=>x.uid!==uid);
  if(body.action==='quick-cancel'){await save();return reply({ok:true,room:null})}
  if(q.waiting.length>=MAX_WAITING||q.assigned.length>=MAX_WAITING*2)throw error(429,'Matchmaking is busy. Try again shortly.');
  const same=existing&&existing.mode===body.mode&&existing.count===body.count;
  q.waiting.push({uid,mode:body.mode,count:body.count,since:same?existing.since:now,until:now+QUEUE_TTL});
  const candidates=q.waiting.filter(x=>x.mode===body.mode&&x.count===body.count).sort((a,b)=>a.since-b.since);
  if(candidates.length<body.count){await save();return reply({ok:true,room:null})}
  const seats=candidates.slice(0,body.count).map(x=>x.uid);
  q.waiting=q.waiting.filter(x=>!seats.includes(x.uid));
  q.pending={id:crypto.randomUUID(),room:makeCode(),mode:body.mode,count:body.count,seats};
  await save();
  // Finish on the same serialized request, including recovery if its response was lost.
  return this.quick(uid,body);
 }
 async alarm(){await this.storage.deleteAll()}
}
export default {
 async fetch(req,env){
  const origin=req.headers.get('Origin');
  const headers=origin&&ORIGINS.has(origin)?{'Access-Control-Allow-Origin':origin,'Access-Control-Allow-Methods':'POST, OPTIONS','Access-Control-Allow-Headers':'Content-Type, Authorization','Vary':'Origin'}:{};
  const path=new URL(req.url).pathname;
  if(req.method==='GET'&&path==='/health')return reply({ok:true,service:'royal-ludo-online',quickMatch:true},200,headers);
  if(origin&&!ORIGINS.has(origin))return reply({ok:false,error:'Origin not allowed.'},403);
  if(req.method==='OPTIONS')return new Response(null,{status:204,headers});
  if(req.method!=='POST'||path!=='/room')return reply({ok:false,error:'Unknown route.'},404,headers);
  try{
   const bearer=req.headers.get('Authorization')||'';
   if(!bearer.startsWith('Bearer ')||bearer.length>4500)throw error(401,'Sign in to Samrat first.');
   const auth=await fetch('https://sgp.cloud.appwrite.io/v1/account',{headers:{'X-Appwrite-Project':PROJECT,'X-Appwrite-JWT':bearer.slice(7)},signal:AbortSignal.timeout(6000)});
   if(!auth.ok)throw error(401,'Sign in again.');
   const uid=(await auth.json()).$id;
   if(typeof uid!=='string'||!uid)throw error(401,'Invalid session.');
   const raw=await req.text();if(raw.length>2048)throw error(413,'Request too large.');
   let body;try{body=JSON.parse(raw)}catch{throw error(400,'Invalid request.')}
   if(!body||Array.isArray(body)||typeof body!=='object'||!actions.has(body.action))throw error(400,'Unknown action.');
   if((body.action==='create'||body.action==='quick-find')&&(!['classic','blitz'].includes(body.mode)||![2,4].includes(body.count)))throw error(400,'Choose a valid game mode and player count.');
   if(quickActions.has(body.action)){
    const stub=env.ROOMS.get(env.ROOMS.idFromName('quick-match-v1'));
    const out=await stub.fetch('https://internal/quick',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({uid,body})});
    return reply(await out.json(),out.status,headers);
   }
   if(body.action!=='create'){body.room=String(body.room||'').toUpperCase().trim();if(!ROOM.test(body.room))throw error(400,'Enter a valid room code.')}
   for(let i=0;i<3;i++){
    if(body.action==='create')body.room=makeCode();
    const stub=env.ROOMS.get(env.ROOMS.idFromName(body.room));
    const out=await stub.fetch('https://internal/room',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({uid,body})});
    if(body.action==='create'&&out.status===409)continue;
    return reply(await out.json(),out.status,headers);
   }
   throw error(503,'Could not allocate a room.');
  }catch(e){return fail(e,headers)}
 }
};
