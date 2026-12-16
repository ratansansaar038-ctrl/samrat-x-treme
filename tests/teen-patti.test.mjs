import assert from 'node:assert/strict';
import {randomInt} from 'node:crypto';
import {deck,rank,compare,createRound,act,advance,view,leaveRound} from '../teen-patti-engine.mjs';
import handler from '../functions/vc-approval/src/teen-patti-handler.js';
let count=0;
function check(a,b){assert.deepEqual(a,b);count++}
function throws(fn){assert.throws(fn);count++}
check(deck().length,52);check(new Set(deck()).size,52);
for(const [cards,score] of [
 [['S14','H14','D14'],[6,14]],[['S14','S13','S12'],[5,14]],[['H14','H3','H2'],[5,13.5]],[['H13','H12','H11'],[5,13]],
 [['S6','H5','C4'],[4,6]],[['S14','S9','S2'],[3,14,9,2]],[['S14','D14','C4'],[2,14,4]],[['S13','H8','C2'],[1,13,8,2]]
])check(rank(cards),score);
check(compare(rank(['S14','H3','C2']),rank(['S13','H12','C11'])),1);check(compare(rank(['S14','H9','D3']),rank(['D14','C9','H3'])),0);
throws(()=>rank(['S14','S14','C2']));throws(()=>rank(['X14','S2','H3']));
const people=Array.from({length:5},(_,i)=>({id:String(i),name:'P'+i,avatar:i}));
const g=createRound('id',people,1000,(a,b)=>a);check(new Set(g.players.flatMap(p=>p.hand)).size,15);
check(view(g,0,1000).players.every(p=>p.hand===null),true);
throws(()=>act(g,1,'seen',1001));act(g,0,'seen',1001);check(view(g,0,1001).players[0].hand.length,3);check(view(g,1,1001).players[0].hand,null);
throws(()=>act(g,0,'show',1002));act(g,0,'chaal',1002);check(g.turn,1);
act(g,1,'pack',1003);check(g.turn,2);advance(g,g.deadline,randomInt);check(g.players[2].folded,true);
leaveRound(g,3,1004);check(g.players[3].folded,true);act(g,4,'show',1005);check(g.status,'finished');check(view(g,4,1005).players[1].hand,null);check(view(g,4,1005).players[0].hand.length,3);
const tie=createRound('tie',people.slice(0,2),0,(a,b)=>a);tie.players[0].hand=['S14','H9','D3'];tie.players[1].hand=['D14','C9','H3'];act(tie,0,'show',1);check(tie.winners,[0,1]);
const rounds=createRound('laps',people.slice(0,2),0,(a,b)=>a);for(let i=0;i<6;i++)act(rounds,rounds.turn,'chaal',i+1);check(rounds.status,'finished');
for(let i=0;i<100;i++){const p=createRound('sim'+i,people.map((p,j)=>({...p,bot:j!==0})),0,randomInt);for(let t=0;p.status==='active'&&t<100;t++){if(p.turn===0)act(p,0,p.players[0].seen?'chaal':'seen',p.deadline-1);else advance(p,p.deadline,randomInt)}assert.equal(p.status,'finished');assert.ok(p.winners.length);assert.equal(new Set(p.players.flatMap(x=>x.hand)).size,15);count++}
// Mock only the existing Appwrite row/transaction interface. Verify room flows
// and that the server never writes anything except game and revision rows.
const tables=new Map([['rummy_games',new Map()],['rummy_signals',new Map()]]);
const txs=new Map();let txId=0;
function json(d,status=200){return new Response(JSON.stringify(d),{status,headers:{'Content-Type':'application/json'}})}
globalThis.fetch=async(url,opts)=>{
 const u=new URL(url),parts=u.pathname.split('/'),body=opts.body?JSON.parse(opts.body):null,method=opts.method;
 if(parts[3]==='transactions'){
  const id=parts[4];if(method==='POST'&&!id){const x=String(++txId);txs.set(x,[]);return json({$id:x})}
  if(parts[5]==='operations'){txs.set(id,body.operations);return json({})}
  if(body?.rollback){txs.delete(id);return json({})}
  if(body?.commit){const clones=new Map([...tables].map(([k,v])=>[k,new Map([...v].map(([a,b])=>[a,{...b}]))]));for(const o of txs.get(id)){const m=clones.get(o.tableId);assert.ok(m,'Unexpected table '+o.tableId);let row=m.get(o.rowId);if(o.action==='create'){if(row)return json({message:'Conflict'},409);m.set(o.rowId,{$id:o.rowId,...o.data})}else if(o.action==='increment'){if(!row||row.version+1>o.data.max)return json({message:'Conflict'},409);row.version++}else if(o.action==='update'){if(!row)return json({message:'Not found'},404);Object.assign(row,o.data)}else throw Error('Unknown op')};for(const [k,v] of clones)tables.set(k,v);txs.delete(id);return json({})}
 }
 if(parts[3]==='DATABASE'&&false)throw Error('unused');
 if(parts[4]==='tables'&&parts[6]==='rows'){const m=tables.get(parts[5]);assert.ok(m);const r=m.get(parts[7]);return r?json(r):json({message:'Not found'},404)}
 throw Error('Unexpected '+u.pathname);
};
async function call(user,action,extra={}){
 return handler({req:{method:'POST',headers:{'x-appwrite-user-id':user,'x-appwrite-key':'mock'},body:{action:'tp_'+action,name:user,...extra}},res:{json:(d,status)=>({d,status})},error:()=>{}})
}
const host=await call('host','join',{table:7,private:true,create:true});check(host.status,200);check(host.d.room.seats.length,1);check(host.d.game,null);
let r=await call('guest','join',{table:7,code:'wrong'});check(r.status,400);
r=await call('guest','join',{table:7,code:host.d.room.code});check(r.status,200);check(r.d.room.seats.length,2);
const other=await call('outsider','state');check(other.d.room,null);
const resumed=await call('host','join',{table:8});check(resumed.d.room.table,7);
r=await call('guest','start',{matchId:r.d.room.id,version:r.d.version});check(r.status,400);
const h=await call('host','state');r=await call('host','start',{version:h.d.version,matchId:h.d.room.id});check(r.status,200);check(r.d.game.status,'active');check(r.d.game.players.every(p=>p.hand===null),true);
const turnUser=r.d.game.turn===0?'host':'guest',otherUser=turnUser==='host'?'guest':'host';let x=await call(turnUser,'state');x=await call(turnUser,'seen',{matchId:x.d.room.id,version:x.d.version});check(x.status,200);check(x.d.game.players[x.d.game.seat].hand.length,3);
let y=await call(otherUser,'state');check(y.d.game.players[x.d.game.seat].hand,null);
x=await call(turnUser,'show',{matchId:x.d.room.id,version:x.d.version});check(x.d.game.status,'finished');
y=await call(otherUser,'state');check(y.d.game.status,'finished');check(y.d.game.winners,x.d.game.winners);
let leave=await call('host','leave',{matchId:y.d.room.id});check(leave.d.room,null);check((await call('host','state')).d.room,null);
const n=await call('host','join',{table:99});check(n.d.room.table,99);check((await call('host','leave',{matchId:n.d.room.id})).d.room,null);check((await call('host','state')).d.room,null);
console.log(count+' checks passed (ranking, privacy, round simulations and mocked multiplayer).');
