import {createHash,randomBytes} from "node:crypto";
import {newGame,advance,humanMove,abandon,publicView,rewardFor} from "./engine.js";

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
function makeData(user,state,version=1){return {kind:"game",userId:user,state:JSON.stringify(state),version,weekKey:"",rankScore:0};}
function parseGame(r,user){
  if(!r)return null;
  if(r.kind!=="game"||r.userId!==user||!Number.isSafeInteger(r.version)||r.version<1)throw Error("Private game record invalid");
  return JSON.parse(r.state);
}
function response(s,r,now,message=""){return {ok:true,game:publicView(s,now),version:r?.version||0,message};}
async function weeklyOps(user,s,key){
  if(s.outcome!=="win")return [];
  const week=weekKey(s.finishedAt),id=weekRowId(user,week),old=await row(TABLE,id,key);
  const current=old?JSON.parse(old.state):{wins:0,bestBank:0,badge:false};
  if(old&&(old.userId!==user||old.kind!=="weekly"||old.weekKey!==week))throw Error("Invalid weekly record");
  const next={wins:current.wins+1,bestBank:Math.max(current.bestBank,s.banks[0]),badge:current.badge||s.banks[0]>=30000};
  const rankScore=next.wins*120001+next.bestBank;
  if(!Number.isSafeInteger(rankScore))throw Error("Weekly score limit");
  const data={state:JSON.stringify(next),rankScore};
  return [old?op("update",TABLE,id,data):op("create",TABLE,id,{...data,kind:"weekly",userId:user,version:1,weekKey:week})];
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
const validActions=new Set(["state","start","draw","discard","declare","abandon","leaderboard"]);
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
      const next=newGame(randomBytes(16).toString("hex"),b.level,now);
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
      try{const r=await row(TABLE,gameRowId(user),key);return send(200,response(parseGame(r,user),r,Date.now(),"Game synced. Try your next move."));}catch{}
    }
    return send(e.status===403?403:503,{ok:false,error:e.status===403?"Your Samrat player profile is required.":"Rummy server temporarily unavailable. Reconnect to resume; do not create another account."});
  }
};
