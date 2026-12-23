import { randomInt } from 'node:crypto';
import { DurableObject } from 'cloudflare:workers';
import { initialRoom, transition } from './main.mjs';
const PROJECT='6a7f2add0011a7bfc21a';
const ORIGINS=new Set(['https://samratxtreme.online','https://www.samratxtreme.online']);
const ROOM=/^[A-HJ-NP-Z2-9]{6}$/;
const ALPHABET='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const actions=new Set(['create','join','get','roll','move','leave']);
const error=(status,message)=>Object.assign(new Error(message),{status});
function makeCode(){return Array.from({length:6},()=>ALPHABET[randomInt(ALPHABET.length)]).join('')}
function snapshot(s,uid){return {room:s.room,rev:s.rev,status:s.status,mode:s.mode,count:s.count,joined:s.seats.length,me:s.seats.indexOf(uid),game:s.game,deadline:s.deadline,expires:s.expires,serverNow:Date.now(),notice:s.notice}}
function reply(value,status=200,headers={}){return Response.json(value,{status,headers:{'Cache-Control':'no-store',...headers}})}
function fail(e,headers={}){const status=e.status||500;return reply({ok:false,error:status>=500?'Online room service temporarily unavailable.':e.message},status>=500?503:status,headers)}
export class RoyalRoom extends DurableObject{
 constructor(ctx,env){super(ctx,env);this.storage=ctx.storage;}
 async fetch(req){
  try{
   const {uid,body}=await req.json();
   const now=Date.now();
   const result=await this.storage.transaction(async txn=>{
    const prior=await txn.get('state');
    let s,changed;
    if(body.action==='create'){
     if(prior)throw error(409,'Room code collision.');
     s=initialRoom(body.room,uid,body.mode,body.count,now);changed=true;
    }else{
     if(!prior||prior.expires<=now)throw error(404,'Room not found or expired.');
     ({s,changed}=transition(prior,uid,body,now));
    }
    if(changed)await txn.put('state',s);
    return {s,created:body.action==='create'};
   });
   if(result.created)await this.storage.setAlarm(result.s.expires);
   return reply({ok:true,room:snapshot(result.s,uid)});
  }catch(e){return fail(e)}
 }
 async alarm(){await this.storage.deleteAll()}
}
export default {
 async fetch(req,env){
  const origin=req.headers.get('Origin');
  const headers=origin&&ORIGINS.has(origin)?{'Access-Control-Allow-Origin':origin,'Access-Control-Allow-Methods':'POST, OPTIONS','Access-Control-Allow-Headers':'Content-Type, Authorization','Vary':'Origin'}:{};
  const path=new URL(req.url).pathname;
  if(req.method==='GET'&&path==='/health')return reply({ok:true,service:'royal-ludo-online'},200,headers);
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
   if(body.action==='create'&&(!['classic','blitz'].includes(body.mode)||![2,4].includes(body.count)))throw error(400,'Choose a valid game mode and player count.');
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
