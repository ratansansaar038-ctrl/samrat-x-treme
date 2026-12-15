import {createHash,randomBytes,randomInt} from "node:crypto";
import {newGame,advance,humanMove,abandon,publicView,rewardFor,outcomeFor} from "./rummy-engine.js";

const DB="6a7f2d1d0035d9815939",TABLE="rummy_games",PROFILE="user_profiles";
const ENDPOINT="https://sgp.cloud.appwrite.io/v1",PROJECT="6a7f2add0011a7bfc21a";
const hash=s=>createHash("sha256").update(s).digest("hex").slice(0,30);
const gameRowId=user=>"rg_"+hash(user);
const weekRowId=(user,week)=>"rw_"+hash(user+"|"+week);
const eq=(attribute,value)=>({method:"equal",attribute,values:[value]});
const lim=n=>({method:"limit",values:[n]});
function path(table,id=null,queries=[]){
  const qs=new URLSearchParams();for(const q of queries)qs.append("queries[]",JSON.stringify(q));
  return "/tablesdb/"+DB+"/tables/"+table+"/rows"+(id?"/"+encodeURIComponent(id):"")+(qs.size?"?"+qs:"");
}
function op(action,table,rowId,data){return {action,databaseId:DB,tableId:table,rowId,data};}
async function request(method,url,key,data){
  const res=await fetch(ENDPOINT+url,{method,headers:{"X-Appwrite-Project":PROJECT,"X-Appwrite-Key":key,"Content-Type":"application/json"},body:data===undefined?undefined:JSON.stringify(data),signal:AbortSignal.timeout(12000)});
  const parsed=await res.json().catch(()=>({}));
  if(!res.ok){const err=Error(parsed.message||"Database operation failed");err.status=res.status;throw err;}
  return parsed;
}
async function row(table,id,key){try{return await request("GET",path(table,id),key);}catch(e){if(e.status===404)return null;throw e;}}
async function profile(user,key){
  const d=await request("GET",path(PROFILE,null,[eq("userId",user),lim(2)]),key);
  if(d.rows?.length!==1||!Number.isSafeInteger(d.rows[0].wallet)||d.rows[0].wallet<0){const e=Error("Create your existing Samrat player wallet first.");e.status=403;throw e;}
  return d.rows[0];
}
async function transact(key,operations){
  const tx=await request("POST","/tablesdb/transactions",key,{});
  try{
    await request("POST","/tablesdb/transactions/"+tx.$id+"/operations",key,{operations});
    await request("PATCH","/tablesdb/transactions/"+tx.$id,key,{commit:true});
  }catch(e){
    try{await request("PATCH","/tablesdb/transactions/"+tx.$id,key,{rollback:true});}catch{}
    throw e;
  }
}
export function weekKey(now){
  const local=new Date(now+19800000);
  local.setUTCHours(0,0,0,0);local.setUTCDate(local.getUTCDate()-(local.getUTCDay()+6)%7);
  return local.toISOString().slice(0,10);
}
function makeData(user,state,version=1){return {kind:"game",userId:user,state:JSON.stringify(state),version,weekKey:"none",rankScore:0};}
function parseGame(r,user){
  if(!r)return null;
  if(r.kind!=="game"||r.userId!==user||!Number.isSafeInteger(r.version)||r.version<1)throw Error("Private game record invalid");
  return JSON.parse(r.state);
}
function response(s,r,now,message=""){return {ok:true,capabilities:{fourBots:true,seatProfiles:true},game:publicView(s,now),version:r?.version||0,message};}
async function weeklyOps(user,s,key,p=0){
  if(outcomeFor(s,p)!=="win")return [];
  const week=weekKey(s.finishedAt),id=weekRowId(user,week),old=await row(TABLE,id,key);
  const current=old?JSON.parse(old.state):{wins:0,bestBank:0,badge:false};
  if(old&&(old.userId!==user||old.kind!=="weekly"||old.weekKey!==week))throw Error("Invalid weekly record");
  const next={wins:current.wins+1,bestBank:Math.max(current.bestBank,s.banks[p]),badge:current.badge||s.banks[p]>=30000};
  const rankScore=next.wins*120001+next.bestBank;
  if(!Number.isSafeInteger(rankScore))throw Error("Weekly score limit");
  const data={state:JSON.stringify(next),rankScore};
  return old?casUpdate(old,data):[op("create",TABLE,id,{...data,kind:"weekly",userId:user,version:1,weekKey:week})];
}
async function persist(user,r,s,previousStatus,key){
  // Monotonic version increment with a max of expected+1 is a CAS guard.
  // A concurrent/replayed move cannot commit another transition or reward.
  const operations=[
    op("increment",TABLE,r.$id,{column:"version",value:1,max:r.version+1}),
    op("update",TABLE,r.$id,{state:JSON.stringify(s)})
  ];
  if(previousStatus==="active"&&s.status==="finished"){
    const reward=rewardFor(s);
    if(reward){const p=await profile(user,key);operations.push(op("increment",PROFILE,p.$id,{column:"wallet",value:reward,max:900000000}));}
    operations.push(...await weeklyOps(user,s,key));
  }
  await transact(key,operations);
  return {...r,version:r.version+1,state:JSON.stringify(s)};
}
async function leaderboard(user,key,now){
  const week=weekKey(now),data=await request("GET",path(TABLE,null,[eq("weekKey",week),{method:"orderDesc",attribute:"rankScore"},lim(20)]),key);
  const entries=[];
  for(const r of data.rows||[]){
    if(r.kind!=="weekly"||r.weekKey!==week)continue;
    const s=JSON.parse(r.state);
    if(!Number.isSafeInteger(s.wins)||s.wins<1||!Number.isSafeInteger(s.bestBank)||s.bestBank<15000||s.bestBank>120000)continue;
    entries.push({rank:entries.length+1,isYou:r.userId===user,wins:s.wins,bestBank:s.bestBank,badge:s.badge===true});
  }
  return {ok:true,week,entries};
}

const ROOM_COUNT=1000,MAX_SEATS=5,WAIT_LIMIT=300000,SIGNAL_TABLE="rummy_signals";
const slotId=n=>"rt_"+String(n).padStart(4,"0");
const memberId=user=>"rp_"+hash(user);
const matchData=(kind,user,state,rankScore=0)=>({kind,userId:user,state:JSON.stringify(state),version:1,weekKey:"none",rankScore});
function casUpdate(r,data){
  return [op("increment",TABLE,r.$id,{column:"version",value:1,max:r.version+1}),op("update",TABLE,r.$id,data)];
}
function slotNumber(v){return Number.isSafeInteger(v)&&v>=1&&v<=ROOM_COUNT?v:null;}
async function getMembership(user,key){
  const member=await row(TABLE,memberId(user),key);
  if(!member)return {member:null,match:null,state:null};
  if(member.kind!=="mp_member"||member.userId!==user)throw Error("Membership invalid");
  const pointer=JSON.parse(member.state);
  if(!pointer.matchId)return {member,match:null,state:null};
  const match=await row(TABLE,pointer.matchId,key);
  if(!match||match.kind!=="mp_match")return {member,match:null,state:null};
  const state=JSON.parse(match.state);
  if(!state.players.includes(user))throw Error("Membership invalid");
  return {member,match,state};
}
function safeSeatDetails(b,profileRow){
  const avatar=Number.isInteger(b.avatar)&&b.avatar>=0&&b.avatar<12?b.avatar:0;
  const raw=profileRow?.displayName||profileRow?.name||b.displayName||"";
  const displayName=typeof raw==="string"?raw.replace(/[\u0000-\u001f\u007f]/g,"").trim().slice(0,24):"";
  return {avatar,displayName};
}
function mpView(user,match,state,now,message=""){
  if(!state)return {ok:true,room:null,game:null,version:0,message};
  const p=state.players.indexOf(user);if(p<0)throw Error("Not a room participant");
  const details=state.players.map((_,i)=>({number:i+1,displayName:state.playerDetails?.[i]?.displayName||"Player "+(i+1),avatar:state.playerDetails?.[i]?.avatar??i%12}));
  const game=state.game?publicView(state.game,now,p):null;
  if(game)game.seats=game.seats.map(seat=>({...seat,...details[seat.number-1]}));
  return {ok:true,room:{number:state.slot,status:state.status,players:state.players.length,maxPlayers:MAX_SEATS,seat:p+1,seats:details,canStart:state.status==="waiting"&&p===0&&state.players.length>=2,private:state.private===true,code:state.private?state.code:null,expiresAt:state.status==="waiting"?state.createdAt+WAIT_LIMIT:null,matchId:match.$id},game,version:match.version,message};
}
async function saveRoom(match,state,previous,key){
  const operations=[...casUpdate(match,{state:JSON.stringify(state)}),op("update",SIGNAL_TABLE,match.$id,{revision:match.version+1})];
  if(state.status==="finished"&&previous!=="finished"){
    const slot=await row(TABLE,slotId(state.slot),key);
    if(slot&&JSON.parse(slot.state).matchId===match.$id)operations.push(...casUpdate(slot,{kind:"slot_free",state:JSON.stringify({matchId:null})}));
    if(state.game?.status==="finished"){
      for(let p=0;p<state.players.length;p++){
        const vc=rewardFor(state.game,p);
        if(vc){const profileRow=await profile(state.players[p],key);operations.push(op("increment",PROFILE,profileRow.$id,{column:"wallet",value:vc,max:900000000}));}
        operations.push(...await weeklyOps(state.players[p],state.game,key,p));
      }
    }
  }
  await transact(key,operations);
  return {...match,version:match.version+1,state:JSON.stringify(state)};
}
async function syncRoom(match,state,key,now){
  if(!state||state.status==="finished")return {match,state};
  const previous=state.status;
  let changed=false;
  if(state.status==="waiting"&&now>=state.createdAt+WAIT_LIMIT){state.status="finished";changed=true;}
  if(state.status==="active"&&advance(state.game,now)){
    if(state.game.status==="finished")state.status="finished";
    changed=true;
  }
  if(changed)match=await saveRoom(match,state,previous,key);
  return {match,state};
}
async function currentRoom(user,key,now){
  const data=await getMembership(user,key);
  if(!data.match)return data;
  const fresh=await syncRoom(data.match,data.state,key,now);
  return {...data,...fresh};
}
function memberOps(user,member,matchId){
  const data={state:JSON.stringify({matchId})};
  return member?casUpdate(member,data):[op("create",TABLE,memberId(user),matchData("mp_member",user,{matchId}))];
}
async function roomJoin(user,b,key,now,membership){
  const n=slotNumber(b.slot);
  if(!n)return {ok:false,error:"Table number must be 1–1000."};
  let slot=await row(TABLE,slotId(n),key);
  if(slot&&slot.kind!=="slot_free"){
    const pointer=JSON.parse(slot.state);
    if(!pointer.matchId)throw Error("Slot pointer invalid");
    const existing=await row(TABLE,pointer.matchId,key);
    if(!existing||existing.kind!=="mp_match")throw Error("Room record missing");
    let {match,state}=await syncRoom(existing,JSON.parse(existing.state),key,now);
    if(state.status!=="finished"){
      if(state.players.includes(user))return mpView(user,match,state,now);
      if(state.status!=="waiting"||state.players.length>=MAX_SEATS)return {ok:false,error:"Table is full. Choose another."};
      if(state.private&&(typeof b.code!=="string"||b.code.trim().toUpperCase()!==state.code))return {ok:false,error:"Enter the private table code."};
      if(b.private===true)return {ok:false,error:"Table already occupied."};
      // Existing slot + match + user membership are joined atomically.
      const playerProfile=await profile(user,key);
      state.playerDetails=state.players.map((_,i)=>state.playerDetails?.[i]||{avatar:i%12,displayName:''});
      state.players.push(user);state.playerDetails.push(safeSeatDetails(b,playerProfile));
      const ops=[...memberOps(user,membership.member,match.$id)];
      if(state.players.length===MAX_SEATS){
        state.status="active";state.game=newGame(match.$id,"easy",now,randomInt,"human",state.players.length);
        ops.push(...casUpdate(slot,{kind:"slot_active"}));
      }
      await transact(key,[...casUpdate(match,{state:JSON.stringify(state)}),...ops,op("update",SIGNAL_TABLE,match.$id,{revision:match.version+1})]);
      return mpView(user,{...match,version:match.version+1},state,Date.now());
    }
    slot=await row(TABLE,slotId(n),key);
  }
  if(b.joinOnly)return {ok:false,error:"Waiting room is no longer available."};
  if(slot&&slot.kind!=="slot_free")return {ok:false,error:"Choose another table."};
  const playerProfile=await profile(user,key);
  const id="rm_"+randomBytes(15).toString("hex"),state={slot:n,status:"waiting",players:[user],playerDetails:[safeSeatDetails(b,playerProfile)],createdAt:now,private:b.private===true,code:b.private===true?randomBytes(4).toString("hex").toUpperCase():null,game:null};
  const pointer={matchId:id},slotData={kind:state.private?"slot_private":"slot_waiting",state:JSON.stringify(pointer)};
  const ops=[op("create",TABLE,id,matchData("mp_match",user,state)),op("create",SIGNAL_TABLE,id,{revision:1}),...(slot?casUpdate(slot,slotData):[op("create",TABLE,slotId(n),matchData(slotData.kind,user,pointer,n))]),...memberOps(user,membership.member,id)];
  await transact(key,ops);
  return mpView(user,{$id:id,version:1},state,now);
}
async function mpAction(user,b,key,now){
  if(b.action==="mp_lobby"){
    const data=await request("GET",path(TABLE,null,[eq("kind","slot_waiting"),lim(20)]),key);
    return {ok:true,capacity:ROOM_COUNT,waiting:(data.rows||[]).filter(r=>r.kind==="slot_waiting"&&slotNumber(r.rankScore)&&Date.parse(r.$updatedAt)+WAIT_LIMIT>now).map(r=>r.rankScore)};
  }
  const current=await currentRoom(user,key,now);
  if(b.action==="mp_state")return mpView(user,current.match,current.state,now);
  if(b.action==="mp_join"||b.action==="mp_quick"){
    if(current.state&&current.state.status!=="finished")return mpView(user,current.match,current.state,now,"Resume your current room.");
    if(b.action==="mp_join")return roomJoin(user,b,key,now,current);
    const waiting=await request("GET",path(TABLE,null,[eq("kind","slot_waiting"),lim(20)]),key);
    for(const candidate of waiting.rows||[]){
      if(candidate.kind!=="slot_waiting"||!slotNumber(candidate.rankScore)||Date.parse(candidate.$updatedAt)+WAIT_LIMIT<=now)continue;
      try{const r=await roomJoin(user,{slot:candidate.rankScore,joinOnly:true,avatar:b.avatar,displayName:b.displayName},key,now,current);if(r.ok)return r;}catch(e){if(e.status!==409)throw e;const latest=await currentRoom(user,key,now);if(latest.state&&latest.state.status!=="finished")return mpView(user,latest.match,latest.state,now);}
    }
    for(let i=0;i<8;i++){
      try{const r=await roomJoin(user,{slot:randomInt(1,ROOM_COUNT+1),avatar:b.avatar,displayName:b.displayName},key,now,current);if(r.ok)return r;}catch(e){if(e.status!==409)throw e;const latest=await currentRoom(user,key,now);if(latest.state&&latest.state.status!=="finished")return mpView(user,latest.match,latest.state,now);}
    }
    return {ok:false,error:"No room found immediately. Pick a numbered table or try again."};
  }
  const {match,state}=current;
  if(!state||state.status==="finished")return mpView(user,match,state,now,"No active room.");
  if(b.version!==match.version||b.matchId!==match.$id)return mpView(user,match,state,now,"Room updated. Please try again.");
  const previous=state.status;
  if(b.action==="mp_start"){
    if(state.status!=="waiting"||state.players[0]!==user||state.players.length<2)return mpView(user,match,state,now,"Host can start with 2–5 players.");
    const slot=await row(TABLE,slotId(state.slot),key);
    if(!slot||JSON.parse(slot.state).matchId!==match.$id)throw Error("Room expired");
    state.status="active";state.game=newGame(match.$id,"easy",now,randomInt,"human",state.players.length);
    await transact(key,[...casUpdate(match,{state:JSON.stringify(state)}),...casUpdate(slot,{kind:"slot_active"}),op("update",SIGNAL_TABLE,match.$id,{revision:match.version+1})]);
    return mpView(user,{...match,version:match.version+1},state,Date.now());
  }
  if(b.action==="mp_leave"){
    if(state.status==="waiting"&&state.players.length>1){
      const keep=state.players.map((id,i)=>({id,detail:state.playerDetails?.[i]})).filter(x=>x.id!==user);
      state.players=keep.map(x=>x.id);state.playerDetails=keep.map(x=>x.detail||{avatar:0,displayName:''});
      await transact(key,[...casUpdate(match,{state:JSON.stringify(state)}),...memberOps(user,current.member,null),op("update",SIGNAL_TABLE,match.$id,{revision:match.version+1})]);
      return mpView(user,null,null,Date.now(),"Left the table.");
    }
    if(state.game)abandon(state.game,now);
    state.status="finished";
  }else{
    if(state.status!=="active")return mpView(user,match,state,now,"Waiting for host or all five players.");
    try{humanMove(state.game,b.action.slice(3),b,now,randomInt,state.players.indexOf(user));}
    catch(e){return {...mpView(user,match,JSON.parse(match.state),now),moveError:e.message};}
    if(state.game.status==="finished")state.status="finished";
  }
  const next=await saveRoom(match,state,previous,key);
  return mpView(user,next,state,Date.now());
}

const validActions=new Set(["state","start","draw","discard","declare","abandon","leaderboard","mp_lobby","mp_state","mp_start","mp_join","mp_quick","mp_draw","mp_discard","mp_declare","mp_leave"]);
export default async ({req,res,error})=>{
  const send=(status,data)=>res.json(data,status);
  if(req.method!=="POST")return send(405,{ok:false,error:"POST only"});
  const user=req.headers["x-appwrite-user-id"];
  if(typeof user!=="string"||!user)return send(401,{ok:false,error:"Sign in with your Samrat account."});
  const key=req.headers["x-appwrite-key"]||process.env.APPWRITE_API_KEY;
  if(!key)return send(503,{ok:false,error:"Rummy server setup pending."});
  let b;
  try{b=typeof req.body==="string"?JSON.parse(req.body):req.body;if(!b||!validActions.has(b.action))throw Error();}catch{return send(400,{ok:false,error:"Invalid action."});}
  try{
    const now=Date.now();
    if(b.action==="leaderboard")return send(200,await leaderboard(user,key,now));
    if(b.action.startsWith("mp_")){const result=await mpAction(user,b,key,now);return send(result.ok?200:409,result);}
    let r=await row(TABLE,gameRowId(user),key),s=parseGame(r,user);
    if(s&&s.status==="active"){
      const previous=s.status;
      if(advance(s,now)){
        r=await persist(user,r,s,previous,key);
        return send(200,response(s,r,Date.now(),b.action==="state"?"":"Turn updated. Review the current game."));
      }
    }
    if(b.action==="state")return send(200,response(s,r,now));
    if(b.version!==(r?.version||0)||(s&&b.matchId!==s.id))return send(200,response(s,r,now,"Game updated. Please try again."));
    if(b.action==="start"){
      if(s?.status==="active")return send(200,response(s,r,now,"Resume your existing game."));
      await profile(user,key);
      const playerCount=b.playerCount===undefined?2:b.playerCount;
      if(![2,5].includes(playerCount))return send(400,{ok:false,error:"Choose 1 or 4 practice bots."});
      const next=newGame(randomBytes(16).toString("hex"),b.level,now,randomInt,"bot",playerCount);
      if(!r){
        r=await request("POST",path(TABLE),key,{rowId:gameRowId(user),data:makeData(user,next),permissions:[]});
      }else r=await persist(user,r,next,s.status,key);
      return send(200,response(next,r,Date.now()));
    }
    if(!s||s.status!=="active")return send(200,response(s,r,now,"Start a new game first."));
    const previous=s.status;
    try{
      if(b.action==="abandon")abandon(s,now);
      else humanMove(s,b.action,b,now);
    }catch(e){return send(200,{...response(parseGame(r,user),r,now),moveError:e.message});}
    r=await persist(user,r,s,previous,key);
    return send(200,response(s,r,Date.now()));
  }catch(e){
    error("Rummy: "+e.message);
    if(e.status===409){
      try{if(b.action.startsWith("mp_")){const v=await getMembership(user,key);return send(200,mpView(user,v.match,v.state,Date.now(),"Room synced. Try again."));}const r=await row(TABLE,gameRowId(user),key);return send(200,response(parseGame(r,user),r,Date.now(),"Game synced. Try your next move."));}catch{}
    }
    return send(e.status===403?403:503,{ok:false,error:e.status===403?"Your Samrat player profile is required.":"Rummy server temporarily unavailable. Reconnect to resume; do not create another account."});
  }
};
