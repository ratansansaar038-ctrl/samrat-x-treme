import {createHash,randomBytes,randomInt} from 'node:crypto';
import {createRound,act,advance,leaveRound,view,MAX_SEATS} from './teen-patti-engine.js';

// Use existing private game storage and public revision-only signals, with
// disjoint IDs. No wallet, Rummy game, reward, or player profile writes.
const DB='6a7f2d1d0035d9815939',TABLE='rummy_games',SIGNAL='rummy_signals';
const ENDPOINT='https://sgp.cloud.appwrite.io/v1',PROJECT='6a7f2add0011a7bfc21a';
const WAIT=300000,ROOMS=1000;
const keyId=u=>'tp_m_'+createHash('sha256').update(u).digest('hex').slice(0,28);
const tableId=n=>'tp_t_'+String(n).padStart(4,'0');
const route=(table,id='')=>'/tablesdb/'+DB+'/tables/'+table+'/rows'+(id?'/'+encodeURIComponent(id):'');
function fail(msg,status=400){const e=Error(msg);e.status=status;return e}
async function req(method,path,key,data){
 const r=await fetch(ENDPOINT+path,{method,headers:{'X-Appwrite-Project':PROJECT,'X-Appwrite-Key':key,'Content-Type':'application/json'},body:data===undefined?undefined:JSON.stringify(data),signal:AbortSignal.timeout(12000)});
 const d=await r.json().catch(()=>({}));if(!r.ok)throw fail(d.message||'Database unavailable',r.status);return d;
}
async function get(table,id,key){try{return await req('GET',route(table,id),key)}catch(e){if(e.status===404)return null;throw e}}
const op=(action,table,rowId,data)=>({action,databaseId:DB,tableId:table,rowId,data});
const data=(kind,user,state)=>({kind,userId:user,state:JSON.stringify(state),version:1,weekKey:'none',rankScore:0});
const cas=(r,state)=>[op('increment',TABLE,r.$id,{column:'version',value:1,max:r.version+1}),op('update',TABLE,r.$id,{state:JSON.stringify(state)})];
async function commit(key,operations){
 const t=await req('POST','/tablesdb/transactions',key,{});
 try{await req('POST','/tablesdb/transactions/'+t.$id+'/operations',key,{operations});await req('PATCH','/tablesdb/transactions/'+t.$id,key,{commit:true})}
 catch(e){try{await req('PATCH','/tablesdb/transactions/'+t.$id,key,{rollback:true})}catch{}throw e}
}
function readRoom(r){if(!r)return null;if(r.kind!=='mp_match'||!r.$id.startsWith('tp_t_'))throw fail('Table record invalid',500);return JSON.parse(r.state)}
function membership(r,user){if(!r)return null;if(r.kind!=='mp_member'||r.userId!==user)throw fail('Membership invalid',500);return JSON.parse(r.state)}
function memberOps(r,user,pointer){return r?cas(r,pointer):[op('create',TABLE,keyId(user),data('mp_member',user,pointer))]}
function seat(user,b){const name=String(b.name||'Player').replace(/[\x00-\x1f\x7f]/g,'').trim().slice(0,24)||'Player';return {id:user,name,avatar:Number.isInteger(b.avatar)&&b.avatar>=0&&b.avatar<12?b.avatar:0,bot:false}}
function expire(room,now){
 if(room.status==='waiting'&&now>=room.created+WAIT){room.status='finished';return true}
 if(room.status==='active'&&advance(room.round,now,randomInt)){if(room.round.status==='finished')room.status='finished';return true}
 return false
}
const start=(room,now)=>{room.round=createRound(room.id,room.seats,now,randomInt);room.status='active'};
async function save(key,r,room,extra=[]){
 const operations=[...cas(r,room),op('update',SIGNAL,r.$id,{revision:r.version+1}),...extra];
 await commit(key,operations);return {...r,version:r.version+1,state:JSON.stringify(room)}
}
async function current(user,key,now,sync=true){
 const member=await get(TABLE,keyId(user),key),p=membership(member,user);
 if(!p||p.table===null)return {member,r:null,room:null};
 let r=await get(TABLE,tableId(p.table),key),room=readRoom(r);
 if(!room||room.id!==p.id||!room.seats.some(s=>s.id===user))return {member,r:null,room:null};
 if(sync&&expire(room,now))r=await save(key,r,room);
 return {member,r,room}
}
function response(user,r,room,now,message=''){
 if(!room)return {ok:true,version:0,room:null,game:null,message,serverTime:now};
 const i=room.seats.findIndex(s=>s.id===user);
 if(i<0)throw fail('Not seated',403);
 return {ok:true,version:r.version,serverTime:now,message,room:{id:room.id,table:room.table,signal:r.$id,status:room.status,seat:i,private:room.private,code:room.private?room.code:null,canStart:i===0&&room.status==='waiting'&&room.seats.length>=2,expiresAt:room.created+WAIT,seats:room.seats.map(s=>({name:s.name,avatar:s.avatar}))},game:room.round?view(room.round,i,now):null}
}
async function join(user,b,key,now,c){
 if(c.room&&c.room.status!=='finished')return response(user,c.r,c.room,now,'Resume your current table.');
 const n=Number(b.table);if(!Number.isInteger(n)||n<1||n>ROOMS)throw fail('Choose table 1–1000.');
 let r=await get(TABLE,tableId(n),key),room=readRoom(r);
 if(room&&expire(room,now))r=await save(key,r,room);
 if(room&&room.status!=='finished'){
  if(room.seats.some(s=>s.id===user))throw fail('Already seated. Reconnect.',409);
  if(b.create===true)throw fail('Table occupied. Choose another.',400);
  if(room.status!=='waiting'||room.seats.length>=MAX_SEATS)throw fail('Table unavailable. Choose another.');
  if(room.private&&String(b.code||'').trim().toUpperCase()!==room.code)throw fail('Enter the correct private table code.');
  room.seats.push(seat(user,b));
  if(room.seats.length===MAX_SEATS)start(room,now);
  r=await save(key,r,room,memberOps(c.member,user,{table:n,id:room.id}));
 }else{
  if(b.joinOnly===true)throw fail('That table is no longer waiting.');
  room={id:randomBytes(15).toString('hex'),table:n,status:'waiting',created:now,private:b.private===true,code:b.private===true?randomBytes(4).toString('hex').toUpperCase():null,seats:[seat(user,b)],round:null};
  const extra=memberOps(c.member,user,{table:n,id:room.id});
  if(r)r=await save(key,r,room,extra);
  else{
   await commit(key,[op('create',TABLE,tableId(n),data('mp_match',user,room)),op('create',SIGNAL,tableId(n),{revision:1}),...extra]);
   r={$id:tableId(n),version:1}
  }
 }
 return response(user,r,room,Date.now())
}
const ACTIONS=new Set(['tp_state','tp_join','tp_start','tp_seen','tp_chaal','tp_pack','tp_show','tp_leave']);
export default async function handler({req:request,res,error}){
 const send=(status,d)=>res.json(d,status),user=request.headers['x-appwrite-user-id'],key=request.headers['x-appwrite-key']||process.env.APPWRITE_API_KEY;
 if(request.method!=='POST')return send(405,{ok:false,error:'POST only'});
 if(typeof user!=='string'||!user)return send(401,{ok:false,error:'Sign in with your Samrat account.'});
 if(!key)return send(503,{ok:false,error:'Multiplayer server setup pending.'});
 let b;try{b=typeof request.body==='string'?JSON.parse(request.body):request.body;if(!ACTIONS.has(b?.action))throw Error()}catch{return send(400,{ok:false,error:'Invalid Teen Patti action.'})}
 try{
  const now=Date.now(),c=await current(user,key,now),{member,room}=c;let {r}=c;
  if(b.action==='tp_state')return send(200,response(user,r,room,now));
  if(b.action==='tp_join')return send(200,await join(user,b,key,now,c));
  if(!room)return send(200,response(user,null,null,now,'No active table.'));
  if(b.matchId!==room.id)return send(200,response(user,r,room,now,'Table changed. Review current table.'));
  const i=room.seats.findIndex(s=>s.id===user);
  if(b.action==='tp_leave'){
   if(room.status==='waiting'){room.seats.splice(i,1);if(room.seats.length===0)room.status='finished'}
   if(room.status==='active'){leaveRound(room.round,i,now);if(room.round.status==='finished')room.status='finished'}
   await save(key,r,room,memberOps(member,user,{table:null,id:null}));
   return send(200,response(user,null,null,Date.now(),'Left the table.'));
  }
  if(b.version!==r.version)return send(200,response(user,r,room,now,'Table updated. Try the move again.'));
  if(b.action==='tp_start'){
   if(room.status!=='waiting'||i!==0||room.seats.length<2)throw fail('Host can start when at least two players are seated.');
   start(room,now);
  }else{
   if(room.status!=='active')throw fail('Wait for the round to begin.');
   try{act(room.round,i,b.action.slice(3),now)}catch(e){throw fail(e.message)}
   if(room.round.status==='finished')room.status='finished';
  }
  r=await save(key,r,room);return send(200,response(user,r,room,Date.now()));
 }catch(e){
  if(e.status===409){try{const c=await current(user,key,Date.now(),false);return send(200,response(user,c.r,c.room,Date.now(),'Table synced. Please retry.'))}catch{}}
  if(e.status===400||e.status===403)return send(e.status,{ok:false,error:e.message});
  error('Teen Patti: '+e.message);return send(503,{ok:false,error:'Multiplayer server unavailable. Reconnect or play practice.'});
 }
}
