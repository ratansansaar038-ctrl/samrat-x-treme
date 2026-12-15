import { randomInt } from "node:crypto";

export const MIN_BANK=15000, MAX_BANK=120000, START_BANK=60000;
export const TURN_MAX=30000, BONUS=5000, PENALTY=5000;
const SUITS=["S","H","D","C"];
const bits=n=>{let count=0;while(n){n&=n-1;count++;}return count;};
const face=id=>id.split("@")[0];
const card=id=>face(id)==="JOKER"?{joker:true}: {suit:id[0],rank:Number(face(id).slice(1))};
export const deckIds=()=>[...SUITS.flatMap(s=>Array.from({length:13},(_,i)=>s+(i+1))),"JOKER"];
export const multiDeckIds=()=>[1,2].flatMap(n=>[...deckIds(), "JOKER"].map((id,i)=>id+"@"+n+"-"+i));
const VALID=new Set([...deckIds(),...multiDeckIds()]);
export function shuffle(a,rng=randomInt){a=[...a];for(let i=a.length-1;i>0;i--){const j=rng(i+1);[a[i],a[j]]=[a[j],a[i]];}return a;}

// Ace may be low (A-2-3) or high (Q-K-A); no wraparound.
export function meldType(ids){
  if(ids.length<3||ids.length>13||new Set(ids).size!==ids.length||ids.some(id=>!VALID.has(id)))return null;
  const cards=ids.map(card),natural=cards.filter(c=>!c.joker),j=cards.length-natural.length;
  if(natural.length<2)return null;
  if(natural.every(c=>c.suit===natural[0].suit)){
    for(const high of [false,true]){
      const ranks=natural.map(c=>high&&c.rank===1?14:c.rank).sort((a,b)=>a-b);
      const lo=high?2:1,hi=high?14:13;
      if(new Set(ranks).size!==ranks.length)continue;
      for(let start=lo;start+ids.length-1<=hi;start++){
        if(ranks.every(n=>n>=start&&n<start+ids.length))return j?"sequence":"pure";
      }
    }
  }
  if(ids.length<=4&&natural.every(c=>c.rank===natural[0].rank)&&new Set(natural.map(c=>c.suit)).size===natural.length)return "set";
  return null;
}
function melds(hand){
  const arr=[],byBit=Array.from({length:hand.length},()=>[]);
  // A meld must be all one suit or all one rank, apart from the printed joker.
  // Enumerate subsets of small groups rather than every subset of the hand.
  const groups=[];
  for(const suit of SUITS)groups.push(hand.map((id,i)=>({id,i})).filter(x=>card(x.id).joker||card(x.id).suit===suit));
  for(let r=1;r<=13;r++)groups.push(hand.map((id,i)=>({id,i})).filter(x=>card(x.id).joker||card(x.id).rank===r));
  const seen=new Set();
  for(const group of groups){
    if(group.length<3)continue;
    for(let m=1;m<(1<<group.length);m++){
      if(bits(m)<3)continue;
      let mask=0,ids=[];
      for(let i=0;i<group.length;i++)if(m&(1<<i)){mask|=1<<group[i].i;ids.push(group[i].id);}
      if(seen.has(mask))continue;seen.add(mask);
      const type=meldType(ids);if(!type)continue;
      const item={mask,ids:[...ids].sort(),type};
      arr.push(item);for(let i=0;i<hand.length;i++)if(mask&(1<<i))byBit[i].push(item);
    }
  }
  arr.sort((a,b)=>b.ids.length-a.ids.length||a.ids.join(",").localeCompare(b.ids.join(",")));
  return {arr,byBit};
}
export function declareHand(hand){
  if(!Array.isArray(hand)||hand.length!==13||new Set(hand).size!==13||hand.some(id=>!VALID.has(id)))return null;
  const {byBit}=melds(hand),memo=new Map();
  function search(mask,seq,pure){
    if(!mask)return seq>=2&&pure?[]:null;
    const key=mask+":"+Math.min(seq,2)+":"+Number(pure);
    if(memo.has(key))return memo.get(key);
    const i=31-Math.clz32(mask&-mask);
    for(const m of byBit[i]){
      if((mask&m.mask)!==m.mask)continue;
      const rest=search(mask^m.mask,seq+(m.type==="set"?0:1),pure||m.type==="pure");
      if(rest){const result=[m,...rest];memo.set(key,result);return result;}
    }
    memo.set(key,null);return null;
  }
  return search((1<<13)-1,0,false)?.map(({ids,type})=>({ids,type}))??null;
}
function bestMelds(hand){
  const {byBit}=melds(hand),memo=new Map();
  function search(mask){
    if(!mask)return {score:0,list:[]};
    if(memo.has(mask))return memo.get(mask);
    const bit=mask&-mask,i=31-Math.clz32(bit);
    let best=search(mask^bit);
    for(const m of byBit[i]){
      if((m.mask&mask)!==m.mask)continue;
      const rest=search(mask^m.mask),score=rest.score+m.ids.length*100+(m.type==="pure"?3:m.type==="sequence"?2:1);
      if(score>best.score)best={score,list:[m,...rest.list]};
    }
    memo.set(mask,best);return best;
  }
  return search((1<<hand.length)-1);
}
export function deductBank(bank,ms){return Math.max(MIN_BANK,bank-Math.max(0,Math.trunc(ms)));}
export function addBank(bank,count=1){return Math.min(MAX_BANK,bank+BONUS*count);}
function signature(m){return m.ids.join(",");}
function note(s,p,delta,reason){if(!delta)return;s.events.push({id:++s.eventId,player:p,delta,reason});s.events=s.events.slice(-12);}
export function creditMelds(s,p){
  const old=new Set(s.seen[p]),fresh=bestMelds(s.hands[p]).list.filter(m=>!old.has(signature(m)));
  for(const m of fresh)old.add(signature(m));
  s.seen[p]=[...old];
  const prev=s.banks[p];s.banks[p]=addBank(prev,fresh.length);note(s,p,s.banks[p]-prev,"meld");
  return fresh.length;
}
function beginTurn(s,p,at,rng){
  s.turn=p;s.phase="draw";s.forbidden=null;s.startedAt=at;
  s.deadline=at+Math.min(TURN_MAX,s.banks[p]);
  s.botAt=p>0&&s.mode!=="human"?Math.min(s.deadline,at+(s.level==="medium"?rng(8,13):rng(2,5))*1000):null;
}
export function newGame(id,level,now,rng=randomInt,mode="bot",playerCount=2){
  if(!["bot","human"].includes(mode)||!["easy","medium"].includes(level))throw Error("Choose a valid game mode.");
  if(!Number.isInteger(playerCount)||playerCount<2||playerCount>5)throw Error("Invalid seat count.");
  const deck=shuffle(mode==="human"||playerCount>2?multiDeckIds():deckIds(),rng);
  const hands=Array.from({length:playerCount},()=>deck.splice(0,13));
  const s={id,level,mode,status:"active",hands,pile:deck,discard:[deck.pop()],banks:Array(playerCount).fill(START_BANK),seen:[],turns:0,events:[],eventId:0,createdAt:now,lastHumanAt:now,outcome:null,winner:null,reason:null};
  // Cards already dealt together are not newly formed melds.
  s.seen=s.hands.map(h=>melds(h).arr.map(signature));
  beginTurn(s,0,now,rng);return s;
}
function takeCard(s,source,rng){
  if(s.phase!=="draw")throw Error("Draw one card only.");
  if(!["pile","discard"].includes(source))throw Error("Choose a draw pile.");
  if(source==="pile"&&!s.pile.length){
    const top=s.discard.pop();s.pile=shuffle(s.discard,rng);s.discard=top?[top]:[];
  }
  const id=source==="pile"?s.pile.pop():s.discard.pop();
  if(!id)throw Error("This pile is empty.");
  s.hands[s.turn].push(id);s.forbidden=source==="discard"?id:null;s.phase="discard";
  return id;
}
function removeCard(s,id){
  const hand=s.hands[s.turn],i=hand.indexOf(id);
  if(s.phase!=="discard"||i<0||id===s.forbidden)throw Error("Select another card to discard.");
  hand.splice(i,1);s.discard.push(id);
}
function finish(s,outcome,reason,at){
  s.status="finished";s.outcome=outcome;s.reason=reason;s.finishedAt=at;s.deadline=null;s.botAt=null;
}
function charge(s,p,at){s.banks[p]=deductBank(s.banks[p],Math.min(at-s.startedAt,TURN_MAX,s.banks[p]));}
function endTurn(s,id,at,rng,{timeout=false,declare=false}={}){
  const p=s.turn,h=s.hands[p];
  if(!h.includes(id)||id===s.forbidden||s.phase!=="discard")throw Error("Choose a legal discard.");
  if(declare&&!declareHand(h.filter(x=>x!==id)))throw Error("Invalid declaration: make two sequences including one pure sequence, with every card grouped.");
  charge(s,p,at);removeCard(s,id);creditMelds(s,p);
  if(timeout){const prev=s.banks[p];s.banks[p]=deductBank(prev,PENALTY);note(s,p,s.banks[p]-prev,"timeout");}
  s.turns++;
  if(declare){s.winner=p;finish(s,p===0?"win":"loss","declare",at);return;}
  if(s.turns>=Math.max(80,s.hands.length*40)){finish(s,"draw","turn_limit",at);return;}
  beginTurn(s,(p+1)%s.hands.length,at,rng);
}
function botUtility(hand){
  const best=bestMelds(hand);let nearby=0;
  for(let i=0;i<hand.length;i++)for(let j=i+1;j<hand.length;j++){
    const a=card(hand[i]),b=card(hand[j]);if(a.joker||b.joker)continue;
    if(a.rank===b.rank||a.suit===b.suit&&Math.abs(a.rank-b.rank)<=2)nearby++;
  }
  return best.score*10+nearby;
}
function botChoice(s,hand,rng){
  const allowed=hand.filter(id=>id!==s.forbidden);
  // Bot may declare only a valid complete hand.
  for(const id of allowed)if(declareHand(hand.filter(c=>c!==id)))return {id,declare:true};
  if(s.level==="easy")return {id:allowed[rng(allowed.length)],declare:false};
  let pick=allowed[0],best=-Infinity;
  for(const id of allowed){const score=botUtility(hand.filter(c=>c!==id));if(score>best){pick=id;best=score;}}
  return {id:pick,declare:false};
}
function botMove(s,at,rng){
  const hand=s.hands[s.turn],top=s.discard.at(-1);
  let source="pile";
  if(top){
    if(s.level==="easy"){if(rng(4)===0)source="discard";}
    else{const baseline=botUtility(hand);if(hand.some(id=>botUtility([...hand.filter(x=>x!==id),top])>baseline))source="discard";}
  }
  takeCard(s,source,rng);const move=botChoice(s,s.hands[s.turn],rng);endTurn(s,move.id,at,rng,{declare:move.declare});
}
function timeoutMove(s,at,rng){
  let id;
  if(s.phase==="draw")id=takeCard(s,"pile",rng);
  else id=s.hands[s.turn].filter(x=>x!==s.forbidden).at(-1);
  endTurn(s,id,at,rng,{timeout:true});
}
// Deadlines are authoritative server timestamps. Resume catches up due actions;
// after five minutes without a human action, safely close without a reward.
export function advance(s,now,rng=randomInt){
  if(s.status!=="active")return false;
  if(now-s.lastHumanAt>=300000){finish(s,"abandoned","inactive",now);return true;}
  let changed=false;
  for(let i=0;i<40&&s.status==="active";i++){
    if(s.mode!=="human"&&s.turn>0&&now>=s.botAt){botMove(s,s.botAt,rng);changed=true;}
    else if((s.turn===0||s.mode==="human")&&now>=s.deadline){timeoutMove(s,s.deadline,rng);changed=true;}
    else break;
  }
  return changed;
}
export function humanMove(s,action,input,now,rng=randomInt,p=0){
  if(!Number.isInteger(p)||p<0||p>=s.hands.length||p!==0&&s.mode!=="human"||s.status!=="active"||s.turn!==p||now>=s.deadline)throw Error("Wait for your active turn.");
  if(action==="draw")takeCard(s,input.source,rng);
  else if(action==="discard"||action==="declare")endTurn(s,input.card,now,rng,{declare:action==="declare"});
  else throw Error("Invalid move.");
  s.lastHumanAt=now;
}
export function abandon(s,now){if(s.status==="active")finish(s,"abandoned","player_exit",now);}
export function outcomeFor(s,p=0){if(s.outcome==="win"||s.outcome==="loss"){const winner=Number.isInteger(s.winner)?s.winner:(s.outcome==="win"?0:1);return p===winner?"win":"loss";}return s.outcome;}
export function rewardFor(s,p=0){const o=outcomeFor(s,p);return o==="win"?50:o==="loss"?10:0;}
export function publicView(s,now,p=0){
  if(!s)return null;
  const active=s.status==="active",bank=s.banks.slice();
  if(active)bank[s.turn]=deductBank(bank[s.turn],Math.min(now-s.startedAt,TURN_MAX,bank[s.turn]));
  const count=s.hands.length,relative=i=>(i-p+count)%count,order=Array.from({length:count},(_,i)=>(p+i)%count);
  return {id:s.id,mode:s.mode||"bot",level:s.level,status:s.status,hand:[...s.hands[p]],botCount:s.hands[order[1]].length,seat:p+1,seats:order.map(i=>({number:i+1,count:s.hands[i].length,...(s.status==="finished"&&["win","loss"].includes(s.outcome)?{revealedHand:[...s.hands[i]]}:{})})),winnerSeat:s.status==="finished"&&Number.isInteger(s.winner)?s.winner+1:null,pileCount:s.pile.length,top:s.discard.at(-1)||null,banks:order.map(i=>bank[i]),turn:relative(s.turn),phase:s.turn===p?s.phase:"wait",forbidden:s.turn===p?s.forbidden:null,serverTime:now,turnEndsAt:s.deadline,botAt:s.botAt,events:s.events.map(e=>({...e,player:relative(e.player)})),outcome:outcomeFor(s,p),reason:s.reason,reward:s.status==="finished"?rewardFor(s,p):0,badge:outcomeFor(s,p)==="win"&&s.banks[p]>=30000,finishedAt:s.finishedAt||null,turns:s.turns};
}
