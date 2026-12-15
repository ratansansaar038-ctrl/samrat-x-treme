import test from "node:test";
import assert from "node:assert/strict";
import {meldType,declareHand,newGame,advance,humanMove,deductBank,addBank,creditMelds,publicView,deckIds,rewardFor} from "../src/engine.js";
const cards=s=>s.split(" ");
const valid=cards("H1 H2 H3 H4 S5 S6 S7 D9 C9 H9 S11 D11 C11");
const cases=[
  ["two pure sequences plus two sets",valid,true],
  ["high ace and printed joker sequence",cards("S11 S12 S13 S1 H4 H6 JOKER D8 C8 S8 H10 D10 C10"),true],
  ["long pure sequences covering all cards",cards("H1 H2 H3 H4 H5 H6 H7 S7 S8 S9 S10 S11 S12"),true],
  ["printed joker fills a set",cards("H2 H3 H4 D10 D11 D12 D13 S6 C6 JOKER H8 S8 C8"),true],
  ["no pure sequence",cards("H2 H4 JOKER S5 H5 D5 C5 S8 H8 D8 S11 D11 C11"),false],
  ["only one pure sequence and three sets",cards("H1 H2 H3 H4 S7 H7 D7 S9 C9 D9 S12 C12 D12"),false],
  ["illegal K-A-2 wrap",cards("S13 S1 S2 H5 H6 H7 H8 D10 C10 S10 D12 C12 H12"),false],
  ["mixed suits cannot make a sequence",cards("H1 H2 D3 S5 S6 S7 S8 D9 C9 H9 D11 C11 S11"),false],
  ["repeated physical card",valid.map((x,i)=>i===12?valid[0]:x),false],
  ["ungrouped thirteenth card",valid.map(x=>x==="H4"?"H13":x),false],
  ["wrong hand size",valid.slice(0,12),false],
  ["two printed jokers are illegal",valid.map((x,i)=>i<2?"JOKER":x),false]
];
for(const [name,hand,expected] of cases)test("Declare: "+name,()=>{
  const result=declareHand(hand);assert.equal(!!result,expected);
  if(result){assert.equal(result.flatMap(m=>m.ids).length,13);assert.equal(new Set(result.flatMap(m=>m.ids)).size,13);assert.ok(result.filter(m=>m.type!=="set").length>=2);assert.ok(result.some(m=>m.type==="pure"));}
});
test("Joker and Ace rules",()=>{
  assert.equal(meldType(cards("H1 H2 H3")),"pure");
  assert.equal(meldType(cards("S12 S13 S1")),"pure");
  assert.equal(meldType(cards("H4 JOKER H6")),"sequence");
  assert.equal(meldType(cards("C9 H9 JOKER")),"set");
  assert.equal(meldType(cards("H13 H1 H2")),null);
});
const rng=(a,b)=>b===undefined?0:a;
test("one deck, one joker, 13 cards per player, private bot hand",()=>{
 const g=newGame("m","easy",0,rng);
 assert.equal(g.hands[0].length,13);assert.equal(g.hands[1].length,13);
 assert.equal(new Set([...g.hands.flat(),...g.pile,...g.discard]).size,53);
 assert.equal(deckIds().length,53);
 const v=publicView(g,0);assert.equal(v.banks[0],60000);assert.equal(v.turnEndsAt,30000);assert.equal(v.botCount,13);assert.ok(!("pile" in v)&&!("hands" in v)&&!("seen" in v));
});
test("floor and max",()=>{
 assert.equal(deductBank(16000,5000),15000);assert.equal(deductBank(15000,30000),15000);assert.equal(addBank(118000),120000);
});
test("same meld cannot award repeatedly",()=>{
 const s={hands:[cards("H1 H2 H3"),[]],banks:[60000,60000],seen:[[],[]],events:[],eventId:0};
 assert.equal(creditMelds(s,0),1);assert.equal(s.banks[0],65000);
 assert.equal(creditMelds(s,0),0);assert.equal(s.banks[0],65000);
 s.hands[0]=cards("S8 H8 D8");assert.equal(creditMelds(s,0),1);assert.equal(s.banks[0],70000);
 s.hands[0]=cards("H1 H2 H3");assert.equal(creditMelds(s,0),0);
});
test("timeout draws and auto-discards, charges elapsed and penalty",()=>{
 const g=newGame("m","medium",0,rng);const before=[...g.hands[0]];
 assert.equal(advance(g,30000,rng),true);assert.equal(g.turn,1);assert.equal(g.hands[0].length,13);assert.deepEqual(g.hands[0],before);assert.equal(g.banks[0],25000);assert.equal(g.events.at(-1).delta,-5000);
 assert.ok(g.botAt>=38000&&g.botAt<=42000);
});
test("timeout at floor keeps player in game",()=>{
 const g=newGame("m","easy",0,rng);g.banks[0]=15000;g.deadline=15000;
 advance(g,15000,rng);assert.equal(g.banks[0],15000);assert.equal(g.status,"active");
});
test("discard-pile pick cannot immediately be discarded",()=>{
 const g=newGame("m","easy",0,rng),id=g.discard.at(-1);
 humanMove(g,"draw",{source:"discard"},1000,rng);
 assert.throws(()=>humanMove(g,"discard",{card:id},2000,rng));
 assert.throws(()=>humanMove(g,"draw",{source:"pile"},2000,rng));
 assert.equal(g.hands[0].length,14);assert.equal(g.deadline,30000);
});
test("time bank only charges current player",()=>{
 const g=newGame("m","easy",0,rng);const view=publicView(g,10000);
 assert.deepEqual(view.banks,[50000,60000]);
});
test("medium bot responds on server time and preserves deck",()=>{
 const g=newGame("m","medium",0,rng);humanMove(g,"draw",{source:"pile"},1000,rng);
 humanMove(g,"discard",{card:g.hands[0].at(-1)},2000,rng);assert.equal(g.botAt,10000);
 assert.equal(advance(g,9999,rng),false);assert.equal(advance(g,10000,rng),true);
 assert.equal(new Set([...g.hands.flat(),...g.pile,...g.discard]).size,53);
});
test("successful declaration and one-time reward values",()=>{
 const g=newGame("m","easy",0,rng);
 g.hands[0]=[...valid,"C2"];g.phase="discard";g.seen[0]=[];g.forbidden=null;
 humanMove(g,"declare",{card:"C2"},1000,rng);
 assert.equal(g.outcome,"win");assert.equal(rewardFor(g),50);assert.equal(publicView(g,1000).badge,true);
 assert.equal(rewardFor({outcome:"loss"}),10);
 assert.throws(()=>humanMove(g,"declare",{card:"C2"},2000,rng));
});
test("resume: inactivity closes safely, no VC",()=>{
 const g=newGame("m","easy",0,rng);advance(g,300000,rng);assert.equal(g.outcome,"abandoned");assert.equal(rewardFor(g),0);
});

test("multiplayer private views and alternating human turns",()=>{
 const g=newGame("m","easy",0,rng,"human");
 const a=publicView(g,0,0),b=publicView(g,0,1);
 assert.equal(a.turn,0);assert.equal(b.turn,1);
 assert.ok(a.hand.every(id=>!b.hand.includes(id)));
 assert.ok(!("hands" in a)&&!("pile" in b));
 assert.throws(()=>humanMove(g,"draw",{source:"pile"},1000,rng,1));
 humanMove(g,"draw",{source:"pile"},1000,rng,0);
 humanMove(g,"discard",{card:g.hands[0].at(-1)},2000,rng,0);
 assert.equal(g.turn,1);assert.equal(g.botAt,null);assert.equal(advance(g,10000,rng),false);
 humanMove(g,"draw",{source:"pile"},11000,rng,1);
 humanMove(g,"discard",{card:g.hands[1].at(-1)},12000,rng,1);
 assert.equal(g.turn,0);assert.equal(g.hands[1].length,13);
});
test("player two timeout is processed without bot interference",()=>{
 const g=newGame("m","easy",0,rng,"human");
 humanMove(g,"draw",{source:"pile"},1000,rng,0);
 humanMove(g,"discard",{card:g.hands[0].at(-1)},2000,rng,0);
 assert.equal(advance(g,32000,rng),true);assert.equal(g.turn,0);
 assert.equal(g.banks[1],25000);assert.equal(g.events.at(-1).player,1);
});
test("multiplayer result and reward are relative to each player",()=>{
 const g=newGame("m","easy",0,rng,"human");
 g.turn=1;g.hands[1]=[...valid,"C2"];g.phase="discard";g.seen[1]=[];g.forbidden=null;
 humanMove(g,"declare",{card:"C2"},1000,rng,1);
 assert.equal(g.outcome,"loss");assert.equal(publicView(g,1000,1).outcome,"win");
 assert.equal(rewardFor(g,1),50);assert.equal(rewardFor(g,0),10);
 assert.equal(publicView(g,1000,1).badge,true);
});
