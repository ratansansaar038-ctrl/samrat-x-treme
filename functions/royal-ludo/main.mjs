import {randomInt} from 'node:crypto';
import {newGame,legal,advance,applyRoll,applyMove} from './engine.mjs';
const alphabet='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const TURN_MS=30000, ROOM_TTL_MS=24*60*60*1000;
const roomPattern=/^[A-HJ-NP-Z2-9]{6}$/;
const fault=(status,message)=>Object.assign(new Error(message),{status});
function code(){return Array.from({length:6},()=>alphabet[randomInt(alphabet.length)]).join('')}
function publicRoom(s,uid){
 const me=s.seats.indexOf(uid);
 return {room:s.room,rev:s.rev,status:s.status,mode:s.mode,count:s.count,joined:s.seats.length,me,game:s.game,deadline:s.deadline,expires:s.expires,serverNow:Date.now(),notice:s.notice};
}
function nextVersion(s,notice){s.rev++;s.notice=notice;return s}
function expireTurn(s,now){
 if(s.status==='active'&&now>=s.deadline){advance(s.game);s.deadline=now+TURN_MS;nextVersion(s,'Turn timed out.');return true}
 return false
}
function start(s,now){s.status='active';s.game=newGame(s.mode,s.count,'local');s.game.opponent='online';s.deadline=now+TURN_MS}
function validateRoom(s,now){if(!s||s.expires<=now)throw fault(404,'Room not found or expired.')}
function requireMember(s,uid){if(!s.seats.includes(uid))throw fault(403,'Join this private room first.')}
function initialRoom(room,uid,mode,count,now){return {room,rev:0,status:'waiting',mode,count,seats:[uid],game:null,deadline:null,expires:now+ROOM_TTL_MS,notice:'Waiting for players.'}}
function transition(before,uid,body,now,rollDie=()=>randomInt(1,7)){
 const s=structuredClone(before);validateRoom(s,now);
 if(body.action==='join'){
  if(s.seats.includes(uid))return {s,changed:false};if(s.status!=='waiting'||s.seats.length>=s.count)throw fault(409,'Room is full or no longer waiting.');
  s.seats.push(uid);if(s.seats.length===s.count)start(s,now);nextVersion(s,s.status==='active'?'Match started.':'Player joined.');return {s,changed:true};
 }
 requireMember(s,uid);
 if(body.action==='get'){return {s,changed:expireTurn(s,now)}}
 if(!Number.isSafeInteger(body.rev)||body.rev!==s.rev)throw fault(409,'Match updated. Refresh before acting.');
 if(body.action==='leave'){
  if(s.status==='waiting'&&s.seats[0]!==uid){s.seats=s.seats.filter(x=>x!==uid);nextVersion(s,'Player left.');return {s,changed:true}}
  if(s.status==='waiting'||s.status==='active'){s.status='cancelled';s.deadline=null;nextVersion(s,'A player left the match.');return {s,changed:true}}
  return {s,changed:false}
 }
 if(s.status!=='active')throw fault(409,'Match is not active.');
 if(expireTurn(s,now))return {s,changed:true};
 if(s.seats[s.game.turn]!==uid)throw fault(403,'Wait for your turn.');
 if(body.action==='roll'){
   if(s.game.phase!=='roll')throw fault(409,'You have already rolled.');
   let d=rollDie();if(!applyRoll(s.game,d))throw fault(409,'Cannot roll now.');
   let notice='Rolled '+d+'.';
   if(!legal(s.game).length){notice=s.game.sixes>=3?'Three sixes · turn forfeited.':'Rolled '+d+' · no legal move.';advance(s.game)}
   s.deadline=now+TURN_MS;nextVersion(s,notice);return {s,changed:true};
 }
 if(body.action==='move'){
   if(!Number.isInteger(body.piece)||!legal(s.game).includes(body.piece)||s.game.phase!=='move')throw fault(400,'Illegal move.');
   const beforeTurn=s.game.turn, result=applyMove(s.game,body.piece);
   if(!result)throw fault(400,'Illegal move.');
   let notice=result.captures?'Captured '+result.captures+' piece(s).':result.dest===56?'Piece reached the throne.':s.game.turn===beforeTurn?'Extra roll!':'Piece moved.';
   if(s.game.winner!==null){s.status='finished';s.deadline=null;notice='Match finished.'}else s.deadline=now+TURN_MS;
   nextVersion(s,notice);return {s,changed:true};
 }
 throw fault(400,'Unknown action.');
}
function storeFor(endpoint,project,key,db,collection){
 const base='/databases/'+encodeURIComponent(db)+'/collections/'+encodeURIComponent(collection)+'/documents';
 async function call(path,method='GET',body){
  const res=await fetch(endpoint+path,{method,headers:{'X-Appwrite-Project':project,'X-Appwrite-Key':key,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(6000)});
  if(!res.ok)throw fault(res.status,'Storage request failed.');
  return res.json()
 }
 return {
  async latest(room){const q=new URLSearchParams();q.append('queries[]',JSON.stringify({method:'equal',attribute:'room',values:[room]}));q.append('queries[]',JSON.stringify({method:'orderDesc',attribute:'rev'}));q.append('queries[]',JSON.stringify({method:'limit',values:[1]}));const result=await call(base+'?'+q);return result.documents?.length?JSON.parse(result.documents[0].state):null},
  async append(s){const docId=s.room+'-'+s.rev.toString(36);await call(base,'POST',{documentId:docId,data:{room:s.room,rev:s.rev,state:JSON.stringify(s)},permissions:[]});return s}
 }
}
async function processAction(store,uid,body,now=Date.now(),rollDie){
 if(!uid)throw fault(401,'Sign in to Samrat first.');
 if(body.action==='create'){
  if(!['classic','blitz'].includes(body.mode)||![2,4].includes(body.count))throw fault(400,'Choose a valid game mode and player count.');
  for(let tries=0;tries<3;tries++){const s=initialRoom(code(),uid,body.mode,body.count,now);try{await store.append(s);return publicRoom(s,uid)}catch(e){if(e.status!==409)throw e}}
  throw fault(503,'Could not allocate a room. Try later.');
 }
 if(!['join','get','roll','move','leave'].includes(body.action))throw fault(400,'Unknown action.');
 const room=String(body.room||'').toUpperCase().trim();if(!roomPattern.test(room))throw fault(400,'Enter a valid six-character room code.');
 const before=await store.latest(room);validateRoom(before,now);
 const {s,changed}=transition(before,uid,body,now,rollDie);
 if(changed){try{await store.append(s)}catch(e){if(e.status!==409)throw e;const newer=await store.latest(room);validateRoom(newer,now);if(!newer.seats.includes(uid))throw fault(409,'Room changed. Try joining again.');return publicRoom(newer,uid)}}
 return publicRoom(s,uid);
}
export default async function handler({req,res,error}){
 try{
  if(req.method!=='POST')return res.json({ok:false,error:'Use POST.'},405);
  const endpoint=(process.env.APPWRITE_FUNCTION_API_ENDPOINT||'https://sgp.cloud.appwrite.io/v1').replace(/\/$/,'');
  const project=process.env.APPWRITE_FUNCTION_PROJECT_ID||'6a7f2add0011a7bfc21a';
  const key=req.headers['x-appwrite-key'],jwt=req.headers['x-appwrite-user-jwt'],uid=req.headers['x-appwrite-user-id'];
  if(!jwt||!uid)return res.json({ok:false,error:'Sign in with your existing Samrat account.'},401);
  if(!key)throw fault(503,'Online room service is not configured.');
  const auth=await fetch(endpoint+'/account',{headers:{'X-Appwrite-Project':project,'X-Appwrite-JWT':jwt},signal:AbortSignal.timeout(6000)});
  if(!auth.ok)return res.json({ok:false,error:'Sign in again.'},401);
  const account=await auth.json();if(account.$id!==uid)return res.json({ok:false,error:'Invalid session.'},401);
  const body=typeof req.body==='object'&&req.body?req.body:JSON.parse(req.bodyText||req.body||'{}');
  if(!body||Array.isArray(body)||typeof body!=='object')throw fault(400,'Invalid request.');
  const store=storeFor(endpoint,project,key,process.env.LUDO_DATABASE_ID||'6a7f2d1d0035d9815939',process.env.LUDO_COLLECTION_ID||'royal_ludo_events');
  const room=await processAction(store,uid,body);
  return res.json({ok:true,room},200)
 }catch(e){const status=e.status||500;if(status>=500){error?.('Royal Ludo service error (no credentials or player data logged).');return res.json({ok:false,error:'Online room service is temporarily unavailable.'},503)}return res.json({ok:false,error:e.message},status)}
}
export {transition,processAction,initialRoom,storeFor,TURN_MS};
