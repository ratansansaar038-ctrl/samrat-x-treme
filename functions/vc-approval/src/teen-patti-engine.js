// Original free-play three-card game engine. No currency, stakes, or rewards.
export const MAX_SEATS=5, TURN_MS=20000, BOT_MS=1100, MAX_LAPS=3;
export const NAMES=['Trail (Three of a kind)','Pure sequence','Sequence','Color (Flush)','Pair','High card'];
const SUITS=['S','H','D','C'];
export function deck(){return SUITS.flatMap(s=>Array.from({length:13},(_,i)=>s+(i+2)))}
export function rank(hand){
 if(!Array.isArray(hand)||hand.length!==3||new Set(hand).size!==3||hand.some(c=>!/^([SHDC])([2-9]|1[0-4])$/.test(c)))throw Error('Invalid cards');
 const a=hand.map(c=>Number(c.slice(1))).sort((x,y)=>y-x);
 const flush=hand.every(c=>c[0]===hand[0][0]);
 const straight=a[0]===14&&a[1]===3&&a[2]===2?13.5:a[0]-a[1]===1&&a[1]-a[2]===1?a[0]:0;
 if(a[0]===a[2])return [6,a[0]];
 if(flush&&straight)return [5,straight];
 if(straight)return [4,straight];
 if(flush)return [3,...a];
 if(a[0]===a[1])return [2,a[0],a[2]];
 if(a[1]===a[2])return [2,a[1],a[0]];
 return [1,...a];
}
export function compare(a,b){for(let i=0;i<Math.max(a.length,b.length);i++){const d=(a[i]||0)-(b[i]||0);if(d)return Math.sign(d)}return 0}
export function handName(h){return NAMES[6-rank(h)[0]]}
function turnDuration(p){return p.bot?BOT_MS:TURN_MS}
function live(g){return g.players.map((p,i)=>p.folded?-1:i).filter(i=>i>=0)}
function finish(g,reason){
 const remaining=live(g); let best=[],winners=[];
 for(const i of remaining){const r=rank(g.players[i].hand),cmp=compare(r,best);if(cmp>0){best=r;winners=[i]}else if(cmp===0)winners.push(i)}
 g.status='finished';g.reason=reason;g.winners=winners;g.turn=-1;g.deadline=0;g.event={seat:-1,action:reason};g.revision++;
}
function next(g,i,now){
 if(live(g).length<=1){finish(g,'Last player');return}
 if(g.moves>=g.players.length*MAX_LAPS){finish(g,'Final showdown');return}
 for(let step=1;step<=g.players.length;step++){const j=(i+step)%g.players.length;if(!g.players[j].folded){g.turn=j;g.deadline=now+turnDuration(g.players[j]);break}}
}
export function createRound(id,seats,now,randomInt){
 if(!Array.isArray(seats)||seats.length<2||seats.length>MAX_SEATS||new Set(seats.map(p=>p.id)).size!==seats.length)throw Error('Need 2–5 distinct players');
 const d=deck();for(let i=d.length-1;i>0;i--){const j=randomInt(0,i+1);if(!Number.isInteger(j)||j<0||j>i)throw Error('Invalid shuffle');[d[i],d[j]]=[d[j],d[i]]}
 const players=seats.map(p=>({id:p.id,name:String(p.name||'Player').slice(0,24),avatar:Number.isInteger(p.avatar)?p.avatar:0,bot:p.bot===true,hand:d.splice(0,3),seen:false,folded:false,action:'Blind'}));
 const turn=randomInt(0,players.length);
 return {id,players,turn,deadline:now+turnDuration(players[turn]),moves:0,status:'active',revision:1,event:{seat:-1,action:'Cards dealt'},reason:null,winners:[]};
}
export function act(g,i,action,now){
 if(g.status!=='active'||g.turn!==i||g.players[i]?.folded)throw Error('Wait for your turn.');
 if(now>=g.deadline)throw Error('Turn expired.');
 const p=g.players[i];
 if(action==='seen'){if(p.seen)throw Error('Cards already seen.');p.seen=true;p.action='Seen';g.event={seat:i,action:'Seen'};g.revision++;return}
 if(action==='show'){if(live(g).length!==2)throw Error('Show is available with two remaining players.');finish(g,'Showdown');return}
 if(action!=='chaal'&&action!=='pack')throw Error('Invalid action.');
 if(action==='pack')p.folded=true;
 p.action=action==='pack'?'Packed':p.seen?'Seen chaal':'Blind chaal';
 g.event={seat:i,action:p.action};g.moves++;g.revision++;next(g,i,now);
}
export function leaveRound(g,i,now){
 if(g.status!=='active'||!g.players[i]||g.players[i].folded)return false;
 g.players[i].folded=true;g.players[i].action='Left';g.event={seat:i,action:'Left'};g.revision++;
 if(live(g).length<=1)finish(g,'Last player');else if(g.turn===i)next(g,i,now);
 return true;
}
export function advance(g,now,randomInt){
 let changed=false;
 for(let guard=0;g.status==='active'&&now>=g.deadline&&guard<MAX_SEATS*MAX_LAPS+MAX_SEATS+1;guard++){
  const i=g.turn,p=g.players[i],at=g.deadline-1;
  if(p.bot){
   if(!p.seen&&randomInt(0,100)<65)act(g,i,'seen',at);
   const r=p.seen?rank(p.hand)[0]:0;
   const choice=live(g).length===2&&g.moves>1&&randomInt(0,100)<60?'show':p.seen&&r===1&&randomInt(0,100)<27?'pack':'chaal';
   act(g,i,choice,at);
  }else{p.folded=true;p.action='Timed out';g.event={seat:i,action:'Timed out'};g.revision++;g.moves++;next(g,i,g.deadline)}
  changed=true;
 }
 return changed;
}
export function view(g,viewer,now){
 const p=g.players[viewer];if(!p)throw Error('Not seated');
 const reveal=g.status==='finished';
 return {id:g.id,status:g.status,revision:g.revision,serverTime:now,deadline:g.deadline,turn:g.turn,seat:viewer,remaining:live(g).length,moves:g.moves,maxMoves:g.players.length*MAX_LAPS,event:g.event,reason:g.reason,winners:g.winners.slice(),players:g.players.map((x,i)=>({name:x.name,avatar:x.avatar,bot:x.bot,seen:x.seen,folded:x.folded,action:x.action,hand:(i===viewer&&(x.seen||reveal))||(reveal&&!x.folded)?x.hand.slice():null,handName:((i===viewer&&(x.seen||reveal))||(reveal&&!x.folded))?handName(x.hand):null}))};
}
