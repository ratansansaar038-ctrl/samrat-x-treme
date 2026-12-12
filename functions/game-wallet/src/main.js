import https from "node:https";
import { createOtpService } from "./otp.js";
import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import {
  randomInt,
  createHash,
  randomBytes,
  createCipheriv,
  createDecipheriv,
} from "node:crypto";

const ENDPOINT = "https://sgp.cloud.appwrite.io/v1";
const PROJECT = "6a7f2add0011a7bfc21a";
const DB = "6a7f2d1d0035d9815939";
const ROUND_MS = 1200000,
  OFFSET = 19800000;
const MAX_CUSTOM_VC = 100000;
const SIGN_UP_BONUS_VC = 1000; // One-time, at new player profile creation

const send = (res, code, obj) => res.json(obj, code);
const eq = (attribute, value) => ({
  method: "equal",
  attribute,
  values: [value],
});
const lim = (n) => ({ method: "limit", values: [n] });
const gte = (attribute, value) => ({
  method: "greaterThanEqual",
  attribute,
  values: [value],
});
const order = (attribute, direction) => ({
  method: direction === "asc" ? "orderAsc" : "orderDesc",
  attribute,
});

function request(method, path, key, payload) {
  return new Promise((resolve, reject) => {
    const body = payload === undefined ? null : JSON.stringify(payload);
    const req = https.request(
      new URL(ENDPOINT + path),
      {
        method,
        timeout: 15000,
        headers: {
          "X-Appwrite-Project": PROJECT,
          "X-Appwrite-Key": key,
          Accept: "application/json",
          ...(body
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(body),
              }
            : {}),
        },
      },
      (r) => {
        let raw = "";
        r.on("data", (x) => {
          raw += x;
          if (raw.length > 1000000) r.destroy(new Error("Response too large"));
        });
        r.on("end", () => {
          let data;
          try {
            data = JSON.parse(raw);
          } catch {
            return reject(new Error("Invalid JSON response"));
          }
          if (r.statusCode < 200 || r.statusCode >= 300) {
            const e = new Error(data.message || "Database error");
            e.status = r.statusCode;
            return reject(e);
          }
          resolve(data);
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("Timeout")));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function tablePath(table, queries = []) {
  const q = new URLSearchParams();
  for (const x of queries) q.append("queries[]", JSON.stringify(x));
  return `/tablesdb/${DB}/tables/${table}/rows` + (q.size ? "?" + q : "");
}

async function rows(table, queries, key) {
  return (await request("GET", tablePath(table, queries), key)).rows || [];
}

const IST_OFFSET_MS = 330 * 60 * 1000;
function nightBreakInfo(nowMs = Date.now()) {
  const local = new Date(nowMs + IST_OFFSET_MS);
  const hour = local.getUTCHours();
  const closed = hour >= 1 && hour < 10;
  if (!closed) return { closed: false, nextOpensAt: null };
  const localMidnightUTC =
    Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) -
    IST_OFFSET_MS;
  const nextOpenMs =
    localMidnightUTC + 10 * 3600000;
  return { closed: true, nextOpensAt: new Date(nextOpenMs).toISOString() };
}
function roundIsDaytime(round) {
  const start = Date.parse(round.startsAt),
    end = Date.parse(round.endsAt);
  return (
    Number.isFinite(start) &&
    Number.isFinite(end) &&
    end > start &&
    !nightBreakInfo(start).closed &&
    !nightBreakInfo(end - 1).closed
  );
}

// Historical 9–10 AM entries accepted under the former schedule remain settleable.
function roundCanRecover(round){
  if(roundIsDaytime(round))return true;
  const start=Date.parse(round.startsAt),end=Date.parse(round.endsAt);
  if(!Number.isFinite(start)||!Number.isFinite(end)||end-start!==ROUND_MS)return false;
  const a=new Date(start+IST_OFFSET_MS),b=new Date(end-1+IST_OFFSET_MS);
  return a.getUTCHours()===9&&b.getUTCHours()===9;
}

function roundFor(t) {
  const start = Math.floor((t + OFFSET) / ROUND_MS) * ROUND_MS - OFFSET;
  const end = start + ROUND_MS;
  return {
    roundId: "r_" + new Date(start).toISOString().replace(/[-:.TZ]/g, ""),
    startsAt: new Date(start).toISOString(),
    endsAt: new Date(end).toISOString(),
    entryClosesAt: new Date(end - 60000).toISOString(),
    status: t >= end - 60000 ? "locked" : "open",
  };
}

async function stored(id, key) {
  const x = await rows("game_rounds", [eq("roundId", id), lim(2)], key);
  if (x.length > 1) throw Error("Duplicate rounds");
  return x[0] || null;
}

const valid = (r) =>
  r?.status === "settled" &&
  Number.isInteger(r.winningNumber) &&
  r.winningNumber >= 0 &&
  r.winningNumber <= 99;


// Account-scoped rewards and referral views. No client-side balance mutation.
const safeAccountPoints=n=>Number.isSafeInteger(n)&&n>=0?n:0;
async function accountHistory(table,field,user,key){
  const data=await request("GET",tablePath(table,[eq(field,user),order("$createdAt","desc"),lim(100)]),key);
  const items=(data.rows||[]).filter(x=>x[field]===user);
  return {items,total:Number.isSafeInteger(data.total)?data.total:items.length};
}
async function getReferralAccount(user,key){
  const p=await profile(user,key);
  let code=typeof p.referralCode==="string"?p.referralCode.trim():"";
  let codeError=null;
  if(!code){
    const candidate="SX"+createHash("sha256").update(user).digest("hex").slice(0,18).toUpperCase();
    try{
      const matches=await rows("user_profiles",[eq("referralCode",candidate),lim(2)],key);
      if(matches.some(x=>x.userId!==user))throw Error("Referral code conflict");
      const saved=await request("PATCH",tablePath("user_profiles")+"/"+encodeURIComponent(p.$id),key,{data:{referralCode:candidate}});
      if(saved.referralCode!==candidate)throw Error("Referral code not saved");
      code=candidate;
    }catch(e){console.error("Referral code setup: "+e.message);codeError="Invite code unavailable. Please retry later.";}
  }
  let history=null;
  try{
    let h;
    try{h=await accountHistory("referrals","refrrerUserId",user,key);}
    catch(first){
      // Older referral tables may lack an index for the combined filter/sort.
      // Keep the authenticated owner filter and never list unrelated players.
      const data=await request("GET",tablePath("referrals",[eq("refrrerUserId",user),lim(100)]),key);
      const items=(data.rows||[]).filter(x=>x.refrrerUserId===user);
      items.sort((a,b)=>String(b.createdAt||b.$createdAt||"").localeCompare(String(a.createdAt||a.$createdAt||"")));
      h={items,total:Number.isSafeInteger(data.total)?data.total:items.length};
    }
    history={total:h.total,items:h.items.map(x=>({referredUserId:x.referredUserId,Points:safeAccountPoints(x.Points??x.points),bonusVC:/^ref_[a-f0-9]{30}$/.test(x.$id||"")&&x.Points===200?200:0,createdAt:x.createdAt||x.$createdAt}))};
  }catch(e){console.error("Referral history: "+e.message);}
  return {ok:true,referralCode:code||null,referralPoints:safeAccountPoints(p.referralPoints),history,codeError};
}
const SKILL_REWARD_POINTS=100;
const SKILL_REDEEM_CODE="SKILL_REWARD_REDEEM";
const skillRewardId=(user,game)=>"sr_"+createHash("sha256").update(user+"|"+game).digest("hex").slice(0,30);
const skillRewardGame=game=>game==="memory_x"||game==="memory_x_24"?"memory":game;
function skillRewardEligible(game,verified,events){
  if(game==="speed_tap")return verified.score>=100&&verified.hits>=10;
  if(game==="memory_x_24")return verified.score===12;
  if(game==="memory_x")return verified.score===8;
  if(game==="math_challenge")return events.length===10&&verified.score>=8;
  return false;
}
async function awardSkillReward(user,game,verified,events,key){
  if(!skillRewardEligible(game,verified,events))return 0;
  const category=skillRewardGame(game),id=skillRewardId(user,category);
  if(await samratGetLedger(id,key))return 0;
  const p=await profile(user,key);
  try{
    await transact(key,[
      op("create","voucher_redemptions",id,{code:"SKILL_POINTS_"+category.toUpperCase(),userId:user,coins:SKILL_REWARD_POINTS}),
      op("increment","user_profiles",p.$id,{column:"rewardPoints",value:SKILL_REWARD_POINTS,max:900000000})
    ]);
    return SKILL_REWARD_POINTS;
  }catch(e){if(e.status===409&&await samratGetLedger(id,key))return 0;throw e;}
}
async function redeemSkillPoints(user,b,key){
  const token=typeof b.requestId==="string"?b.requestId:"";
  if(!/^[a-f0-9]{32}$/.test(token))return {ok:false,error:"Invalid redemption request"};
  const id="sp_"+createHash("sha256").update(user+"|"+token).digest("hex").slice(0,30);
  const existing=await samratGetLedger(id,key);
  if(existing)return {ok:true,coinsAdded:100,alreadyProcessed:true};
  const p=await profile(user,key);
  if(safeAccountPoints(p.rewardPoints)<100)return {ok:false,error:"You need at least 100 reward points"};
  try{
    await transact(key,[
      op("create","voucher_redemptions",id,{code:SKILL_REDEEM_CODE,userId:user,coins:100}),
      op("decrement","user_profiles",p.$id,{column:"rewardPoints",value:100,min:0}),
      op("increment","user_profiles",p.$id,{column:"wallet",value:100,max:900000000})
    ]);
    return {ok:true,coinsAdded:100};
  }catch(e){
    if(e.status===409){
      if(await samratGetLedger(id,key))return {ok:true,coinsAdded:100,alreadyProcessed:true};
      return {ok:false,error:"Points changed. Refresh and try again."};
    }
    throw e;
  }
}

async function getRewardAccount(user,key){
  const p=await profile(user,key);
  let history=null;
  try{
    const h=await accountHistory("reward_claims","userId",user,key);
    history=h.items.map(x=>({rewardName:x.rewardName||"Reward Claim",status:x.status,pointUsed:safeAccountPoints(x.pointUsed),claimedAt:x.claimedAt||x.$createdAt}));
  }catch(e){console.error("Reward history: "+e.message);}
  let redemptionHistory=null;
  try{
    const list=await rows("voucher_redemptions",[eq("userId",user),eq("code",SKILL_REDEEM_CODE),lim(100)],key);
    redemptionHistory=list.filter(x=>x.userId===user&&x.code===SKILL_REDEEM_CODE).map(x=>({rewardName:"100 Free VC",status:"APPROVED",pointUsed:100,claimedAt:x.$createdAt}));
    redemptionHistory.sort((a,b)=>String(b.claimedAt).localeCompare(String(a.claimedAt)));
  }catch(e){console.error("Points redemption history: "+e.message);}
  const achievements={};
  await Promise.all(["speed_tap","memory","math_challenge"].map(async g=>{
    try{achievements[g]=!!(await samratGetLedger(skillRewardId(user,g),key));}catch{achievements[g]=null;}
  }));
  return {ok:true,rewardPoints:safeAccountPoints(p.rewardPoints),referralPoints:safeAccountPoints(p.referralPoints),history,redemptionHistory,achievements,claimsEnabled:true};
}
const REFERRAL_BONUS_VC=200;
async function recordNewReferral(user,input,key,authUser){
  const code=typeof input==="string"?input.trim().toUpperCase():"";
  if(!/^[A-Z0-9-]{1,32}$/.test(code))return {recorded:false,bonusVC:0};
  const refs=await rows("user_profiles",[eq("referralCode",code),lim(2)],key);
  if(refs.length!==1||refs[0].userId===user)return {recorded:false,bonusVC:0};
  const referrerUserId=refs[0].userId;
  if(!referrerUserId)return {recorded:false,bonusVC:0};
  const prior=await rows("referrals",[eq("referredUserId",user),lim(1)],key);
  if(prior.length)return {recorded:false,bonusVC:0};
  // A saved mobile number alone is not proof of verification.
  let verified=authUser?.emailVerification===true||authUser?.phoneVerification===true;
  if(!verified&&authUser?.phone){
    try{verified=await smsOtpService(key).isVerified(user);}catch(e){console.error("Referral verification unavailable: "+e.message);}
  }
  const bonusVC=verified?REFERRAL_BONUS_VC:0;
  const rowId="ref_"+createHash("sha256").update(user).digest("hex").slice(0,30);
  const data={refrrerUserId:referrerUserId,referredUserId:user,referralCode:code,createdAt:new Date().toISOString(),Points:bonusVC};
  const ops=[op("create","referrals",rowId,data)];
  if(bonusVC){
    const referrer=await profile(referrerUserId,key);
    ops.push(op("increment","user_profiles",referrer.$id,{column:"wallet",value:bonusVC,max:900000000}));
  }
  try{
    // Unique referral row and wallet credit succeed together or roll back together.
    await transact(key,ops);
    return {recorded:true,bonusVC};
  }catch(e){if(e.status===409)return {recorded:false,bonusVC:0};throw e;}
}

async function profile(user, key) {
  const x = await rows("user_profiles", [eq("userId", user), lim(2)], key);
  if (x.length !== 1) throw Error("Profile missing or duplicated");
  if (!Number.isSafeInteger(x[0].wallet) || x[0].wallet < 0)
    throw Error("Invalid wallet");
  return x[0];
}

const op = (action, table, rowId, data) => ({
  action,
  databaseId: DB,
  tableId: table,
  rowId,
  data,
});

async function transact(key, operations) {
  const tx = await request("POST", "/tablesdb/transactions", key, {});
  try {
    await request("POST", `/tablesdb/transactions/${tx.$id}/operations`, key, {
      operations,
    });
    await request("PATCH", `/tablesdb/transactions/${tx.$id}`, key, {
      commit: true,
    });
  } catch (e) {
    try {
      await request("PATCH", `/tablesdb/transactions/${tx.$id}`, key, {
        rollback: true,
      });
    } catch {}
    throw e;
  }
}

function drawTrendStats(rounds) {
  const last10 = rounds
    .filter((r) => valid(r) && Number.isFinite(Date.parse(r.endsAt)))
    .sort((a, b) => Date.parse(b.endsAt) - Date.parse(a.endsAt))
    .slice(0, 10);
  const hits = Array(100).fill(0),
    distance = Array(100).fill(11);
  last10.forEach((r, i) => {
    hits[r.winningNumber]++;
    if (distance[r.winningNumber] === 11) distance[r.winningNumber] = i;
  });
  if (!last10.length) return { sampleSize: 0, hot: [], cold: [], results: [] };
  const numbers = Array.from({ length: 100 }, (_, i) => i);
  const hot = [...numbers]
    .sort((a, b) => hits[b] - hits[a] || distance[a] - distance[b] || a - b)
    .filter((n) => hits[n] > 0)
    .slice(0, 3)
    .map((n) => ({ number: n, times: hits[n] }));
  const cold = [...numbers]
    .sort((a, b) => distance[b] - distance[a] || hits[a] - hits[b] || a - b)
    .slice(0, 3)
    .map((n) => ({
      number: n,
      times: hits[n],
      drawsAgo: distance[n] === 11 ? null : distance[n],
    }));
  return {
    sampleSize: last10.length,
    hot,
    cold,
    results: last10.map((r) => ({
      roundId: r.roundId,
      number: r.winningNumber,
      endsAt: r.endsAt,
    })),
  };
}

async function getDrawTrends(key) {
  const recent = await rows(
    "game_rounds",
    [eq("status", "settled"), order("$createdAt", "desc"), lim(100)],
    key
  );
  return { ok: true, ...drawTrendStats(recent) };
}

// Versioned virtual-point entries: existing entries keep their original payout.
// 90x exact entries and independent 9x digit entries use free VC only.
const draw90Enabled = () => true;
const SINGLE_RESULT_TABLE="single_draw_results";
const isIndependentDigitEntry = entry => /^sdi_[a-f0-9]{30}$/.test(entry.$id||"");
const isLegacyDigitEntry = entry => /^s9_[a-f0-9]{30}$/.test(entry.$id||"");
const isSingleDigitEntry = entry => isIndependentDigitEntry(entry)||isLegacyDigitEntry(entry);
const isNewExactEntry = entry => /^e90_[a-f0-9]{30}$/.test(entry.$id||"");
const validDigit=n=>Number.isInteger(n)&&n>=0&&n<=9;
function entryMatches(entry, winningNumber, independentDigit=null) {
  if(isIndependentDigitEntry(entry))return validDigit(independentDigit)&&entry.selectNumber===independentDigit;
  return entry.selectNumber === (isLegacyDigitEntry(entry) ? winningNumber % 10 : winningNumber);
}
function entryMultiplier(entry) {
  return isSingleDigitEntry(entry) ? 9 : isNewExactEntry(entry) ? 90 : 50;
}
async function singleResultRow(id,key){
  const found=await rows(SINGLE_RESULT_TABLE,[eq("$id",id),lim(1)],key);
  return found[0]||null;
}
// Deliberate admin activation: add a row named independent-enable AFTER both deployments.
async function independentReady(key){
  try {return (await singleResultRow("independent-enable",key))?.winningNumber===1;}
  catch(e){if(e.status!==404)console.error("Independent draw readiness: "+e.message);return false;}
}
async function readIndependentDigit(roundId,key){
  try{
    const row=await singleResultRow(roundId,key);
    return validDigit(row?.winningNumber)?row.winningNumber:null;
  }catch(e){if(e.status===404)return null;throw e;}
}
async function ensureIndependentDigit(round,key){
  const start=Date.parse(round.startAt||round.startsAt);
  const period=roundFor(start);
  if(!Number.isFinite(start)||period.roundId!==round.roundId||!roundCanRecover(period)||Date.parse(period.endsAt)>Date.now())throw Error("Independent result requested before round closure");
  const existing=await readIndependentDigit(round.roundId,key);
  if(validDigit(existing))return existing;
  try{
    const row=await request("POST",tablePath(SINGLE_RESULT_TABLE),key,{
      rowId:round.roundId,data:{winningNumber:randomInt(0,10)}
    });
    if(!validDigit(row.winningNumber))throw Error("Invalid independent result");
    return row.winningNumber;
  }catch(e){
    if(e.status!==409)throw e;
    const storedDigit=await readIndependentDigit(round.roundId,key);
    if(!validDigit(storedDigit))throw Error("Independent result not yet readable");
    return storedDigit;
  }
}
async function drawEntryExists(id,key) {
  const found=await rows("game_entries",[eq("$id",id),lim(1)],key);
  return found.length>0;
}

function nearMissBonus(entry, userEntries, winningNumber) {
  if(isSingleDigitEntry(entry))return 0;
  userEntries=userEntries.filter(e=>!isSingleDigitEntry(e));
  if (
    Math.abs(entry.selectNumber - winningNumber) !== 1 ||
    userEntries.some((e) => e.selectNumber === winningNumber)
  )
    return 0;
  const candidates = userEntries
    .filter((e) => Math.abs(e.selectNumber - winningNumber) === 1)
    .sort(
      (a, b) =>
        a.selectNumber - b.selectNumber ||
        String(a.$id).localeCompare(String(b.$id))
    );
  return candidates[0]?.$id === entry.$id ? 10 : 0;
}

const STREAK_REWARD_VC = 50,
  FREE_FINALE_WIN_VC = 1500;
function samratDay(ts = Date.now()) {
  const day = new Date(ts + OFFSET - 9 * 3600000).toISOString().slice(0, 10);
  const [y, m, d] = day.split("-").map(Number);
  const startMs = Date.UTC(y, m - 1, d, 9, 0, 0) - OFFSET;
  return { day, startMs, endMs: startMs + 86400000 };
}
function samratIsFinale(round) {
  if (!round || !roundIsDaytime(round)) return false;
  const x = new Date(Date.parse(round.startsAt) + OFFSET);
  return x.getUTCHours() === 21 && x.getUTCMinutes() === 20;
}
function samratFreeEntryId(user, roundId) {
  return (
    "ef_" +
    createHash("sha256")
      .update("MEGA_FINALE|" + user + "|" + roundId)
      .digest("hex")
      .slice(0, 30)
  );
}
function samratIsFreeEntry(entry, round) {
  return (
    entry.stakeVc === 0 &&
    samratIsFinale(round) &&
    entry.$id === samratFreeEntryId(entry.userId, round.roundId)
  );
}
function samratRoundStart(rid) {
  const m = typeof rid === "string" && /^r_(\d{17})$/.exec(rid);
  if (!m) return NaN;
  const v = m[1];
  const t = Date.UTC(
    +v.slice(0, 4),
    +v.slice(4, 6) - 1,
    +v.slice(6, 8),
    +v.slice(8, 10),
    +v.slice(10, 12),
    +v.slice(12, 14),
    +v.slice(14, 17)
  );
  return roundFor(t).roundId === rid ? t : NaN;
}
function samratStreakAwardId(user, day) {
  return (
    "ds_" +
    createHash("sha256")
      .update("DAILY_STREAK|" + user + "|" + day)
      .digest("hex")
      .slice(0, 30)
  );
}
async function samratGetLedger(id, key) {
  try {
    return await request("GET", tablePath("voucher_redemptions") + "/" + id, key);
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
}
async function samratCompletedDay(user, day, key) {
  const unique = new Set();
  let cursor = null,
    completedScan = false;
  for (let page = 0; page < 15; page++) {
    const q = [eq("userId", user), order("$createdAt", "desc"), lim(100)];
    if (cursor) q.push({ method: "cursorAfter", values: [cursor] });
    const batch = await rows("game_entries", q, key);
    for (const x of batch) {
      if (x.status !== "won" && x.status !== "lost") continue;
      const start = samratRoundStart(x.roundId);
      if (start >= day.startMs && start < day.endMs) unique.add(x.roundId);
    }
    if (batch.length < 100) {
      completedScan = true;
      break;
    }
    const tail = batch[batch.length - 1];
    if (Date.parse(tail.$createdAt) < day.startMs) {
      completedScan = true;
      break;
    }
    if (!tail.$id || tail.$id === cursor)
      throw Error("Daily loyalty pagination stalled");
    cursor = tail.$id;
  }
  if (!completedScan) throw Error("Daily loyalty records exceed scan limit");
  return unique.size;
}
async function samratDailyLoyalty(user, key, atMs = Date.now()) {
  const day = samratDay(atMs),
    count = await samratCompletedDay(user, day, key);
  const current = samratDay().day === day.day;
  const p = await profile(user, key);
  const rewardId = samratStreakAwardId(user, day.day);
  let paid = count >= 5 && !!(await samratGetLedger(rewardId, key));
  const update =
    current &&
    (p.lastPlayDate !== day.day || p.dailyDrawsPlayed !== Math.min(5, count));
  if (update || (count >= 5 && !paid)) {
    const ops = [];
    if (update)
      ops.push(
        op("update", "user_profiles", p.$id, {
          lastPlayDate: day.day,
          dailyDrawsPlayed: Math.min(5, count),
        })
      );
    if (count >= 5 && !paid) {
      ops.push(
        op("create", "voucher_redemptions", rewardId, {
          code: "DAILY_STREAK_" + day.day,
          userId: user,
          coins: STREAK_REWARD_VC,
        })
      );
      ops.push(
        op("increment", "user_profiles", p.$id, {
          column: "wallet",
          value: STREAK_REWARD_VC,
          max: 900000000,
        })
      );
    }
    try {
      await transact(key, ops);
      if (count >= 5) paid = true;
    } catch (e) {
      if (e.status !== 409) throw e;
      paid = count >= 5 && !!(await samratGetLedger(rewardId, key));
      if (!paid) throw e;
    }
  }
  const nowDay = samratDay();
  const currentRound = roundFor(Date.now());
  const isCurrent = day.day === nowDay.day;
  const isFinale = isCurrent && samratIsFinale(currentRound);
  let claimed = false;
  if (isFinale) {
    try {
      await request(
        "GET",
        tablePath("game_entries") +
          "/" +
          samratFreeEntryId(user, currentRound.roundId),
        key
      );
      claimed = true;
    } catch (e) {
      if (e.status !== 404) throw e;
    }
  }
  return {
    ok: true,
    day: day.day,
    drawsPlayed: Math.min(5, count),
    totalCompleted: count,
    target: 5,
    bonusVC: 50,
    bonusAwarded: paid,
    finaleUnlocked: count >= 3,
    isMegaFinale: isFinale,
    freeTicketClaimed: claimed,
    freeTicketAvailable:
      isFinale &&
      count >= 3 &&
      !claimed &&
      currentRound.status === "open" &&
      !nightBreakInfo().closed,
  };
}
async function samratClaimFinale(user, b, key) {
  const current = roundFor(Date.now());
  if (
    !samratIsFinale(current) ||
    current.status !== "open" ||
    nightBreakInfo().closed ||
    b.roundId !== current.roundId
  )
    return {
      ok: false,
      error: "Free Finale Ticket is only available 9:20–9:39 PM IST.",
    };
  if (!Number.isInteger(b.number) || b.number < 0 || b.number > 99)
    return { ok: false, error: "Choose a number 00 to 99 first." };
  const count = await samratCompletedDay(user, samratDay(), key);
  if (count < 3)
    return {
      ok: false,
      error: "Play 3 completed draws today to unlock the free ticket.",
    };
  const r = await stored(current.roundId, key);
  if (r && r.status !== "open")
    return { ok: false, error: "Finale is already closed." };
  const t = roundFor(Date.now());
  if (
    t.roundId !== current.roundId ||
    t.status !== "open" ||
    !samratIsFinale(t) ||
    nightBreakInfo().closed
  )
    return { ok: false, error: "Finale entry has closed." };
  const id = samratFreeEntryId(user, current.roundId);
  try {
    await transact(key, [
      op("create", "game_entries", id, {
        roundId: current.roundId,
        userId: user,
        selectNumber: b.number,
        stakeVc: 0,
        status: "pending",
        payoutVc: 0,
      }),
    ]);
  } catch (e) {
    if (e.status === 409)
      return {
        ok: false,
        error: "Free Finale Ticket already claimed or round changed.",
      };
    throw e;
  }
  return {
    ok: true,
    roundId: current.roundId,
    number: b.number,
    stakeVC: 0,
    freeTicket: true,
    winningPayoutVC: FREE_FINALE_WIN_VC,
  };
}

async function settleRound(round, key, independentDigit=undefined) {
  if (!valid(round)) return 0;
  let total = 0;
  const loyaltyUsers = new Set();

  for (let batch = 0; batch < 100; batch++) {
    const entries = await rows(
      "game_entries",
      [eq("roundId", round.roundId), eq("status", "pending"), lim(50)],
      key
    );

    if (!entries.length) break;
    let done = 0;

    for (const entry of entries) {
      if (
        !Number.isInteger(entry.stakeVc) ||
        (entry.stakeVc < 1 && !samratIsFreeEntry(entry, round)) ||
        !Number.isInteger(entry.selectNumber)
      )
        continue;

      if(isIndependentDigitEntry(entry)&&!validDigit(independentDigit)){
        try{independentDigit=await ensureIndependentDigit(round,key);}
        catch(e){console.error("Independent result unavailable; entry remains pending: "+e.message);continue;}
      }
      const win = entryMatches(entry, round.winningNumber, independentDigit);
      let payout = win
        ? samratIsFreeEntry(entry, round)
          ? FREE_FINALE_WIN_VC
          : entry.stakeVc * entryMultiplier(entry)
        : 0;
      const p = await profile(entry.userId, key);
      const previousEntries = await rows(
        "game_entries",
        [eq("roundId", round.roundId), eq("userId", entry.userId), lim(100)],
        key
      );
      if (!win) payout = nearMissBonus(entry, previousEntries, round.winningNumber);
      const roundCounted = previousEntries.some(
        (x) => x.status === "won" || x.status === "lost"
      );

      const operations = [
        op("update", "game_entries", entry.$id, {
          status: win ? "won" : "lost",
          payoutVc: payout,
          settleAt: new Date().toISOString(),
        }),

        op("increment", "user_profiles", p.$id, {
          column: win ? "wins" : "losses",
          value: 1,
        }),
      ];

      // Unique settlement marker in the same atomic transaction prevents repeat credit.
      if(isIndependentDigitEntry(entry))operations.push(op("create",SINGLE_RESULT_TABLE,
        "paid_"+entry.$id.slice(4),{winningNumber:independentDigit}));
      if (!win && payout === 10) {
        const rewardId =
          "nm_" +
          createHash("sha256")
            .update(entry.userId + "|" + round.roundId)
            .digest("hex")
            .slice(0, 30);
        operations.push(
          op("create", "voucher_redemptions", rewardId, {
            code: "NEAR_MISS_" + round.roundId,
            userId: entry.userId,
            coins: 10,
          })
        );
      }
      if (!roundCounted)
        operations.push(
          op("increment", "user_profiles", p.$id, {
            column: "rounds",
            value: 1,
          })
        );
      if (payout)
        operations.push(
          op("increment", "user_profiles", p.$id, {
            column: "wallet",
            value: payout,
          })
        );

      try {
        await transact(key, operations);
        done++;
        total++;
        loyaltyUsers.add(entry.userId);
      } catch (e) {
        if (e.status !== 409) throw e;
      }
    }
    if (!done) break;
  }
  for (const userId of loyaltyUsers) {
    try {
      await samratDailyLoyalty(userId, key, Date.parse(round.startsAt));
    } catch (e) {
      console.error("Daily streak sync failed for settled draw: " + e.message);
    }
  }
  return total;
}

// One Telegram alert per newly created, settled draw. No schema changes required.
async function winningUsersForRound(round, key, independentDigit=null) {
  const users = new Set();
  let entries = 0;
  let cursor = null;
  for (let page = 0; page < 1000; page++) {
    const queries = [
      eq("roundId", round.roundId),
      eq("status", "won"),
      order("$createdAt", "asc"),
      lim(100),
    ];
    if (cursor) queries.push({ method: "cursorAfter", values: [cursor] });
    const batch = await rows("game_entries", queries, key);
    for (const entry of batch) {
      if (entryMatches(entry, round.winningNumber, independentDigit) && entry.userId) {
        users.add(entry.userId);
        entries++;
      }
    }
    if (batch.length < 100)
      return { winningUsers: users.size, winningEntries: entries };
    const next = batch[batch.length - 1]?.$id;
    if (!next || next === cursor) throw Error("Draw winner pagination stalled");
    cursor = next;
  }
  throw Error("Draw winner count exceeded pagination limit");
}

function drawResultTelegramText(round, stats, independentDigit=null) {
  const ended = new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  }).format(new Date(round.endsAt));
  return [
    "🎯 SAMRAT X-TREME | 20-MIN DRAW RESULT",
    "🕒 Draw ended: " + ended + " IST",
    "🏆 Winning Number: " + String(round.winningNumber).padStart(2, "0"),
    "Independent single digit: " + (validDigit(independentDigit)?independentDigit:"not available"),
    "👥 Winning Users: " + stats.winningUsers,
    "🎟 Winning Entries: " + stats.winningEntries,
    "✅ Result settled",
  ].join("\n");
}

async function lastResult(key) {
  const previous = roundFor(Date.now() - ROUND_MS);
  if (!roundIsDaytime(previous)) {
    let recovery;
    try {
      recovery = await recoverPendingRounds(key, previous.roundId);
    } catch (e) {
      console.error("Night recovery failed: " + e.message);
      recovery = { ok: false };
    }
    return {
      ok: true,
      available: false,
      roundId: previous.roundId,
      winningNumber: null,
      settledEntries: 0,
      nightBreak: nightBreakInfo(),
      recovery,
    };
  }
  let created = false;
  let r = await stored(previous.roundId, key);

  if (!r) {
    try {
      r = await request("POST", tablePath("game_rounds"), key, {
        rowId: previous.roundId,
        data: {
          roundId: previous.roundId,
          startAt: previous.startsAt,
          endsAt: previous.endsAt,
          settleAt: new Date().toISOString(),
          status: "settled",
          winningNumber: randomInt(0, 100),
        },
      });
      created = true;
    } catch (e) {
      if (e.status !== 409) throw e;
      r = await stored(previous.roundId, key);
    }
  }

  let independentDigit=null;
  if(valid(r)){
    try{
      independentDigit=await readIndependentDigit(r.roundId,key);
      if(!validDigit(independentDigit)&&await independentReady(key))independentDigit=await ensureIndependentDigit(r,key);
    }catch(e){console.error("Independent result: "+e.message);}
  }
  const settled = valid(r) ? await settleRound(r, key, independentDigit) : 0;
  if(valid(r)&&!validDigit(independentDigit)){
    try{independentDigit=await readIndependentDigit(r.roundId,key);}catch{}
  }
  let recovery;
  try {
    recovery = await recoverPendingRounds(key, previous.roundId);
  } catch (e) {
    console.error("Number draw recovery failed: " + e.message);
    recovery = { ok: false, error: "Recovery temporarily unavailable" };
  }
  // A unique game_rounds row is the idempotency marker: repeat page refreshes
  // and scheduled retries do not resend the same Telegram result.
  let drawAlert = null;
  if (created && valid(r)) {
    try {
      const stats = await winningUsersForRound(r, key, independentDigit);
      const telegramNotified = await sendVCTelegram(drawResultTelegramText(r, stats, independentDigit));
      drawAlert = { ...stats, telegramNotified };
      if (!telegramNotified) console.error("Draw Telegram alert not delivered: " + r.roundId);
    } catch (e) {
      console.error("Draw Telegram alert failed: " + e.message);
      drawAlert = { telegramNotified: false };
    }
  }
  return {
    ok: true,
    ...(drawAlert ? { drawAlert } : {}),
    available: valid(r),
    roundId: previous.roundId,
    winningNumber: valid(r) ? r.winningNumber : null,
    singleAvailable: validDigit(independentDigit),
    singleWinningNumber: validDigit(independentDigit)?independentDigit:null,
    settledEntries: settled,
    recovery,
  };
}

async function recoverPendingRounds(key, justProcessedRoundId) {
  const entries = await rows(
    "game_entries",
    [eq("status", "pending"), lim(100)],
    key
  );
  const cutoff = Date.now() - 10000;
  const candidates = new Map();

  for (const entry of entries) {
    const rid = entry.roundId;
    const match = typeof rid === "string" && /^r_(\d{17})$/.exec(rid);
    if (!match || rid === justProcessedRoundId) continue;
    const digits = match[1];
    const y = +digits.slice(0, 4),
      m = +digits.slice(4, 6);
    const d = +digits.slice(6, 8),
      h = +digits.slice(8, 10);
    const minute = +digits.slice(10, 12),
      sec = +digits.slice(12, 14);
    const millis = +digits.slice(14, 17);
    const startMs = Date.UTC(y, m - 1, d, h, minute, sec, millis);
    if (!Number.isFinite(startMs)) continue;
    const round = roundFor(startMs);
    if (
      round.roundId !== rid ||
      Date.parse(round.endsAt) > cutoff ||
      !roundCanRecover(round)
    )
      continue;
    candidates.set(rid, round);
  }

  let recoveredRounds = 0,
    recoveredEntries = 0;
  const flaggedRounds = [];
  for (const round of [...candidates.values()]
    .sort((a, b) => a.startsAt.localeCompare(b.startsAt))
    .slice(0, 2)) {
    let saved = await stored(round.roundId, key);
    if (!saved) {
      try {
        saved = await request("POST", tablePath("game_rounds"), key, {
          rowId: round.roundId,
          data: {
            roundId: round.roundId,
            startAt: round.startsAt,
            endsAt: round.endsAt,
            settleAt: new Date().toISOString(),
            status: "settled",
            winningNumber: randomInt(0, 100),
          },
        });
      } catch (e) {
        if (e.status !== 409) throw e;
        saved = await stored(round.roundId, key);
      }
    }
    if (!valid(saved)) {
      flaggedRounds.push(round.roundId);
      continue;
    }
    recoveredEntries += await settleRound(saved, key);
    recoveredRounds++;
  }
  return {
    ok: true,
    checkedPending: entries.length,
    scanLimitReached: entries.length === 100,
    recoveredRounds,
    recoveredEntries,
    flaggedRounds,
  };
}

async function placeEntry(user, b, key) {
  const single=b.drawMode==="single";
  if(b.drawMode!==undefined&&b.drawMode!=="exact"&&!single)return {ok:false,error:"Unknown draw mode"};
  const enabled=draw90Enabled();
  if(single&&!(await independentReady(key)))return {ok:false,error:"Independent digit game not active"};
  const current = roundFor(Date.now());
  const night = nightBreakInfo();
  if (night.closed || !roundIsDaytime(current))
    return {
      ok: false,
      error:
        "Night Break (1:00 AM – 10:00 AM IST). Entry opens at 10:00 AM.",
      nightBreak: true,
      nextOpensAt: night.nextOpensAt,
    };

  if (current.status !== "open" || b.roundId !== current.roundId)
    return { ok: false, error: "Round locked or changed. Refresh." };

  if (
    !Number.isInteger(b.number) ||
    b.number < 0 ||
    b.number > (single ? 9 : 99) ||
    !Number.isSafeInteger(b.stakeVC) ||
    b.stakeVC < 1 ||
    b.stakeVC > MAX_CUSTOM_VC
  )
    return { ok: false, error: "Invalid number or VC amount" };

  const r = await stored(current.roundId, key);
  if (r && r.status !== "open") return { ok: false, error: "Round closed" };

  const p = await profile(user, key);
  const spendable = p.wallet - safeReservedVC(p);
  if (spendable < b.stakeVC)
    return {
      ok: false,
      error:
        "Not enough available VC in your wallet for this entry.",
    };

  const hash=createHash("sha256").update(user+"|"+current.roundId+"|"+(single?"single":b.number)).digest("hex").slice(0,30);
  const id=(single?"sdi_":enabled?"e90_":"e_")+hash;
  if(single&&await drawEntryExists("s9_"+hash,key))return {ok:false,error:"Legacy digit entry already placed in this round"};
  if(!single&&await drawEntryExists((enabled?"e_":"e90_")+hash,key))
    return {ok:false,error:"Entry already placed for this number"};

  const beforeCommit = Date.now();
  const commitRound = roundFor(beforeCommit);
  if (
    nightBreakInfo(beforeCommit).closed ||
    !roundIsDaytime(commitRound) ||
    commitRound.roundId !== current.roundId ||
    commitRound.status !== "open"
  )
    return {
      ok: false,
      error: "Round closed or Night Break started. Refresh.",
    };

  try {
    await transact(key, [
      op("create", "game_entries", id, {
        roundId: current.roundId,
        userId: user,
        selectNumber: b.number,
        stakeVc: b.stakeVC,
        status: "pending",
        payoutVc: 0,
      }),
      op("decrement", "user_profiles", p.$id, {
        column: "wallet",
        value: b.stakeVC,
        min: 0,
      }),
    ]);
  } catch (e) {
    if (e.status === 409)
      return {
        ok: false,
        error: "Entry already placed or wallet changed. Refresh.",
      };
    throw e;
  }

  return {
    ok: true,
    committed: true,
    roundId: current.roundId,
    number: b.number,
    stakeVC: b.stakeVC,
    drawMode:single?'single':'exact',
    resultSource:single?'independent':'exact',
    multiplier:single?9:enabled?90:50,
  };
}

const INSTANT_GIFT_STATUS = "instant_pending";
const isInstantGiftRequest = (entry) =>
  entry?.status === INSTANT_GIFT_STATUS &&
  /^gc_[a-f0-9]{28}$/.test(entry.$id || "") &&
  entry.amount === 100;
function safeReservedVC(player) {
  const n = player?.unverifiedVC;
  if (n == null) return 0;
  if (!Number.isSafeInteger(n) || n < 0)
    throw Error("Invalid reserved VC balance");
  return n;
}
function giftDecisionOps(entry, decision, player, table) {
  const instant = entry.status === INSTANT_GIFT_STATUS;
  if (instant && !isInstantGiftRequest(entry))
    throw Error("Instant gift request details invalid");
  if (!instant && entry.status !== "pending")
    throw Error("Request already handled");
  const ops = [op("update", table, entry.$id, { status: decision })];
  if (instant) {
    if (!player) throw Error("Gift card player missing");
    const reserved = safeReservedVC(player);
    if (reserved < 100 || player.wallet < 100)
      throw Error("Gift card reserve mismatch; manual review required");
    ops.push(
      op("decrement", "user_profiles", player.$id, {
        column: "unverifiedVC",
        value: 100,
        min: 0,
      })
    );
    if (decision === "rejected")
      ops.push(
        op("decrement", "user_profiles", player.$id, {
          column: "wallet",
          value: 100,
          min: 0,
        })
      );
    if (reserved === 100)
      ops.push(
        op("update", "user_profiles", player.$id, { canWithdraw: true })
      );
  } else if (decision === "approved") {
    if (!player) throw Error("Player missing");
    ops.push(
      op("increment", "user_profiles", player.$id, {
        column: "wallet",
        value: entry.amount,
        max: 900000000,
      })
    );
  }
  return ops;
}

// Fixed free-coin campaign; no payment or cash redemption.
const SAMRAT_PROMO_CODE = "SAMRAT500";
const SAMRAT_PROMO_CONFIG = "promo-samrat500-config";
const SAMRAT_PROMO_LIMIT = 50;
const SAMRAT_PROMO_COINS = 500;
const promoSlotIds = Array.from({length:SAMRAT_PROMO_LIMIT}, (_,i)=>"promo-samrat500-"+String(i+1).padStart(2,"0"));
async function promoVoucherRow(id,key) {
  try { return await request("GET",tablePath("vouchers")+"/"+id,key); }
  catch(e){ if(e.status===404)return null; throw e; }
}
async function promoUsedSlots(key) {
  const found=await rows("vouchers",[
    {method:"equal",attribute:"$id",values:promoSlotIds},lim(SAMRAT_PROMO_LIMIT)
  ],key);
  return new Set(found.map(x=>x.$id));
}
async function adminSamratPromo(user,b,key) {
  if(!(process.env.ADMIN_USER_IDS||"").split(",").map(x=>x.trim()).includes(user))
    return {ok:false,error:"Admin only"};
  let cfg=await promoVoucherRow(SAMRAT_PROMO_CONFIG,key);
  if(!cfg && b.enablePromo===true){
    try{
      await transact(key,[op("create","vouchers",SAMRAT_PROMO_CONFIG,{
        code:"PROMO-CONFIG-SAMRAT500",coins:SAMRAT_PROMO_COINS,isRedeemed:true
      })]);
    }catch(e){if(e.status!==409)throw e;}
    cfg=await promoVoucherRow(SAMRAT_PROMO_CONFIG,key);
  }
  const used=await promoUsedSlots(key);
  return {ok:true,promo:{code:SAMRAT_PROMO_CODE,coins:SAMRAT_PROMO_COINS,limit:SAMRAT_PROMO_LIMIT,used:used.size,active:!!cfg}};
}
async function redeemSamratPromo(user,key) {
  if(!(await promoVoucherRow(SAMRAT_PROMO_CONFIG,key)))return {ok:false,error:"Promo code not active"};
  const player=await profile(user,key);
  const id="pr_"+createHash("sha256").update(SAMRAT_PROMO_CODE+"|"+user).digest("hex").slice(0,30);
  if(await samratGetLedger(id,key))return {ok:false,error:"Promo code already used"};
  for(let attempt=0;attempt<3;attempt++){
    const used=await promoUsedSlots(key);
    const slot=promoSlotIds.find(x=>!used.has(x));
    if(!slot)return {ok:false,error:"Promo code limit reached"};
    try{
      await transact(key,[
        op("create","voucher_redemptions",id,{code:SAMRAT_PROMO_CODE,userId:user,coins:SAMRAT_PROMO_COINS}),
        op("create","vouchers",slot,{code:slot.toUpperCase(),coins:SAMRAT_PROMO_COINS,isRedeemed:true,redeemedBy:user}),
        op("increment","user_profiles",player.$id,{column:"wallet",value:SAMRAT_PROMO_COINS,max:900000000})
      ]);
      return {ok:true,message:"Promo virtual coins credited",coinsAdded:SAMRAT_PROMO_COINS};
    }catch(e){
      if(e.status!==409)throw e;
      if(await samratGetLedger(id,key))return {ok:false,error:"Promo code already used"};
    }
  }
  return {ok:false,error:"Promo busy; please retry"};
}

async function redeemVoucher(user, b, key) {
  const code = typeof b.code === "string" ? b.code.trim().toUpperCase() : "";
  if(code===SAMRAT_PROMO_CODE)return redeemSamratPromo(user,key);

  if (!/^[A-Z0-9-]{8,64}$/.test(code))
    return { ok: false, error: "Enter a valid voucher code" };

  const found = await rows("vouchers", [eq("code", code), lim(2)], key);

  if (found.length !== 1)
    return { ok: false, error: "Invalid or unavailable voucher" };

  const voucher = found[0];
  if (voucher.isRedeemed !== false)
    return { ok: false, error: "Voucher already used or unavailable" };

  if (
    !Number.isSafeInteger(voucher.coins) ||
    voucher.coins < 1 ||
    voucher.coins > 100000
  )
    return { ok: false, error: "Voucher configuration invalid" };

  const player = await profile(user, key);

  try {
    await transact(key, [
      op("create", "voucher_redemptions", voucher.$id, {
        code,
        userId: user,
        coins: voucher.coins,
      }),
      op("update", "vouchers", voucher.$id, {
        isRedeemed: true,
        redeemedBy: user,
      }),
      op("increment", "user_profiles", player.$id, {
        column: "wallet",
        value: voucher.coins,
        max: 900000000,
      }),
    ]);
  } catch (e) {
    if (e.status === 409)
      return {
        ok: false,
        error: "Voucher already redeemed or wallet busy; please retry",
      };
    throw e;
  }

  return {
    ok: true,
    message: "Virtual coins credited",
    coinsAdded: voucher.coins,
  };
}

async function makeVouchers(user, b, key) {
  if(b.promoCode===SAMRAT_PROMO_CODE)return adminSamratPromo(user,b,key);
  const admins = (process.env.ADMIN_USER_IDS || "")
    .split(",")
    .map((x) => x.trim());
  if (!admins.includes(user)) return { ok: false, error: "Admin only" };
  const counts = b.quantities;
  if (!counts || typeof counts !== "object" || Array.isArray(counts))
    return { ok: false, error: "Invalid quantities" };
  const vouchers = [];
  for (const tier of [20, 50, 100, 200]) {
    const n = counts[String(tier)] ?? 0;
    if (!Number.isSafeInteger(n) || n < 0 || n > 50)
      return { ok: false, error: "Invalid quantity" };
    for (let i = 0; i < n; i++) {
      const code = "SX-" + randomBytes(12).toString("hex").toUpperCase();
      vouchers.push({ code, coins: tier });
    }
  }
  if (vouchers.length < 1 || vouchers.length > 50)
    return { ok: false, error: "Choose 1 to 50 vouchers total" };
  await transact(
    key,
    vouchers.map((v) =>
      op("create", "vouchers", v.code, {
        code: v.code,
        coins: v.coins,
        isRedeemed: false,
      })
    )
  );
  return { ok: true, vouchers };
}

async function unusedVouchers(user, key) {
  const admins = (process.env.ADMIN_USER_IDS || "")
    .split(",")
    .map((x) => x.trim());
  if (!admins.includes(user)) return { ok: false, error: "Admin only" };
  const found = await rows(
    "vouchers",
    [order("$createdAt", "desc"), lim(100)],
    key
  );
  return {
    ok: true,
    vouchers: found
      .filter((x) => x.isRedeemed === false)
      .map((x) => ({ code: x.code, coins: x.coins })),
    limit: 100,
  };
}

// SMS OTP is delivered by APITxT; verification and one-time VC grants remain server-side.
async function deliverApitxtOtp(phone, code) {
  const authkey = process.env.APITXT_SMS_AUTHKEY || "";
  if (!authkey) throw Error("APITxT SMS key not configured. Ask the admin.");
  const body = new URLSearchParams({
    authkey,
    mobile: phone.replace(/^\+/, ""),
    otp: code,
    channel: "sms",
  });
  if (process.env.APITXT_SMS_TEMPLATE_ID)
    body.set("template_id", process.env.APITXT_SMS_TEMPLATE_ID);
  return new Promise((resolve, reject) => {
    const req = https.request("https://apitxt.com/api/sendOTP", {
      method: "POST",
      timeout: 15000,
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Content-Length": Buffer.byteLength(body.toString()),
        Accept: "application/json",
      },
    }, (response) => {
      let raw = "";
      response.on("data", part => {
        raw += part;
        if (raw.length > 20000) response.destroy(Error("SMS gateway response too large"));
      });
      response.on("end", () => {
        let parsed;
        try { parsed = JSON.parse(raw); }
        catch { return reject(Error("Invalid SMS gateway response")); }
        if (response.statusCode < 200 || response.statusCode >= 300 ||
            String(parsed.status || "").toLowerCase() !== "success")
          return reject(Error("SMS gateway rejected this OTP request. Check APITxT SMS access and credits."));
        resolve();
      });
    });
    req.on("timeout", () => req.destroy(Error("SMS gateway timeout")));
    req.on("error", () => reject(Error("SMS gateway unavailable. Please try later.")));
    req.end(body.toString());
  });
}

function smsOtpService(key) {
  const table = "phone_otp_challenges";
  const basePath = tablePath(table);
  return createOtpService({
    secret: process.env.SAMRAT_SMS_OTP_SECRET,
    authUser: uid => request("GET", "/users/" + encodeURIComponent(uid), key),
    readRecord: async rowId => {
      try { return await request("GET", basePath + "/" + encodeURIComponent(rowId), key); }
      catch (e) { if (e.status === 404) return null; throw e; }
    },
    writeRecord: (rowId, data, exists) => request(
      exists ? "PATCH" : "POST",
      exists ? basePath + "/" + encodeURIComponent(rowId) : basePath,
      key,
      exists ? { data } : { rowId, data },
    ),
    sendSms: deliverApitxtOtp,
  });
}

// India has a fixed UTC+05:30 offset, so day boundaries need no DST handling.
function istDayStartMs(utcMs = Date.now()) {
  const dayMs = 24 * 60 * 60 * 1000;
  return Math.floor((utcMs + IST_OFFSET_MS) / dayMs) * dayMs - IST_OFFSET_MS;
}

// Anonymous visitor analytics: one hashed row per browser across all time.
// Appwrite updates $updatedAt when an existing browser returns on a new IST day.
// This lets us count today's active browsers without creating a second table,
// rewriting firstSeenAt, or collecting IP addresses and user identities.
async function trackSiteVisit(body, key) {
  const browserId = typeof body.browserId === "string" ? body.browserId.trim() : "";
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(browserId))
    return { ok: false, error: "Invalid browser identifier" };
  const digest = createHash("sha256").update(PROJECT + ":browser:" + browserId).digest("hex");
  const rowId = "visitor_" + digest.slice(0, 28);
  const visitorTablePath = tablePath("site_visitors");
  const rowPath = visitorTablePath + "/" + encodeURIComponent(rowId);
  try {
    await request("POST", visitorTablePath, key, { rowId, data: { firstSeenAt: new Date().toISOString() } });
    return { ok: true, created: true };
  } catch (e) {
    if (e.status !== 409) throw e;
    const existing = await request("GET", rowPath, key);
    // Only one update per browser per IST day; total rows remain unchanged.
    if (!(Date.parse(existing.$updatedAt) >= istDayStartMs())) {
      await request("PATCH", rowPath, key, {
        data: { firstSeenAt: existing.firstSeenAt || existing.$createdAt },
      });
    }
    return { ok: true, created: false };
  }
}

const dashboardIsAdmin = (user) =>
  typeof user === "string" &&
  (process.env.ADMIN_USER_IDS || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
    .includes(user);

// Count using metadata and at most one returned row per query. If Appwrite
// caps the total, split the date interval until each count is below the cap.
// Never fall back to downloading the full visitor table.
const VISITOR_COUNT_CAP = 5000;
const VISITOR_METRICS_CACHE_MS = 5 * 60 * 1000;
let visitorMetricsCached = null;
let visitorMetricsPending = null;

async function countVisitorRange(key, attribute, startMs, endMs) {
  const pending = [[startMs, endMs]];
  let total = 0;
  let queriesUsed = 0;
  while (pending.length) {
    const [start, end] = pending.pop();
    if (start >= end) continue;
    if (++queriesUsed > 40) throw Error("Visitor count query budget exceeded");
    const queries = [
      gte(attribute, new Date(start).toISOString()),
      { method: "lessThan", attribute, values: [new Date(end).toISOString()] },
      order(attribute, "asc"),
      lim(1),
      { method: "select", values: ["$id", attribute] },
    ];
    const data = await request("GET", tablePath("site_visitors", queries) + "&total=true", key);
    if (!Number.isSafeInteger(data.total) || data.total < 0 || !Array.isArray(data.rows))
      throw Error("Invalid visitor total");
    if (data.total < VISITOR_COUNT_CAP) {
      total += data.total;
      continue;
    }
    const first = Date.parse(data.rows[0]?.[attribute]);
    if (!Number.isFinite(first) || first < start || first >= end || end - first < 2)
      throw Error("Visitor count cannot be resolved within query budget");
    const mid = first + Math.floor((end - first) / 2);
    pending.push([first, mid], [mid, end]);
  }
  return total;
}

async function queryVisitorMetrics(key, nowMs = Date.now()) {
  const end = nowMs + 1;
  const [totalVisitors, todayVisitors] = await Promise.all([
    countVisitorRange(key, "$createdAt", 0, end),
    countVisitorRange(key, "$updatedAt", istDayStartMs(nowMs), end),
  ]);
  return { todayVisitors, totalVisitors, countedAt: new Date(nowMs).toISOString() };
}

async function cachedVisitorMetrics(key) {
  const now = Date.now();
  if (visitorMetricsCached && now - visitorMetricsCached.at < VISITOR_METRICS_CACHE_MS)
    return visitorMetricsCached.data;
  if (visitorMetricsPending) return visitorMetricsPending;
  const pending = queryVisitorMetrics(key);
  visitorMetricsPending = pending;
  try {
    const data = await pending;
    visitorMetricsCached = { at: Date.now(), data };
    return data;
  } catch (e) {
    if (visitorMetricsCached) return visitorMetricsCached.data;
    throw e;
  } finally {
    if (visitorMetricsPending === pending) visitorMetricsPending = null;
  }
}

async function adminVisitorMetrics(user, key) {
  if (!dashboardIsAdmin(user))
    return { ok: false, error: "Admin access denied" };
  return { ok: true, ...(await cachedVisitorMetrics(key)) };
}

// Public aggregate counts only; never expose player records or private details.
// The 5,000+ visitor total uses bounded aggregate queries and process cache.
async function publicSiteStats(key) {
  const [visitorStats, players] = await Promise.all([
    cachedVisitorMetrics(key),
    adminSnapshot("user_profiles", [lim(1)], key),
  ]);
  if (!Number.isSafeInteger(players.total))
    throw Error("Registered player count is temporarily unavailable");
  return {
    ok: true,
    totalVisitors: visitorStats.totalVisitors,
    totalPlayers: players.total,
    countedAt: visitorStats.countedAt,
  };
}

async function adminSnapshot(table, queries, key) {
  const data = await request("GET", tablePath(table, queries), key);
  return {
    total: Number.isSafeInteger(data.total) ? data.total : null,
    rows: Array.isArray(data.rows) ? data.rows : [],
  };
}

async function adminDashboard(user, key) {
  if (!dashboardIsAdmin(user))
    return { ok: false, error: "Admin access denied" };

  const todayStartIST = new Date(istDayStartMs()).toISOString();
  const items = [
    ["players", "user_profiles", [order("$createdAt", "desc"), lim(40)]],
    // Count completed new-player registrations, not anonymous/unfinished Auth accounts.
    ["todaySignups", "user_profiles", [gte("$createdAt", todayStartIST), lim(1)]],
    ["todayVisitors", "site_visitors", [gte("$updatedAt", todayStartIST), lim(1)]],
    ["visitors", "site_visitors", [lim(1)]],
    ["vouchers", "vouchers", [order("$createdAt", "desc"), lim(60)]],
    ["unused", "vouchers", [eq("isRedeemed", false), lim(1)]],
    ["redeemed", "vouchers", [eq("isRedeemed", true), lim(1)]],
    ["rounds", "game_rounds", [order("$createdAt", "desc"), lim(8)]],
    ["games", "game_scores", [order("$createdAt", "desc"), lim(8)]],
  ];
  const results = await Promise.allSettled(
    items.map(async ([name, table, query]) => [
      name,
      await adminSnapshot(table, query, key),
    ])
  );
  const data = {};
  const warnings = [];
  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    if (result.status === "fulfilled") {
      const [name, value] = result.value;
      data[name] = value;
    } else {
      warnings.push(items[i][0]);
    }
  }

  return {
    ok: true,
    stats: {
      players: data.players?.total ?? null,
      todaySignups: data.todaySignups?.total ?? null,
      todayVisitors: data.todayVisitors?.total ?? null,
      visitors: data.visitors?.total ?? null,
      vouchers: data.vouchers?.total ?? null,
      unused: data.unused?.total ?? null,
      redeemed: data.redeemed?.total ?? null,
    },
    players: (data.players?.rows || []).map((x) => ({
      userId: x.userId,
      name: x.name,
      email: x.email,
      wallet: x.wallet,
      wins: x.wins,
      losses: x.losses,
      rounds: x.rounds,
    })),
    vouchers: (data.vouchers?.rows || []).map((x) => ({
      code: x.code,
      coins: x.coins,
      isRedeemed: x.isRedeemed,
      redeemedBy: x.redeemedBy,
      createdAt: x.$createdAt,
    })),
    rounds: (data.rounds?.rows || []).map((x) => ({
      roundId: x.roundId,
      status: x.status,
      winningNumber: x.winningNumber,
      endsAt: x.endsAt,
    })),
    games: (data.games?.rows || []).map((x) => ({
      userId: x.userId,
      gameId: x.gameId,
      score: x.score,
      playedAt: x.playedAt || x.$createdAt,
      verified: x.verified,
    })),
    warnings,
  };
}

async function adminRoundReport(user, b, key) {
  if (!dashboardIsAdmin(user))
    return { ok: false, error: "Admin access denied" };

  const roundId = typeof b.roundId === "string" ? b.roundId.trim() : "";
  if (!/^r_\d{17}$/.test(roundId))
    return { ok: false, error: "Invalid round ID" };

  const round = await stored(roundId, key);
  if (!valid(round))
    return { ok: false, error: "Winning result unavailable for this round" };

  const drawMode=b.drawMode??"all";
  if(!["all","exact","single"].includes(drawMode))return {ok:false,error:"Invalid report mode"};
  const all = [];
  let cursor = null;
  for (let page = 0; page < 31; page++) {
    const queries = [
      eq("roundId", roundId),
      order("$createdAt", "asc"),
      lim(100),
    ];
    if (cursor) queries.push({ method: "cursorAfter", values: [cursor] });
    const batch = await rows("game_entries", queries, key);
    if (all.length + batch.length > 3000)
      return {
        ok: false,
        error: "Report exceeds 3000 entries; use a paginated export",
      };
    all.push(...batch);
    if (batch.length < 100) break;
    const next = batch[batch.length - 1]?.$id;
    if (!next || next === cursor)
      return { ok: false, error: "Report pagination incomplete; retry" };
    cursor = next;
    if (page === 30)
      return { ok: false, error: "Report pagination limit reached" };
  }

  const selected=all.filter(e=>drawMode==="all"||(drawMode==="single" ? isSingleDigitEntry(e) : !isSingleDigitEntry(e)));
  const winner = round.winningNumber;
  let independentDigit=null;
  if(drawMode!=="exact"){try{independentDigit=await readIndependentDigit(roundId,key);}catch(e){return {ok:false,error:"Independent result unavailable: "+e.message};}}
  const allPlayerIds = new Set();
  const winners = new Map();
  const nearMissPlayers = new Set();
  let nearMissEntries = 0,
    nearMissPayoutVC = 0;
  let totalStakedVC = 0,
    winningEntries = 0,
    winningStakedVC = 0;
  let expectedPayoutVC = 0,
    creditedPayoutVC = 0;
  let pendingEntries = 0,
    winningPendingEntries = 0,
    inconsistencies = 0;

  for (const entry of selected) {
    const stake = entry.stakeVc;
    if (
      !Number.isSafeInteger(stake) ||
      (stake < 1 && !samratIsFreeEntry(entry, round)) ||
      !Number.isInteger(entry.selectNumber) ||
      entry.selectNumber < 0 ||
      entry.selectNumber > 99 ||
      typeof entry.userId !== "string" ||
      !entry.userId
    )
      return { ok: false, error: "Invalid entry data; report needs review" };

    totalStakedVC += stake;
    allPlayerIds.add(entry.userId);
    if (entry.status === "pending") pendingEntries++;
    if(isIndependentDigitEntry(entry)&&!validDigit(independentDigit)){if(entry.status!=="pending")inconsistencies++;continue;}
    const won = entryMatches(entry,winner,independentDigit);
    if (!won) {
      if (
        !isSingleDigitEntry(entry) &&
        entry.status === "lost" &&
        entry.payoutVc === 10 &&
        Math.abs(entry.selectNumber - winner) === 1
      ) {
        nearMissEntries++;
        nearMissPayoutVC += 10;
        nearMissPlayers.add(entry.userId);
      }
      if (entry.status !== "lost" && entry.status !== "pending")
        inconsistencies++;
      continue;
    }

    winningEntries++;
    winningStakedVC += stake;
    const payout =
      entry.status === "won" &&
      Number.isSafeInteger(entry.payoutVc) &&
      ((entryMultiplier(entry)===50 && entry.payoutVc === stake * 8) ||
        (samratIsFreeEntry(entry, round) && entry.payoutVc === 160))
        ? entry.payoutVc
        : samratIsFreeEntry(entry, round)
        ? FREE_FINALE_WIN_VC
        : stake * entryMultiplier(entry);
    expectedPayoutVC += payout;
    if (!winners.has(entry.userId))
      winners.set(entry.userId, {
        userId: entry.userId,
        entries: 0,
        stakedVC: 0,
        expectedPayoutVC: 0,
        creditedPayoutVC: 0,
        pendingEntries: 0,
        issues: 0,
      });
    const player = winners.get(entry.userId);
    player.entries++;
    player.stakedVC += stake;
    player.expectedPayoutVC += payout;
    if (entry.status === "won" && entry.payoutVc === payout) {
      creditedPayoutVC += payout;
      player.creditedPayoutVC += payout;
    } else if (entry.status === "pending") {
      winningPendingEntries++;
      player.pendingEntries++;
    } else {
      inconsistencies++;
      player.issues++;
    }
  }

  const players = [...winners.values()].sort(
    (a, b) =>
      b.expectedPayoutVC - a.expectedPayoutVC ||
      a.userId.localeCompare(b.userId)
  );
  return {
    ok: true,
    roundId,
    drawMode,
    winningNumber: drawMode==="single"?(validDigit(independentDigit)?independentDigit:null):winner,
    legacyDigitEntries: selected.filter(isLegacyDigitEntry).length,
    legacyDigitResult: selected.some(isLegacyDigitEntry)?winner%10:null,
    endsAt: round.endsAt,
    totalPlayers: allPlayerIds.size,
    totalEntries: selected.length,
    totalStakedVC,
    winningPlayers: players.length,
    winningEntries,
    winningStakedVC,
    expectedPayoutVC,
    creditedPayoutVC,
    unpaidPayoutVC: expectedPayoutVC - creditedPayoutVC,
    pendingEntries,
    winningPendingEntries,
    nearMissEntries,
    nearMissPayoutVC,
    nearMissPlayers: nearMissPlayers.size,
    inconsistencies,
    players: players.slice(0, 100),
    detailsTruncated: players.length > 100,
  };
}

async function adminFindPlayer(user, b, key) {
  if (!dashboardIsAdmin(user))
    return { ok: false, error: "Admin access denied" };
  const target = typeof b.userId === "string" ? b.userId.trim() : "";
  if (!/^[a-zA-Z0-9._-]{1,36}$/.test(target))
    return { ok: false, error: "Invalid Player ID" };
  const matching = await rows(
    "user_profiles",
    [eq("userId", target), lim(2)],
    key
  );
  return {
    ok: true,
    players: matching.map((x) => ({
      userId: x.userId,
      name: x.name,
      email: x.email,
      wallet: x.wallet,
      wins: x.wins,
      losses: x.losses,
      rounds: x.rounds,
    })),
  };
}

async function grantCoins(admin, b, key) {
  const allowed = (process.env.ADMIN_USER_IDS || "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

  if (!allowed.includes(admin))
    return { ok: false, error: "Admin access denied" };

  if (
    typeof b.targetUserId !== "string" ||
    !b.targetUserId.trim() ||
    !Number.isSafeInteger(b.amount) ||
    b.amount < 1 ||
    b.amount > 100000
  )
    return {
      ok: false,
      error: "Invalid user or amount (1-100000)",
    };

  const p = await profile(b.targetUserId.trim(), key);
  await transact(key, [
    op("increment", "user_profiles", p.$id, {
      column: "wallet",
      value: b.amount,
      max: 900000000,
    }),
  ]);

  return {
    ok: true,
    message: "Virtual coins credited",
    targetUserId: b.targetUserId,
    amount: b.amount,
  };
}

const vcRequestTable = () => {
  const table = (process.env.VC_REQUESTS_TABLE_ID || "vc_requests").trim();
  if (!/^[a-zA-Z0-9._-]{1,36}$/.test(table)) {
    throw Error("Invalid VC requests table configuration");
  }
  return table;
};

function telegramApi(method, payload) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return Promise.resolve(false);
  const body = JSON.stringify(payload);
  return new Promise((resolve) => {
    const r = https.request(
      "https://api.telegram.org/bot" + token + "/" + method,
      {
        method: "POST",
        timeout: 12000,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        },
      },
      (response) => {
        let raw = "";
        response.on("data", (chunk) => {
          raw += chunk;
          if (raw.length > 64000) response.destroy();
        });
        response.on("end", () => {
          try {
            const answer = JSON.parse(raw);
            resolve(
              response.statusCode >= 200 &&
                response.statusCode < 300 &&
                answer.ok === true
            );
          } catch {
            resolve(false);
          }
        });
      }
    );
    r.on("timeout", () => {
      r.destroy();
      resolve(false);
    });
    r.on("error", () => resolve(false));
    r.end(body);
  });
}

async function sendVCTelegram(message, replyMarkup) {
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!chatId) return false;
  const payload = { chat_id: chatId, text: message };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return telegramApi("sendMessage", payload);
}

async function requestVC(user, b, key) {
  const amount = Number(b.amount);
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > MAX_CUSTOM_VC)
    return { ok: false, error: "Choose a whole VC amount from 1 to 100000" };

  const table = vcRequestTable();
  const player = await profile(user, key);

  let latest;
  try {
    latest = await rows(table, [order("$createdAt", "desc"), lim(100)], key);
  } catch (e) {
    if ([400, 404].includes(e.status))
      return {
        ok: false,
        error:
          "VC requests table unavailable. Check game-wallet VC_REQUESTS_TABLE_ID.",
      };
    throw e;
  }
  const pending = latest.find(
    (row) => row.userId === user && row.status === "pending"
  );
  if (pending)
    return {
      ok: true,
      created: false,
      requestId: pending.$id,
      amount: pending.amount,
      status: "pending",
      telegramNotified: null,
      message: "Your earlier VC request is still pending admin review",
    };

  // Each approved or rejected request must allow a new one immediately,
  // even within the same 20-minute draw. Pending requests still block duplicates.
  const requestId = "vcr_" + randomBytes(16).toString("hex");
  let row;
  try {
    row = await request("POST", tablePath(table), key, {
      rowId: requestId,
      data: { userId: user, amount, status: "pending" },
    });
  } catch (e) {
    if (e.status === 409) {
      const existing = await request(
        "GET",
        tablePath(table) + "/" + requestId,
        key
      );
      return {
        ok: true,
        created: false,
        requestId,
        amount: existing.amount,
        status: existing.status,
        telegramNotified: null,
        message: "Request already recorded in this interval",
      };
    }
    if ([400, 404].includes(e.status))
      return {
        ok: false,
        error:
          "VC requests table could not accept this request. Check table ID and columns.",
      };
    throw e;
  }

  const message = [
    "SAMRAT X-TREME | NEW VC REQUEST",
    "Request ID: " + vcClean(row.$id),
    "Player: " + vcClean(player.name),
    "Player ID: " + vcClean(user),
    "Email: " + vcClean(player.email),
    "Requested: " + amount + " VC",
    "Current wallet: " + player.wallet + " VC",
    "Status: PENDING",
    "Review (admin login): https://samratxtreme.online/admin-vc-requests.html",
  ].join("\n");

  const replyMarkup = {
    inline_keyboard: [
      [
        {
          text: "✅ Approve (+" + amount + " VC)",
          callback_data: "vc_approve:" + row.$id,
        },
        {
          text: "❌ Reject",
          callback_data: "vc_reject:" + row.$id,
        },
      ],
    ],
  };

  const telegramNotified = await sendVCTelegram(message, replyMarkup);
  return {
    ok: true,
    created: true,
    requestId: row.$id,
    amount,
    status: "pending",
    telegramNotified,
    message: "Request saved for admin approval",
  };
}

async function adminListVCRequests(user, key) {
  if (!dashboardIsAdmin(user))
    return { ok: false, error: "Admin access denied" };
  const table = vcRequestTable();
  const found = await rows(table, [order("$createdAt", "desc"), lim(100)], key);
  const requests = found.map((row) => ({
    requestId: row.$id,
    userId: row.userId,
    amount: row.amount,
    status: row.status,
    createdAt: row.$createdAt,
  }));
  return {
    ok: true,
    requests,
    limit: 100,
    pending: requests.filter((r) =>
      ["pending", INSTANT_GIFT_STATUS].includes(r.status)
    ).length,
  };
}

async function adminDecideVCRequest(user, b, key) {
  if (!dashboardIsAdmin(user))
    return { ok: false, error: "Admin access denied" };
  const requestId = typeof b.requestId === "string" ? b.requestId.trim() : "";
  const decision = b.decision;
  if (
    !/^[a-zA-Z0-9._-]{1,36}$/.test(requestId) ||
    !["approved", "rejected"].includes(decision)
  )
    return { ok: false, error: "Invalid request ID or decision" };

  const table = vcRequestTable();
  const entry = await request("GET", tablePath(table) + "/" + requestId, key);
  if (!["pending", INSTANT_GIFT_STATUS].includes(entry.status))
    return { ok: false, error: "Request already handled: " + entry.status };
  if (
    !Number.isSafeInteger(entry.amount) ||
    entry.amount < 1 ||
    entry.amount > 100000 ||
    typeof entry.userId !== "string" ||
    !/^[a-zA-Z0-9._-]{1,36}$/.test(entry.userId)
  )
    return { ok: false, error: "Request details invalid; no credit made" };

  const instant = isInstantGiftRequest(entry);
  const player =
    instant || decision === "approved"
      ? await profile(entry.userId, key)
      : null;
  const operations = giftDecisionOps(entry, decision, player, table);

  try {
    await transact(key, operations);
  } catch (e) {
    if (e.status === 409)
      return {
        ok: false,
        error:
          "Request was handled or wallet changed. Refresh before trying again.",
      };
    throw e;
  }

  const telegramNotified = await sendVCTelegram(
    [
      "SAMRAT X-TREME | VC REQUEST " + decision.toUpperCase(),
      "Request ID: " + vcClean(requestId),
      "Player ID: " + vcClean(entry.userId),
      "Amount: " + entry.amount + " VC",
      instant
        ? decision === "approved"
          ? "100 earlier credited VC unlocked; no second credit."
          : "Previously locked 100 VC reversed."
        : decision === "approved"
        ? "Coins credited once in the same database transaction."
        : "No coins credited.",
    ].join("\n")
  );

  return {
    ok: true,
    requestId,
    userId: entry.userId,
    amount: entry.amount,
    status: decision,
    telegramNotified,
  };
}

const vcClean = (value) =>
  String(value ?? "")
    .replace(/[<>]/g, "")
    .slice(0, 160);

async function submitGiftCard(user, b, key) {
  const rawCode = typeof b.code === "string" ? b.code.trim().toUpperCase() : "";
  const cleanPin = rawCode.replace(/[^A-Z0-9]/g, "");
  if (cleanPin.length !== 14 || !/^[A-Z0-9]{14}$/.test(cleanPin))
    return { ok: false, error: "Please enter a valid 14-character PIN format" };

  const SLABS = { 10: 100, 50: 500, 100: 1000, 200: 2000, 500: 5000 };
  const amountInr = Number(b.amount);
  const coins = SLABS[amountInr];
  if (!coins) return { ok: false, error: "Invalid gift card amount" };

  const table = vcRequestTable();
  const player = await profile(user, key);
  const requestId =
    "gc_" + createHash("sha256").update(cleanPin).digest("hex").slice(0, 28);
  const instant = amountInr === 10;
  let row;
  try {
    if (instant) {
      if (safeReservedVC(player) !== 0)
        return {
          ok: false,
          error: "Existing ₹10 instant credit is awaiting admin verification.",
        };
      if (
        typeof player.canWithdraw !== "boolean" ||
        !Number.isSafeInteger(player.unverifiedVC)
      )
        return {
          ok: false,
          error:
            "Admin setup required: add canWithdraw and unverifiedVC columns in user_profiles.",
        };
      await transact(key, [
        op("create", table, requestId, {
          userId: user,
          amount: coins,
          status: INSTANT_GIFT_STATUS,
        }),
        op("increment", "user_profiles", player.$id, {
          column: "wallet",
          value: 100,
          max: 900000000,
        }),
        op("increment", "user_profiles", player.$id, {
          column: "unverifiedVC",
          value: 100,
          max: 900000000,
        }),
        op("update", "user_profiles", player.$id, { canWithdraw: false }),
      ]);
      row = { $id: requestId };
    } else {
      row = await request("POST", tablePath(table), key, {
        rowId: requestId,
        data: { userId: user, amount: coins, status: "pending" },
      });
    }
  } catch (e) {
    if (e.status === 409)
      return {
        ok: false,
        error: "Gift Card PIN already submitted or wallet busy; please refresh.",
      };
    throw e;
  }

  const formattedPin =
    cleanPin.slice(0, 4) +
    "-" +
    cleanPin.slice(4, 10) +
    "-" +
    cleanPin.slice(10);
  const message = [
    "🎁 AMAZON PAY GIFT CARD VERIFICATION",
    "Request ID: " + vcClean(row.$id),
    "Player: " + vcClean(player.name) + " (" + vcClean(player.email) + ")",
    "Player ID: " + vcClean(user),
    "Claimed pack: ₹" + amountInr + " => " + coins + " VC",
    "14-Char PIN: " + formattedPin,
    instant
      ? "100 VC VISIBLE, LOCKED from gameplay until verified."
      : "PENDING: NO VC credited yet.",
    "Claim and authenticate the real PIN before approval.",
  ].join("\n");
  const replyMarkup = {
    inline_keyboard: [
      [
        {
          text: instant
            ? "✅ Verify ₹10 (UNLOCK VC)"
            : "✅ Approve (+" + coins + " VC)",
          callback_data: "vc_approve:" + row.$id,
        },
        {
          text: instant ? "❌ Reject (REVERSE VC)" : "❌ Reject",
          callback_data: "vc_reject:" + row.$id,
        },
      ],
    ],
  };
  const telegramNotified = await sendVCTelegram(message, replyMarkup);
  return {
    ok: true,
    requestId: row.$id,
    coins,
    instantCredited: instant,
    reservedVC: instant ? 100 : 0,
    telegramNotified,
    message: instant
      ? "100 VC visible in wallet, locked until Gift Card is verified."
      : "₹50+ packs subah 9:00 AM se pehle verify hokar wallet mein add honge",
  };
}

async function handleTelegramWebhook(cb, key) {
  const adminChatId = String(process.env.TELEGRAM_CHAT_ID || "").trim();
  const fromChatId = String(cb.message?.chat?.id || "").trim();
  if (!adminChatId || fromChatId !== adminChatId) {
    return { ok: false, error: "Unauthorized Telegram chat" };
  }

  const dataStr = String(cb.data || "");
  const [cmd, requestId] = dataStr.split(":");
  if (
    !["vc_approve", "vc_reject"].includes(cmd) ||
    !/^[a-zA-Z0-9._-]{1,36}$/.test(requestId || "")
  ) {
    return { ok: true };
  }

  const decision = cmd === "vc_approve" ? "approved" : "rejected";
  const table = vcRequestTable();
  const entry = await request("GET", tablePath(table) + "/" + requestId, key);

  let statusLine = "";
  if (!["pending", INSTANT_GIFT_STATUS].includes(entry.status)) {
    statusLine = "\n\n⚠️ Already " + entry.status.toUpperCase();
  } else {
    const instant = isInstantGiftRequest(entry);
    const player =
      instant || decision === "approved"
        ? await profile(entry.userId, key)
        : null;
    const operations = giftDecisionOps(entry, decision, player, table);
    await transact(key, operations);
    statusLine = instant
      ? decision === "approved"
        ? "\n\n✅ VERIFIED: 100 previously credited VC unlocked; no double credit."
        : "\n\n❌ REJECTED: 100 locked VC reversed."
      : decision === "approved"
      ? "\n\n✅ APPROVED (+" + entry.amount + " VC credited)"
      : "\n\n❌ REJECTED (No coins credited)";
  }

  await telegramApi("answerCallbackQuery", {
    callback_query_id: cb.id,
    text: decision === "approved" ? "Approved & Coins Added!" : "Rejected!",
  });

  if (cb.message?.message_id) {
    await telegramApi("editMessageText", {
      chat_id: fromChatId,
      message_id: cb.message.message_id,
      text: (cb.message.text || "") + statusLine,
    });
  }

  return { ok: true, status: decision };
}

// ============================================================================
// TELEGRAM ADMIN COMMANDS (/pay, /paisa, /code, /vc)
// ============================================================================

async function handleTelegramAdminCommand(msg, key) {
  const adminChatId = String(process.env.TELEGRAM_CHAT_ID || "").trim();
  const chatId = String(msg?.chat?.id || "").trim();
  const text = String(msg?.text || "").trim();

  if (!adminChatId || chatId !== adminChatId || !text.startsWith("/")) {
    return { ok: true };
  }

  const parts = text.split(/\s+/);
  const cmd = parts[0].toLowerCase().split("@")[0];

  if (cmd === "/help" || cmd === "/start") {
    await sendVCTelegram(
      [
        "🤖 SAMRAT X-TREME ADMIN COMMANDS",
        "",
        "1️⃣ InstentPayment Link:",
        "/pay 100 8287499285",
        "/pay 100 8287499285 USER_ID  (Auto VC credit ke liye)",
        "",
        "2️⃣ PaisaPay Link:",
        "/paisa 300 8287499285",
        "/paisa 300 8287499285 USER_ID",
        "",
        "3️⃣ Free Voucher Code Banayein:",
        "/code 1000",
        "",
        "4️⃣ Direct Wallet Credit:",
        "/vc USER_ID 1000",
      ].join("\n")
    );
    return { ok: true };
  }

  if (cmd === "/pay") {
    const amountInr = Number(parts[1]);
    const mobile = String(parts[2] || "8287499285").replace(/\D/g, "");
    const targetUserId = String(parts[3] || "").trim();

    if (!Number.isFinite(amountInr) || amountInr < 100 || amountInr > 50000) {
      await sendVCTelegram("⚠️ Sahi format: /pay 100 8287499285");
      return { ok: true };
    }
    if (!/^[6-9]\d{9}$/.test(mobile)) {
      await sendVCTelegram("⚠️ Valid 10-digit mobile number daalein.");
      return { ok: true };
    }

    try {
      const coins = Math.round(amountInr * 10);
      const orderId =
        "IP_" + Date.now() + "_" + randomBytes(4).toString("hex").toUpperCase();
      const bearer = await instentGetToken();
      const resHttp = await postViaStaticProxy(
        `${INSTENT_BASE}/api/v1/payin/create`,
        JSON.stringify({
          order_id: orderId,
          amount: Number(amountInr.toFixed(2)),
          name: "Samrat Player",
          email: "player@samratxtreme.online",
          mobile,
        }),
        {
          "Content-Type": "application/json",
          Authorization: `Bearer ${bearer}`,
        }
      );
      const gw = JSON.parse(resHttp.raw);
      const payUrl = gw?.data?.payment_url || gw?.data?.intent;
      if (gw?.status !== 1 || !payUrl) {
        await sendVCTelegram(
          "❌ InstentPayment Error: " + (gw?.message || "Link generate failed")
        );
        return { ok: true };
      }

      if (targetUserId && /^[a-zA-Z0-9._-]{1,36}$/.test(targetUserId)) {
        try {
          await request("POST", tablePath(vcRequestTable()), key, {
            rowId: orderId,
            data: { userId: targetUserId, amount: coins, status: "ip_pending" },
          });
        } catch {}
      }

      await sendVCTelegram(
        [
          "⚡ INSTENTPAYMENT UPI LINK READY",
          "Amount: ₹" + amountInr.toFixed(2) + " (" + coins + " VC)",
          "Order ID: " + orderId,
          targetUserId ? "Auto-Credit User: " + targetUserId : "Mode: Manual Voucher after pay",
          "",
          "👇 Link forward karein:",
          payUrl,
        ].join("\n")
      );
    } catch (err) {
      await sendVCTelegram("❌ Error: " + err.message);
    }
    return { ok: true };
  }

  if (cmd === "/paisa") {
    const amountInr = Number(parts[1]);
    const mobile = String(parts[2] || "8287499285").replace(/\D/g, "");
    const targetUserId = String(parts[3] || "").trim();
    const token = process.env.PAISAPAY_TOKEN;
    const secretKey = process.env.PAISAPAY_SECRET_KEY;

    if (!token || !secretKey) {
      await sendVCTelegram("⚠️ PaisaPay keys Appwrite mein set nahi hain.");
      return { ok: true };
    }
    if (!Number.isFinite(amountInr) || amountInr < 300 || amountInr > 50000) {
      await sendVCTelegram("⚠️ PaisaPay minimum ₹300 hai. Format: /paisa 300 8287499285");
      return { ok: true };
    }
    if (!/^[6-9]\d{9}$/.test(mobile)) {
      await sendVCTelegram("⚠️ Valid 10-digit mobile number daalein.");
      return { ok: true };
    }

    try {
      const coins = Math.round(amountInr * 10);
      const orderId =
        "PP_" + Date.now() + "_" + randomBytes(4).toString("hex").toUpperCase();
      if (targetUserId && /^[a-zA-Z0-9._-]{1,36}$/.test(targetUserId)) {
        try {
          await request("POST", tablePath(vcRequestTable()), key, {
            rowId: orderId,
            data: { userId: targetUserId, amount: coins, status: "pp_pending" },
          });
        } catch {}
      }
      const encryptedPayload = paisaEncrypt(
        { amount: amountInr.toFixed(2), mobile, udf1: orderId },
        secretKey
      );
      const checkoutLink = `https://pay.paisapay.site/create_order.php?token=${encodeURIComponent(
        token
      )}&payload=${encodeURIComponent(encryptedPayload)}`;

      await sendVCTelegram(
        [
          "💳 PAISAPAY LINK READY",
          "Amount: ₹" + amountInr.toFixed(2) + " (" + coins + " VC)",
          "Order ID: " + orderId,
          "",
          "👇 Link forward karein:",
          checkoutLink,
        ].join("\n")
      );
    } catch (err) {
      await sendVCTelegram("❌ Error: " + err.message);
    }
    return { ok: true };
  }

  if (cmd === "/code") {
    const coins = Number(parts[1]);
    if (!Number.isSafeInteger(coins) || coins < 1 || coins > 100000) {
      await sendVCTelegram("⚠️ Format: /code 1000 (1 se 100000 VC tak)");
      return { ok: true };
    }
    try {
      const code = "SX-" + randomBytes(12).toString("hex").toUpperCase();
      await request("POST", tablePath("vouchers"), key, {
        rowId: code,
        data: { code, coins, isRedeemed: false },
      });
      await sendVCTelegram(
        [
          "🎟️ NEW VOUCHER CODE CREATED",
          "Value: " + coins + " VC",
          "",
          "Code (Copy & Send):",
          code,
        ].join("\n")
      );
    } catch (err) {
      await sendVCTelegram("❌ Voucher Error: " + err.message);
    }
    return { ok: true };
  }

  if (cmd === "/vc") {
    const targetUserId = String(parts[1] || "").trim();
    const coins = Number(parts[2]);
    if (
      !targetUserId ||
      !Number.isSafeInteger(coins) ||
      coins < 1 ||
      coins > 100000
    ) {
      await sendVCTelegram("⚠️ Format: /vc USER_ID 1000");
      return { ok: true };
    }
    try {
      const p = await profile(targetUserId, key);
      await transact(key, [
        op("increment", "user_profiles", p.$id, {
          column: "wallet",
          value: coins,
          max: 900000000,
        }),
      ]);
      await sendVCTelegram(
        `✅ ${coins} VC directly credited to ${vcClean(p.name)} (${targetUserId})!`
      );
    } catch (err) {
      await sendVCTelegram("❌ Error: " + err.message);
    }
    return { ok: true };
  }

  return { ok: true };
}

// ============================================================================
// OUTBOUND STATIC IP PROXY HELPER (PURE BUILT-IN NODE MODULES)
// ============================================================================

function directHttpsPost(target, bodyString, headersObj) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: target.hostname,
        port: 443,
        path: target.pathname + target.search,
        method: "POST",
        timeout: 12000,
        headers: {
          "Content-Length": Buffer.byteLength(bodyString),
          Accept: "application/json,text/html,*/*",
          ...headersObj,
        },
      },
      (r) => {
        let raw = "";
        r.on("data", (c) => {
          raw += c;
          if (raw.length > 500000) r.destroy(new Error("Response too large"));
        });
        r.on("end", () => resolve({ statusCode: r.statusCode, raw }));
      }
    );
    req.on("timeout", () => req.destroy(new Error("Direct API timeout")));
    req.on("error", reject);
    req.write(bodyString);
    req.end();
  });
}

function httpProxyTunnelPost(proxy, target, bodyString, headersObj) {
  return new Promise((resolve, reject) => {
    const proxyPort = Number(proxy.port) || 80;
    const authHeader =
      proxy.username || proxy.password
        ? "Basic " +
          Buffer.from(
            `${decodeURIComponent(proxy.username)}:${decodeURIComponent(
              proxy.password
            )}`
          ).toString("base64")
        : null;

    const connectReq = http.request({
      host: proxy.hostname,
      port: proxyPort,
      method: "CONNECT",
      path: `${target.hostname}:443`,
      timeout: 12000,
      headers: {
        Host: `${target.hostname}:443`,
        ...(authHeader ? { "Proxy-Authorization": authHeader } : {}),
      },
    });

    connectReq.on("connect", (proxyRes, socket, head) => {
      if (proxyRes.statusCode !== 200) {
        socket.destroy();
        return reject(
          new Error(
            `Proxy CONNECT HTTP ${proxyRes.statusCode}: ${proxyRes.statusMessage}`
          )
        );
      }

      const tlsOptions = {
        socket,
        servername: target.hostname,
        rejectUnauthorized: false,
      };
      const tlsSocket = tls.connect(tlsOptions, () => {
        const req = https.request(
          {
            hostname: target.hostname,
            port: 443,
            path: target.pathname + target.search,
            method: "POST",
            createConnection: () => tlsSocket,
            timeout: 15000,
            headers: {
              "Content-Length": Buffer.byteLength(bodyString),
              Accept: "application/json,text/html,*/*",
              ...headersObj,
            },
          },
          (r) => {
            let raw = "";
            r.on("data", (c) => {
              raw += c;
              if (raw.length > 500000) r.destroy(new Error("Response too large"));
            });
            r.on("end", () => resolve({ statusCode: r.statusCode, raw }));
          }
        );
        req.on("timeout", () => req.destroy(new Error("Gateway API timeout")));
        req.on("error", reject);
        req.write(bodyString);
        req.end();
      });

      if (head && head.length > 0) socket.unshift(head);
      tlsSocket.on("error", (err) =>
        reject(new Error("Proxy TLS error: " + err.message))
      );
    });

    connectReq.on("timeout", () =>
      connectReq.destroy(new Error("Static proxy connect timeout"))
    );
    connectReq.on("error", (err) =>
      reject(new Error("Static proxy error: " + err.message))
    );
    connectReq.end();
  });
}

async function postViaStaticProxy(targetUrl, bodyString, headersObj) {
  const target = new URL(targetUrl);
  const proxyRaw = String(process.env.PROXY_URL || "").trim();

  if (proxyRaw) {
    const normalized = proxyRaw.includes("://")
      ? proxyRaw
      : "http://" + proxyRaw;
    const proxy = new URL(normalized);
    try {
      return await httpProxyTunnelPost(proxy, target, bodyString, headersObj);
    } catch (proxyErr) {
      try {
        return await directHttpsPost(target, bodyString, headersObj);
      } catch {
        throw proxyErr;
      }
    }
  }

  return directHttpsPost(target, bodyString, headersObj);
}

// ============================================================================
// GATEWAY 1: INSTENTPAYMENT (JSON V1)
// ============================================================================

const INSTENT_BASE = "https://transaction.instentpayment.com";

async function instentGetToken() {
  const merchant_id = String(process.env.INSTENT_MERCHANT_ID || "").trim();
  const merchant_email = String(process.env.INSTENT_MERCHANT_EMAIL || "").trim();
  const api_secret = String(process.env.INSTENT_API_SECRET || "").trim();

  if (!merchant_id || !merchant_email || !api_secret) {
    throw new Error("InstentPayment credentials missing in Appwrite");
  }

  const resHttp = await postViaStaticProxy(
    `${INSTENT_BASE}/api/v1/jwt/token/generate`,
    JSON.stringify({ merchant_id, merchant_email, api_secret }),
    { "Content-Type": "application/json" }
  );

  let parsed;
  try {
    parsed = JSON.parse(resHttp.raw);
  } catch {
    throw new Error(
      `InstentPayment token invalid response (HTTP ${resHttp.statusCode})`
    );
  }

  const token = parsed?.token || parsed?.data?.token;
  if (!token) {
    throw new Error(
      parsed?.message ||
        `InstentPayment token rejected (HTTP ${resHttp.statusCode})`
    );
  }
  return token;
}

async function instentCreateOrder(user, b, key) {
  const amountInr = Number(b.amount);
  if (!Number.isFinite(amountInr) || amountInr < 100 || amountInr > 50000)
    return { ok: false, error: "Minimum deposit amount is ₹100 (Max ₹50,000)" };

  const mobile = String(b.mobile || "").replace(/\D/g, "");
  if (!/^[6-9]\d{9}$/.test(mobile))
    return { ok: false, error: "Enter a valid 10-digit Indian mobile number" };

  const player = await profile(user, key);
  const coins = Math.round(amountInr * 10);
  const orderId =
    "IP_" + Date.now() + "_" + randomBytes(4).toString("hex").toUpperCase();
  const table = vcRequestTable();

  const bearer = await instentGetToken();

  const safeName =
    String(player.name || "Samrat Player")
      .replace(/[^a-zA-Z0-9 ]/g, " ")
      .trim()
      .slice(0, 50) || "Samrat Player";
  const safeEmail =
    typeof player.email === "string" && player.email.includes("@")
      ? player.email.trim()
      : "player@samratxtreme.online";

  const resHttp = await postViaStaticProxy(
    `${INSTENT_BASE}/api/v1/payin/create`,
    JSON.stringify({
      order_id: orderId,
      amount: Number(amountInr.toFixed(2)),
      name: safeName,
      email: safeEmail,
      mobile,
    }),
    {
      "Content-Type": "application/json",
      Authorization: `Bearer ${bearer}`,
    }
  );

  let gw;
  try {
    gw = JSON.parse(resHttp.raw);
  } catch {
    return {
      ok: false,
      error: `InstentPayment invalid JSON (HTTP ${resHttp.statusCode})`,
    };
  }

  if (gw?.status !== 1 || (!gw?.data?.payment_url && !gw?.data?.intent)) {
    return {
      ok: false,
      error:
        gw?.message ||
        `InstentPayment order failed (status: ${gw?.status ?? "unknown"})`,
    };
  }

  await request("POST", tablePath(table), key, {
    rowId: orderId,
    data: {
      userId: user,
      amount: coins,
      status: "ip_pending",
    },
  });

  await sendVCTelegram(
    [
      "⚡ INSTENTPAYMENT DEPOSIT CREATED",
      "Order ID: " + orderId,
      "Txn ID: " + vcClean(gw.data.txn_id || ""),
      "Player: " + vcClean(player.name) + " (" + vcClean(user) + ")",
      "Amount: ₹" + amountInr.toFixed(2) + " => " + coins + " VC",
    ].join("\n")
  );

  return {
    ok: true,
    gateway: "instentpayment",
    orderId,
    amountInr: amountInr.toFixed(2),
    coins,
    paymentUrl: gw.data.payment_url || gw.data.intent,
    intentUrl: gw.data.intent || null,
  };
}

async function instentCreatePayout(user, b, key) {
  const amountInr = Number(b.amount);
  if (!Number.isFinite(amountInr) || amountInr < 2000 || amountInr > 50000)
    return { ok: false, error: "Minimum payout amount is ₹2,000 (20,000 VC)" };

  const accountNumber = String(b.account_number || "").replace(/\s+/g, "");
  const ifscCode = String(b.ifsc_code || "")
    .trim()
    .toUpperCase();
  const holderName = String(b.holder_name || "").trim();
  const bankName = String(b.bank_name || "").trim();
  const mobile = String(b.mobile || "").replace(/\D/g, "");

  if (!/^\d{9,18}$/.test(accountNumber))
    return {
      ok: false,
      error: "Enter a valid bank account number (9-18 digits)",
    };
  if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifscCode))
    return { ok: false, error: "Enter a valid 11-character IFSC code" };
  if (holderName.length < 2 || bankName.length < 2)
    return { ok: false, error: "Enter account holder name and bank name" };
  if (!/^[6-9]\d{9}$/.test(mobile))
    return { ok: false, error: "Enter a valid 10-digit mobile number" };

  const player = await profile(user, key);
  if (safeReservedVC(player) > 0 || player.canWithdraw === false)
    return {
      ok: false,
      error: "Withdrawals are locked until pending verification clears",
    };

  const coinsToDebit = Math.round(amountInr * 10);
  if (player.wallet < coinsToDebit)
    return {
      ok: false,
      error: `Insufficient VC balance (Need ${coinsToDebit} VC)`,
    };

  const orderId =
    "IPO_" + Date.now() + "_" + randomBytes(4).toString("hex").toUpperCase();
  const table = vcRequestTable();
  const safeEmail =
    typeof player.email === "string" && player.email.includes("@")
      ? player.email.trim()
      : "player@samratxtreme.online";

  await transact(key, [
    op("create", table, orderId, {
      userId: user,
      amount: coinsToDebit,
      status: "ip_payout_processing",
    }),
    op("decrement", "user_profiles", player.$id, {
      column: "wallet",
      value: coinsToDebit,
      min: 0,
    }),
  ]);

  let gw;
  try {
    const bearer = await instentGetToken();
    const resHttp = await postViaStaticProxy(
      `${INSTENT_BASE}/api/v1/payout/create`,
      JSON.stringify({
        order_id: orderId,
        amount: Number(amountInr.toFixed(2)),
        account_holder_name: holderName,
        account_number: accountNumber,
        ifsc_code: ifscCode,
        bank_name: bankName,
        mobile_number: mobile,
        email: safeEmail,
      }),
      {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bearer}`,
      }
    );
    gw = JSON.parse(resHttp.raw);
  } catch (err) {
    await transact(key, [
      op("update", table, orderId, { status: "ip_payout_failed" }),
      op("increment", "user_profiles", player.$id, {
        column: "wallet",
        value: coinsToDebit,
        max: 900000000,
      }),
    ]);
    return {
      ok: false,
      error: "InstentPayment payout error: " + err.message,
    };
  }

  const txnStatus = String(gw?.data?.txn_status || "").toUpperCase();
  if (
    gw?.status !== 1 ||
    !["PENDING", "SUCCESS", "PROCESSING"].includes(txnStatus)
  ) {
    await transact(key, [
      op("update", table, orderId, { status: "ip_payout_rejected" }),
      op("increment", "user_profiles", player.$id, {
        column: "wallet",
        value: coinsToDebit,
        max: 900000000,
      }),
    ]);
    return {
      ok: false,
      error: gw?.message || "Payout rejected by InstentPayment; VC refunded",
    };
  }

  await request("PATCH", tablePath(table) + "/" + orderId, key, {
    data: { status: "ip_payout_" + txnStatus.toLowerCase() },
  });

  await sendVCTelegram(
    [
      "💸 INSTENTPAYMENT AUTO-PAYOUT SENT",
      "Order ID: " + orderId,
      "Player: " + vcClean(player.name) + " (" + vcClean(user) + ")",
      "Amount: ₹" + amountInr.toFixed(2) + " (-" + coinsToDebit + " VC)",
      "A/C: " + accountNumber + " | IFSC: " + ifscCode,
      "Status: " + txnStatus,
    ].join("\n")
  );

  return {
    ok: true,
    orderId,
    status: txnStatus,
    amountInr: amountInr.toFixed(2),
    coinsDebited: coinsToDebit,
  };
}

async function handleInstentCallback(cb, key) {
  const orderId = String(cb?.order_id || "").trim();
  const serviceId = Number(cb?.service_id);
  const txnStatus = String(cb?.txn_status || "").toUpperCase();
  const utr = String(cb?.utr || "").trim();

  if (!/^[a-zA-Z0-9._-]{1,40}$/.test(orderId)) return { ok: false };

  const table = vcRequestTable();
  let entry;
  try {
    entry = await request("GET", tablePath(table) + "/" + orderId, key);
  } catch (e) {
    if (e.status === 404) return { ok: true, status: "order_not_found" };
    throw e;
  }

  const bearer = await instentGetToken();
  const statusRes = await postViaStaticProxy(
    `${INSTENT_BASE}/api/v1/status`,
    JSON.stringify({ order_id: orderId, service_id: serviceId }),
    {
      "Content-Type": "application/json",
      Authorization: `Bearer ${bearer}`,
    }
  );
  const verifiedJson = JSON.parse(statusRes.raw);
  const verifiedStatus = String(
    verifiedJson?.data?.txn_status || txnStatus
  ).toUpperCase();
  const verifiedAmount = Number(verifiedJson?.data?.amount || cb?.amount || 0);

  if (serviceId === 1) {
    if (entry.status !== "ip_pending") return { ok: true };
    if (
      verifiedStatus === "SUCCESS" &&
      Math.round(verifiedAmount * 10) === entry.amount
    ) {
      const player = await profile(entry.userId, key);
      try {
        await transact(key, [
          op("update", table, orderId, { status: "approved" }),
          op("increment", "user_profiles", player.$id, {
            column: "wallet",
            value: entry.amount,
            max: 900000000,
          }),
        ]);
        await sendVCTelegram(
          [
            "✅ INSTENTPAYMENT DEPOSIT SUCCESS",
            "Order ID: " + orderId,
            "Player ID: " + vcClean(entry.userId),
            "Credited: +" + entry.amount + " VC (₹" + verifiedAmount + ")",
            "UTR: " + vcClean(utr),
          ].join("\n")
        );
      } catch (e) {
        if (e.status !== 409) throw e;
      }
    } else if (["FAILED", "CANCELLED", "EXPIRED"].includes(verifiedStatus)) {
      await request("PATCH", tablePath(table) + "/" + orderId, key, {
        data: { status: "rejected" },
      });
    }
  } else if (serviceId === 2) {
    if (!String(entry.status || "").startsWith("ip_payout_p"))
      return { ok: true };
    if (verifiedStatus === "SUCCESS") {
      await request("PATCH", tablePath(table) + "/" + orderId, key, {
        data: { status: "ip_payout_success" },
      });
      await sendVCTelegram(
        [
          "✅ INSTENTPAYMENT PAYOUT COMPLETED",
          "Order ID: " + orderId,
          "Player ID: " + vcClean(entry.userId),
          "UTR: " + vcClean(utr),
        ].join("\n")
      );
    } else if (["FAILED", "REVERSED"].includes(verifiedStatus)) {
      const player = await profile(entry.userId, key);
      await transact(key, [
        op("update", table, orderId, { status: "ip_payout_failed" }),
        op("increment", "user_profiles", player.$id, {
          column: "wallet",
          value: entry.amount,
          max: 900000000,
        }),
      ]);
      await sendVCTelegram(
        [
          "⚠️ INSTENTPAYMENT PAYOUT FAILED (VC REFUNDED)",
          "Order ID: " + orderId,
          "Refunded: +" + entry.amount + " VC",
        ].join("\n")
      );
    }
  }

  return { ok: true };
}

// ============================================================================
// GATEWAY 2: PAISAPAY (AUTOMATIC FALLBACK GATEWAY)
// ============================================================================

function paisaKeyBuffer(secretKey) {
  const raw = Buffer.from(String(secretKey || "").trim(), "utf8");
  const key = Buffer.alloc(32, 0);
  raw.copy(key, 0, 0, Math.min(raw.length, 32));
  return key;
}

function paisaEncrypt(obj, secretKey) {
  const cipher = createCipheriv("aes-256-ecb", paisaKeyBuffer(secretKey), null);
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(obj), "utf8"),
    cipher.final(),
  ]);
  return encrypted.toString("base64");
}

function paisaDecrypt(base64Str, secretKey) {
  const clean = String(base64Str || "")
    .trim()
    .replace(/ /g, "+");
  const decipher = createDecipheriv(
    "aes-256-ecb",
    paisaKeyBuffer(secretKey),
    null
  );
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(clean, "base64")),
    decipher.final(),
  ]);
  return JSON.parse(decrypted.toString("utf8"));
}

async function paisaCreateOrder(user, b, key) {
  const token = process.env.PAISAPAY_TOKEN;
  const secretKey = process.env.PAISAPAY_SECRET_KEY;
  if (!token || !secretKey)
    return { ok: false, error: "PaisaPay credentials not configured" };

  const amountInr = Number(b.amount);
  if (!Number.isFinite(amountInr) || amountInr < 300 || amountInr > 50000)
    return {
      ok: false,
      error: "Minimum deposit is ₹300 on fallback gateway",
    };

  const mobile = String(b.mobile || "").replace(/\D/g, "");
  if (!/^[6-9]\d{9}$/.test(mobile))
    return { ok: false, error: "Enter a valid 10-digit Indian mobile number" };

  const player = await profile(user, key);
  const coins = Math.round(amountInr * 10);
  const orderId =
    "PP_" + Date.now() + "_" + randomBytes(4).toString("hex").toUpperCase();
  const table = vcRequestTable();

  await request("POST", tablePath(table), key, {
    rowId: orderId,
    data: {
      userId: user,
      amount: coins,
      status: "pp_pending",
    },
  });

  const payloadObj = {
    amount: amountInr.toFixed(2),
    mobile,
    udf1: orderId,
  };
  const encryptedPayload = paisaEncrypt(payloadObj, secretKey);

  await sendVCTelegram(
    [
      "💳 PAISAPAY DEPOSIT INITIATED",
      "Order ID: " + orderId,
      "Player: " + vcClean(player.name) + " (" + vcClean(user) + ")",
      "Amount: ₹" + amountInr.toFixed(2) + " => " + coins + " VC",
    ].join("\n")
  );

  return {
    ok: true,
    gateway: "paisapay",
    orderId,
    amountInr: amountInr.toFixed(2),
    coins,
    checkoutUrl: "https://pay.paisapay.site/create_order.php",
    formFields: {
      token,
      payload: encryptedPayload,
    },
  };
}

async function paisaCreatePayout(user, b, key) {
  const token = process.env.PAISAPAY_TOKEN;
  const secretKey = process.env.PAISAPAY_SECRET_KEY;
  if (!token || !secretKey)
    return { ok: false, error: "PaisaPay credentials not configured" };

  const amountInr = Number(b.amount);
  if (!Number.isFinite(amountInr) || amountInr < 2000 || amountInr > 50000)
    return { ok: false, error: "Minimum payout amount is ₹2,000 (20,000 VC)" };

  const accountNumber = String(b.account_number || "").replace(/\s+/g, "");
  const ifscCode = String(b.ifsc_code || "")
    .trim()
    .toUpperCase();
  const holderName = String(b.holder_name || "").trim();
  const bankName = String(b.bank_name || "").trim();

  if (!/^\d{9,18}$/.test(accountNumber))
    return {
      ok: false,
      error: "Enter a valid bank account number (9-18 digits)",
    };
  if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifscCode))
    return { ok: false, error: "Enter a valid 11-character IFSC code" };
  if (holderName.length < 2 || bankName.length < 2)
    return { ok: false, error: "Enter account holder name and bank name" };

  const player = await profile(user, key);
  if (safeReservedVC(player) > 0 || player.canWithdraw === false)
    return {
      ok: false,
      error: "Withdrawals are locked until pending verification clears",
    };

  const coinsToDebit = Math.round(amountInr * 10);
  if (player.wallet < coinsToDebit)
    return {
      ok: false,
      error: `Insufficient VC balance (Need ${coinsToDebit} VC)`,
    };

  const orderId =
    "PO_" + Date.now() + "_" + randomBytes(4).toString("hex").toUpperCase();
  const table = vcRequestTable();

  await transact(key, [
    op("create", table, orderId, {
      userId: user,
      amount: coinsToDebit,
      status: "payout_processing",
    }),
    op("decrement", "user_profiles", player.$id, {
      column: "wallet",
      value: coinsToDebit,
      min: 0,
    }),
  ]);

  const payloadObj = {
    order_id: orderId,
    amount: amountInr.toFixed(2),
    account_number: accountNumber,
    ifsc_code: ifscCode,
    holder_name: holderName,
    bank_name: bankName,
  };
  const encryptedPayload = paisaEncrypt(payloadObj, secretKey);

  let gwResponse;
  try {
    const resHttp = await postViaStaticProxy(
      "https://pay.paisapay.site/create_payout.php",
      new URLSearchParams({ token, payload: encryptedPayload }).toString(),
      { "Content-Type": "application/x-www-form-urlencoded" }
    );
    gwResponse = JSON.parse(resHttp.raw);
  } catch (err) {
    await transact(key, [
      op("update", table, orderId, { status: "payout_failed" }),
      op("increment", "user_profiles", player.$id, {
        column: "wallet",
        value: coinsToDebit,
        max: 900000000,
      }),
    ]);
    return {
      ok: false,
      error: "Payout gateway connection failed: " + err.message,
    };
  }

  const gwStatus = String(gwResponse?.status || "").toUpperCase();
  if (!["PENDING", "SUCCESS", "QUEUED", "PROCESSING"].includes(gwStatus)) {
    await transact(key, [
      op("update", table, orderId, { status: "payout_rejected" }),
      op("increment", "user_profiles", player.$id, {
        column: "wallet",
        value: coinsToDebit,
        max: 900000000,
      }),
    ]);
    return {
      ok: false,
      error: gwResponse?.message || "Payout rejected by gateway; VC refunded",
    };
  }

  await request("PATCH", tablePath(table) + "/" + orderId, key, {
    data: { status: "payout_" + gwStatus.toLowerCase() },
  });

  await sendVCTelegram(
    [
      "💸 PAISAPAY AUTO-PAYOUT SENT (Static IP)",
      "Order ID: " + orderId,
      "Player: " + vcClean(player.name) + " (" + vcClean(user) + ")",
      "Amount: ₹" + amountInr.toFixed(2) + " (-" + coinsToDebit + " VC)",
      "A/C: " + accountNumber + " | IFSC: " + ifscCode,
      "Gateway Status: " + gwStatus,
    ].join("\n")
  );

  return {
    ok: true,
    orderId,
    status: gwStatus,
    amountInr: amountInr.toFixed(2),
    coinsDebited: coinsToDebit,
  };
}

// ============================================================================
// AUTOMATIC DUAL-GATEWAY ROUTER (INSTENTPAYMENT PRIMARY -> PAISAPAY FALLBACK)
// ============================================================================

async function autoCreateOrder(user, b, key) {
  try {
    const primary = await instentCreateOrder(user, b, key);
    if (primary.ok) return primary;
    if (Number(b.amount) >= 300) {
      const fallback = await paisaCreateOrder(user, b, key);
      if (fallback.ok) return fallback;
    }
    return primary;
  } catch (e) {
    if (Number(b.amount) >= 300) {
      try {
        const fallback = await paisaCreateOrder(user, b, key);
        if (fallback.ok) return fallback;
      } catch {}
    }
    return { ok: false, error: e.message || "Payment gateway error" };
  }
}

async function autoCreatePayout(user, b, key) {
  try {
    const primary = await instentCreatePayout(user, b, key);
    if (primary.ok) return primary;
    const fallback = await paisaCreatePayout(user, b, key);
    return fallback.ok ? fallback : primary;
  } catch (e) {
    try {
      const fallback = await paisaCreatePayout(user, b, key);
      if (fallback.ok) return fallback;
    } catch {}
    return { ok: false, error: e.message || "Payout gateway error" };
  }
}

async function handlePaisaPayCallback(encryptedPayload, key) {
  const secretKey = process.env.PAISAPAY_SECRET_KEY;
  if (!secretKey) throw new Error("PAISAPAY_SECRET_KEY missing");

  const data = paisaDecrypt(encryptedPayload, secretKey);
  const status = String(data?.status || "").toUpperCase();
  const orderId = String(data?.udf1 || data?.order_id || "").trim();
  const utr = String(data?.utr || "").trim();

  if (!/^[a-zA-Z0-9._-]{1,36}$/.test(orderId)) return "invalid_order";

  const table = vcRequestTable();
  let entry;
  try {
    entry = await request("GET", tablePath(table) + "/" + orderId, key);
  } catch (e) {
    if (e.status === 404) return "order_not_found";
    throw e;
  }

  if (entry.status !== "pp_pending") return "success";

  if (status === "SUCCESS") {
    const player = await profile(entry.userId, key);
    try {
      await transact(key, [
        op("update", table, orderId, { status: "approved" }),
        op("increment", "user_profiles", player.$id, {
          column: "wallet",
          value: entry.amount,
          max: 900000000,
        }),
      ]);
      await sendVCTelegram(
        [
          "✅ PAISAPAY DEPOSIT SUCCESS",
          "Order ID: " + orderId,
          "Player ID: " + vcClean(entry.userId),
          "Credited: +" + entry.amount + " VC (₹" + data.amount + ")",
          "UTR: " + vcClean(utr),
        ].join("\n")
      );
    } catch (e) {
      if (e.status !== 409) throw e;
    }
  } else if (["FAILED", "CANCELLED", "EXPIRED"].includes(status)) {
    await request("PATCH", tablePath(table) + "/" + orderId, key, {
      data: { status: "rejected" },
    });
  }

  return "success";
}

// Speed Tap, Memory X, and Math Challenge games
const GAME_IDS = ["speed_tap", "memory_x", "memory_x_24", "math_challenge"];

const SYMBOLS = [
  "🌟",
  "⚡",
  "💎",
  "🔥",
  "🚀",
  "👑",
  "🎯",
  "🦁",
  "🌈",
  "🍀",
  "🌙",
  "🪐",
];

const speedLevels = {
  easy: 1400,
  medium: 900,
  extreme: 550,
};

const scoreId = (sessionId) =>
  "s_" + createHash("sha256").update(sessionId).digest("hex").slice(0, 30);

function shuffle(items) {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function makeMathQuestion(kind) {
  let label, answer;
  if (kind === 0) {
    const a=randomInt(35,100), b=randomInt(18,95);
    if(randomInt(2)===0){answer=a+b;label=a+" + "+b+" = ?";}
    else{answer=Math.abs(a-b);label=Math.max(a,b)+" − "+Math.min(a,b)+" = ?";}
  } else if (kind === 1) {
    const a=randomInt(12,30),b=randomInt(4,13);
    answer=a*b;label=a+" × "+b+" = ?";
  } else if (kind === 2) {
    const a=randomInt(3,13),b=randomInt(12,36);
    answer=b;label=(a*b)+" ÷ "+a+" = ?";
  } else if (kind === 3) {
    const rates=[10,20,25,50,75],p=rates[randomInt(rates.length)],n=20*randomInt(3,13);
    answer=p*n/100;label=p+"% of "+n+" = ?";
  } else {
    const a=randomInt(8,41),b=randomInt(3,13),c=randomInt(3,10);
    if(randomInt(2)===0){answer=a+b*c;label=a+" + "+b+" × "+c+" = ?";}
    else{answer=(a+b)*c;label="("+a+" + "+b+") × "+c+" = ?";}
  }
  const step=answer>=100?5:1;
  const candidates=[];
  for(let i=-8;i<=8;i++)if(i!==0&&answer+i*step>=0)candidates.push(answer+i*step);
  const options=shuffle([answer,...shuffle(candidates).slice(0,3)]);
  return {label,options,answer};
}
function makeMathRound(){
  return shuffle([0,0,1,1,2,2,3,3,4,4]).map(kind=>makeMathQuestion(kind));
}

function verifyMath(questions, events, elapsedMs) {
  if (
    !Array.isArray(questions) ||
    questions.length !== 10 ||
    !Array.isArray(events) ||
    events.length > 10 ||
    !Number.isInteger(elapsedMs) ||
    elapsedMs < 1000 ||
    elapsedMs > 90000
  )
    return null;
  let score = 0,
    previous = -1;
  for (let i = 0; i < events.length; i++) {
    const e = events[i],
      q = questions[i];
    if (
      !q ||
      !Array.isArray(q.options) ||
      q.options.length !== 4 ||
      !Number.isInteger(q.answer) ||
      !Array.isArray(e) ||
      e.length !== 2 ||
      !Number.isInteger(e[0]) ||
      e[0] < 0 ||
      e[0] >= 4 ||
      !Number.isInteger(e[1]) ||
      e[1] < 0 ||
      e[1] > elapsedMs ||
      e[1] < previous
    )
      return null;
    previous = e[1];
    if (q.options[e[0]] === q.answer) score++;
  }
  return { score, durationMs: elapsedMs };
}

async function startGame(user, b, key) {
  if (!GAME_IDS.includes(b.gameId)) return { ok: false, error: "Invalid game" };

  if (b.gameId === "speed_tap" && !Object.hasOwn(speedLevels, b.level))
    return { ok: false, error: "Invalid difficulty" };

  const now = Date.now();
  const gameId = b.gameId;
  const level = gameId === "speed_tap" ? b.level : "standard";

  let challenge;

  if (gameId === "memory_x_24") {
    challenge = {
      deck: shuffle([...SYMBOLS, ...SYMBOLS]),
    };
  } else if (gameId === "memory_x") {
    const oldSymbols = SYMBOLS.slice(0, 8);
    challenge = {
      deck: shuffle([...oldSymbols, ...oldSymbols]),
    };
  } else if (gameId === "math_challenge") {
    challenge = { questions: makeMathRound() };
  } else {
    challenge = {
      targets: Array.from({ length: 500 }, () => randomInt(9)),
      interval: speedLevels[level],
    };
  }

  const sessionId = "g_" + randomBytes(15).toString("hex");
  const startedAt = new Date(now).toISOString();
  const expiresAt = new Date(
    now +
      (gameId === "speed_tap"
        ? 40000
        : gameId === "math_challenge"
        ? 120000
        : 70000)
  ).toISOString();

  await request("POST", tablePath("game_sessions"), key, {
    rowId: sessionId,
    data: {
      userId: user,
      gameid: gameId,
      challenge: JSON.stringify({ ...challenge, level }),
      startedAt,
      expiresAt,
      completed: false,
    },
  });

  return {
    ok: true,
    sessionId,
    gameId,
    level,
    challenge:
      gameId === "math_challenge"
        ? {
            questions: challenge.questions.map(({ label, options }) => ({
              label,
              options,
            })),
          }
        : challenge,
    startedAt,
    expiresAt,
  };
}

function verifyMemory(deck, events, elapsedMs) {
  if (
    !Array.isArray(deck) ||
    ![16, 24].includes(deck.length) ||
    !Array.isArray(events) ||
    events.length > 500
  )
    return null;

  if (!Number.isInteger(elapsedMs) || elapsedMs < 1000 || elapsedMs > 60000)
    return null;

  const matched = new Set();
  let open = null;
  let lockedUntil = -1;
  let previousTime = -1;

  for (const e of events) {
    if (!Array.isArray(e) || e.length !== 2) return null;

    const [i, t] = e;
    if (
      !Number.isInteger(i) ||
      i < 0 ||
      i >= deck.length ||
      !Number.isInteger(t) ||
      t < 0 ||
      t > elapsedMs ||
      t < previousTime ||
      t < lockedUntil ||
      matched.has(i) ||
      i === open
    )
      return null;

    previousTime = t;

    if (open === null) {
      open = i;
      continue;
    }

    if (deck[open] === deck[i]) {
      matched.add(open);
      matched.add(i);
    } else {
      lockedUntil = t + 700;
    }
    open = null;
  }

  return {
    score: matched.size / 2,
    durationMs: elapsedMs,
  };
}

function verifySpeed(challenge, events, elapsedMs) {
  if (
    !Array.isArray(events) ||
    events.length > 1500 ||
    !Number.isInteger(elapsedMs) ||
    elapsedMs < 29500 ||
    elapsedMs > 30500
  )
    return null;

  let score = 0,
    hits = 0,
    misses = 0;
  let cursor = 0;
  let target = challenge.targets[0];
  let last = -1;
  let targetAt = 0;
  const interval = challenge.interval;

  for (const e of events) {
    if (!Array.isArray(e) || e.length !== 2) return null;

    const [tile, t] = e;
    if (
      !Number.isInteger(tile) ||
      tile < 0 ||
      tile > 8 ||
      !Number.isInteger(t) ||
      t < last ||
      t < 0 ||
      t >= 30000
    )
      return null;

    last = t;

    while (t - targetAt >= interval) {
      score = Math.max(0, score - 2);
      misses++;
      targetAt += interval;
      cursor++;
      target = challenge.targets[cursor];
      if (target === undefined) return null;
    }

    if (tile === target) {
      score += 10;
      hits++;
      targetAt = t;
      cursor++;
      target = challenge.targets[cursor];
      if (target === undefined) return null;
    } else {
      score = Math.max(0, score - 5);
      misses++;
    }
  }

  while (30000 - targetAt >= interval) {
    score = Math.max(0, score - 2);
    misses++;
    targetAt += interval;
  }

  return { score, durationMs: 30000, hits, misses };
}

async function finishGame(user, b, key) {
  if (typeof b.sessionId !== "string" || !/^g_[a-f0-9]{30}$/.test(b.sessionId))
    return { ok: false, error: "Invalid session" };

  const session = await request(
    "GET",
    tablePath("game_sessions") + "/" + b.sessionId,
    key
  );

  if (session.userId !== user || session.completed)
    return {
      ok: false,
      error: "Session unavailable or already submitted",
    };

  const started = Date.parse(session.startedAt);
  const now = Date.now();

  if (
    !Number.isFinite(started) ||
    now > Date.parse(session.expiresAt) ||
    now < started
  )
    return { ok: false, error: "Session expired" };

  let challenge;
  try {
    challenge = JSON.parse(session.challenge);
  } catch {
    return { ok: false, error: "Invalid challenge" };
  }

  const elapsedMs = b.elapsedMs;
  const actual = now - started;

  if (!Number.isInteger(elapsedMs) || Math.abs(actual - elapsedMs) > 3000)
    return { ok: false, error: "Game timing mismatch" };

  let verified = null;

  if (session.gameid === "memory_x" || session.gameid === "memory_x_24") {
    const expectedLength = session.gameid === "memory_x_24" ? 24 : 16;

    if (
      Array.isArray(challenge.deck) &&
      challenge.deck.length === expectedLength
    )
      verified = verifyMemory(challenge.deck, b.events, elapsedMs);
  } else if (
    session.gameid === "speed_tap" &&
    Object.hasOwn(speedLevels, challenge.level)
  ) {
    verified = verifySpeed(challenge, b.events, elapsedMs);
  } else if (session.gameid === "math_challenge") {
    verified = verifyMath(challenge.questions, b.events, elapsedMs);
  }

  if (!verified) return { ok: false, error: "Invalid game replay" };

  try {
    await transact(key, [
      op("update", "game_sessions", session.$id, {
        completed: true,
      }),
      op("create", "game_scores", scoreId(session.$id), {
        userId: user,
        gameId: session.gameid,
        score: verified.score,
        durationMs: verified.durationMs,
        level: challenge.level,
        verified: true,
        playedAt: new Date().toISOString(),
      }),
    ]);
  } catch (e) {
    if (e.status === 409)
      return { ok: false, error: "Session already submitted" };
    throw e;
  }

  let rewardPointsEarned=0,rewardPending=false;
  try{rewardPointsEarned=await awardSkillReward(user,session.gameid,verified,b.events,key);}
  catch(e){console.error("Skill reward unavailable: "+e.message);rewardPending=true;}
  return {
    ok: true,
    verified: true,
    gameid: session.gameid,
    ...verified,
    rewardPointsEarned,rewardPending,
  };
}

const publicReadCache = new Map();
const publicReadPending = new Map();
async function cachedPublicRead(cacheKey, load) {
  const hit = publicReadCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 300000) return hit.data;
  if (publicReadPending.has(cacheKey)) return publicReadPending.get(cacheKey);
  const pending = Promise.resolve().then(load);
  publicReadPending.set(cacheKey, pending);
  try {
    const data = await pending;
    if (data?.ok) publicReadCache.set(cacheKey, { at: Date.now(), data });
    return data;
  } finally {
    if (publicReadPending.get(cacheKey) === pending) publicReadPending.delete(cacheKey);
  }
}

async function getLeaderboard(gameId, key) {
  if (!GAME_IDS.includes(gameId)) return { ok: false, error: "Invalid game" };

  const result = await rows(
    "game_scores",
    [
      eq("gameId", gameId),
      eq("verified", true),
      order("score", "desc"),
      lim(100),
    ],
    key
  );

  const bestByUser = new Map();

  for (const r of result) {
    if (
      typeof r.userId !== "string" ||
      !Number.isSafeInteger(r.score) ||
      r.score < 0
    )
      continue;

    const previous = bestByUser.get(r.userId);

    if (
      !previous ||
      r.score > previous.score ||
      (r.score === previous.score && r.durationMs < previous.durationMs)
    ) {
      bestByUser.set(r.userId, {
        score: r.score,
        durationMs: r.durationMs,
      });
    }
  }

  const entries = [...bestByUser]
    .sort(
      (a, b) => b[1].score - a[1].score || a[1].durationMs - b[1].durationMs
    )
    .slice(0, 10)
    .map(([userId, value], i) => ({
      rank: i + 1,
      player: "Player " + userId.slice(0, 6),
      score: value.score,
      durationMs:
        gameId.startsWith("memory_x") || gameId === "math_challenge"
          ? value.durationMs
          : null,
    }));

  return {
    ok: true,
    gameId,
    verifiedOnly: true,
    entries,
  };
}

async function getRecentActivity(key) {
  const [playersRes, winsRes, roundsRes, scoresRes] = await Promise.allSettled([
    rows("user_profiles", [order("$createdAt", "desc"), lim(8)], key),
    rows(
      "game_entries",
      [eq("status", "won"), order("$createdAt", "desc"), lim(5)],
      key
    ),
    rows(
      "game_rounds",
      [eq("status", "settled"), order("$createdAt", "desc"), lim(2)],
      key
    ),
    rows(
      "game_scores",
      [eq("verified", true), order("$createdAt", "desc"), lim(5)],
      key
    ),
  ]);

  const players = playersRes.status === "fulfilled" ? playersRes.value : [];
  const wins = winsRes.status === "fulfilled" ? winsRes.value : [];
  const rounds = roundsRes.status === "fulfilled" ? roundsRes.value : [];
  const scores = scoresRes.status === "fulfilled" ? scoresRes.value : [];

  const nameByUserId = new Map();
  for (const p of players) {
    if (p.userId && p.name) {
      const firstName = String(p.name).trim().split(/\s+/)[0].slice(0, 18);
      if (firstName) nameByUserId.set(p.userId, firstName);
    }
  }

  const displayName = (uid) =>
    nameByUserId.get(uid) ||
    (typeof uid === "string" ? "Player #" + uid.slice(0, 4) : "A player");

  const items = [];

  for (const w of wins) {
    if (Number.isInteger(w.payoutVc) && w.payoutVc > 0) {
      items.push(
        `🎉 ${displayName(w.userId)} won ${
          w.payoutVc
        } VC on Lucky Number #${String(w.selectNumber).padStart(2, "0")}!`
      );
    }
  }

  if (rounds.length > 0 && valid(rounds[0])) {
    items.push(
      `🎯 Last 20-Min Lucky Draw Winning Number: #${String(
        rounds[0].winningNumber
      ).padStart(2, "0")} (Next draw runs every 20 mins!)`
    );
  }

  const gameTitles = {
    speed_tap: "Speed Tap Arena",
    memory_x: "Memory X",
    memory_x_24: "Memory X (24 Cards)",
    math_challenge: "Math Challenge",
  };

  for (const s of scores.slice(0, 3)) {
    if (Number.isInteger(s.score) && s.score > 0) {
      const title = gameTitles[s.gameId] || "Skill Arena";
      items.push(
        `🏆 ${displayName(s.userId)} scored ${s.score} pts in ${title}!`
      );
    }
  }

  for (const p of players.slice(0, 3)) {
    const firstName = String(p.name || "")
      .trim()
      .split(/\s+/)[0]
      .slice(0, 18);
    if (firstName) {
      items.push(`⚡ ${firstName} just joined Samrat X-Treme!`);
    }
  }

  items.push("🎁 Request free VC or redeem an admin-issued free voucher!");
  items.push("📢 Join @samratxtreme on Telegram for live draw results!");

  return {
    ok: true,
    items: items.slice(0, 10),
  };
}

export default async ({ req, res, error }) => {
  if (req.method !== "POST")
    return send(res, 405, {
      ok: false,
      error: "POST required",
    });

  const rawBody = typeof req.body === "string" ? req.body : "";
  const contentType = String(req.headers["content-type"] || "").toLowerCase();

  if (
    req.headers["x-appwrite-trigger"] !== "schedule" &&
    !req.headers["x-appwrite-user-id"]
  ) {
    let parsedJson = null;
    if (req.body && typeof req.body === "object" && !Array.isArray(req.body)) {
      parsedJson = req.body;
    } else if (rawBody.startsWith("{")) {
      try {
        parsedJson = JSON.parse(rawBody);
      } catch {}
    }

    if (
      parsedJson &&
      parsedJson.order_id &&
      parsedJson.txn_status &&
      !parsedJson.action
    ) {
      const key = req.headers["x-appwrite-key"] || process.env.APPWRITE_API_KEY;
      if (!key) return send(res, 503, { ok: false, error: "key_missing" });
      try {
        const reply = await handleInstentCallback(parsedJson, key);
        return send(res, 200, reply);
      } catch (e) {
        error("InstentPayment callback error: " + e.message);
        return send(res, 400, { ok: false, error: e.message });
      }
    }

    let incomingPayload = null;
    if (contentType.includes("application/x-www-form-urlencoded")) {
      incomingPayload = new URLSearchParams(rawBody).get("payload");
    } else if (parsedJson?.payload && !parsedJson?.action) {
      incomingPayload = parsedJson.payload;
    }

    if (incomingPayload) {
      const key = req.headers["x-appwrite-key"] || process.env.APPWRITE_API_KEY;
      if (!key) return res.text("key_missing", 503);
      try {
        const reply = await handlePaisaPayCallback(incomingPayload, key);
        return res.text(reply, 200);
      } catch (e) {
        error("PaisaPay callback error: " + e.message);
        return res.text("error", 400);
      }
    }
  }

  let b;

  try {
    b =
      req.headers["x-appwrite-trigger"] === "schedule"
        ? { action: "get_last_result" }
        : typeof req.body === "string"
        ? JSON.parse(req.body)
        : req.body;

    if (!b || typeof b !== "object" || Array.isArray(b)) throw Error();
  } catch {
    return send(res, 400, {
      ok: false,
      error: "Invalid JSON",
    });
  }

  const key = req.headers["x-appwrite-key"] || process.env.APPWRITE_API_KEY;
  if (!key)
    return send(res, 503, {
      ok: false,
      error: "Function API key missing",
    });

  if (b.callback_query) {
    try {
      const result = await handleTelegramWebhook(b.callback_query, key);
      return send(res, 200, result);
    } catch (e) {
      error("Telegram webhook error: " + e.message);
      return send(res, 200, { ok: false, error: e.message });
    }
  }
  if (b.message && b.message.text) {
    try {
      const result = await handleTelegramAdminCommand(b.message, key);
      return send(res, 200, result);
    } catch (e) {
      error("Telegram command error: " + e.message);
      return send(res, 200, { ok: false, error: e.message });
    }
  }
  if (b.update_id) {
    return send(res, 200, { ok: true });
  }

  const action = b.action;
  const user = req.headers["x-appwrite-user-id"];

  if (
    [
      "auto_create_order",
      "auto_create_payout",
      "instent_create_order",
      "instent_create_payout",
      "paisapay_create_order",
      "paisapay_create_payout",
      "submit_gift_card",
    ].includes(action)
  ) {
    return send(res, 410, {
      ok: false,
      error:
        "Paid deposits, gift card submissions and cash withdrawals are disabled. VC is free and has no cash value.",
    });
  }

  if (
    ![
      "get_wallet",
      "get_referral_account",
      "get_reward_account",
      "redeem_skill_points",
      "get_round",
      "get_last_result",
      "get_recent_activity",
      "get_public_site_stats",
      "get_public_visit_counter_v2",
      "get_draw_trends",
      "get_daily_loyalty",
      "claim_finale_ticket",
      "place_entry",
      "grant_coins",
      "request_vc",
      "submit_gift_card",
      "auto_create_order",
      "auto_create_payout",
      "instent_create_order",
      "instent_create_payout",
      "paisapay_create_order",
      "paisapay_create_payout",
      "admin_list_vc_requests",
      "admin_decide_vc_request",
      "redeem_voucher",
      "generate_vouchers",
      "admin_dashboard",
      "admin_visitor_stats",
      "admin_round_report",
      "admin_find_player",
      "unused_vouchers",
      "my_entries",
      "my_history",
      "register_profile",
      "track_site_visit",
      "start_sms_otp",
      "verify_sms_otp",
      "sms_otp_status",
      "get_leaderboard",
      "start_game",
      "finish_game",
    ].includes(action)
  )
    return send(res, 400, {
      ok: false,
      error: "Unsupported action",
    });

  if (
    !user &&
    ![
      "get_round",
      "get_last_result",
      "get_leaderboard",
      "get_recent_activity",
      "get_public_site_stats",
      "get_public_visit_counter_v2",
      "get_draw_trends",
      "track_site_visit",
    ].includes(action)
  )
    return send(res, 401, {
      ok: false,
      error: "Sign in required",
    });

  try {
    if (action === "track_site_visit") {
      const result = await trackSiteVisit(b, key);
      return send(res, result.ok ? 200 : 400, result);
    }
    if (action === "start_sms_otp") {
      const result = await smsOtpService(key).begin(user);
      return send(res, result.ok ? 200 : 429, result);
    }
    if (action === "verify_sms_otp") {
      const result = await smsOtpService(key).verify(user, b.otp);
      return send(res, result.ok ? 200 : 400, result);
    }
    if (action === "sms_otp_status") {
      return send(res, 200, await smsOtpService(key).status(user));
    }
    if (action === "get_recent_activity") {
      return send(res, 200, await cachedPublicRead('recent-activity', () => getRecentActivity(key)));
    }
    if (action === "get_public_site_stats" || action === "get_public_visit_counter_v2") {
      return send(res, 200, await publicSiteStats(key));
    }
    if (action === "get_draw_trends") {
      return send(res, 200, await getDrawTrends(key));
    }
    if (action === "get_daily_loyalty") {
      return send(res, 200, await samratDailyLoyalty(user, key));
    }
    if (action === "claim_finale_ticket") {
      const x = await samratClaimFinale(user, b, key);
      return send(res, x.ok ? 200 : 409, x);
    }

    if (action === "start_game") {
      const x = await startGame(user, b, key);
      return send(res, x.ok ? 200 : 400, x);
    }

    if (action === "finish_game") {
      const x = await finishGame(user, b, key);
      return send(res, x.ok ? 200 : 400, x);
    }

    if (action === "get_leaderboard") {
      const x = GAME_IDS.includes(b.gameId)
        ? await cachedPublicRead('leaderboard:' + b.gameId, () => getLeaderboard(b.gameId, key))
        : { ok: false, error: 'Invalid game' };
      return send(res, x.ok ? 200 : 400, x);
    }

    if (action === "get_last_result")
      return send(res, 200, await lastResult(key));

    if (action === "get_round") {
      const current = roundFor(Date.now());
      const night = nightBreakInfo();
      const r = night.closed ? null : await stored(current.roundId, key);
      return send(res, 200, {
        ok: true,
        ...current,
        status: night.closed ? "night_break" : current.status,
        serverTime: new Date().toISOString(),
        nightBreak: night.closed,
        nextOpensAt: night.nextOpensAt,
        acceptingEntries:
          !night.closed &&
          roundIsDaytime(current) &&
          current.status === "open" &&
          (!r || r.status === "open"),
        isMegaFinale: samratIsFinale(current),
        mode: "free_virtual_coins",
        drawPayouts: { exact:90, single:await independentReady(key)?9:null },
        drawRulesVersion: "independent-90-9-v1",
        singleResultSource:"independent",
      });
    }

    if (action === "register_profile") {
      const existing = await rows(
        "user_profiles",
        [eq("userId", user), lim(2)],
        key
      );

      if (existing.length)
        return send(res, 200, {
          ok: true,
          created: false,
          signupBonusVC: 0,
        });

      // A guest / anonymous Appwrite session is NOT a real email signup.
      // This also prevents automatic guest sessions from creating player wallets.
      const authUser = await request("GET", "/users/" + encodeURIComponent(user), key);
      if (typeof authUser.email !== "string" || !authUser.email.trim())
        return send(res, 403, {
          ok: false,
          error: "Create a real email account before activating a player wallet.",
        });

      // Mobile OTP was intentionally disabled for new signups. Preserve the
      // optional server-side check only if it is explicitly re-enabled.
      // Existing profiles were returned above, so no duplicate VC is credited.
      const requireSmsOtp = /^(true|1|yes)$/i.test(process.env.SAMRAT_REQUIRE_SMS_OTP || "");
      if (requireSmsOtp && !(await smsOtpService(key).isVerified(user)))
        return send(res, 403, {
          ok: false,
          error: "Verify the SMS OTP sent via APITxT before claiming your Sign Up Bonus.",
        });

      let created = false;
      try {
        await request("POST", tablePath("user_profiles"), key, {
          rowId: user,
          data: {
            userId: user,
            name: typeof b.name === "string" ? b.name.slice(0, 80) : "",
            email: authUser.email.slice(0, 160),
            wallet: SIGN_UP_BONUS_VC,
            dailyDrawsPlayed: 0,
            lastPlayDate: "",
            wins: 0,
            losses: 0,
            rounds: 0,
            referralPoints: 0,
            rewardPoints: 0,
            totalRewardsClaimed: 0,
          },
        });
        created = true;
      } catch (e) {
        if (e.status !== 409) throw e;
      }

      let referralRecorded=false,referralBonusVC=0;
      if(created&&b.referralCode){try{const referral=await recordNewReferral(user,b.referralCode,key,authUser);referralRecorded=referral.recorded;referralBonusVC=referral.bonusVC;}catch(e){console.error("New referral not recorded: "+e.message);}}
      return send(res, 200, {
        ok: true,
        created,
        referralRecorded,
        referralBonusVC,
        signupBonusVC: created ? SIGN_UP_BONUS_VC : 0,
        signupBonusLabel: "Sign Up Bonus",
      });
    }

    if(action==="get_referral_account")return send(res,200,await getReferralAccount(user,key));
    if(action==="get_reward_account")return send(res,200,await getRewardAccount(user,key));
    if(action==="redeem_skill_points"){const x=await redeemSkillPoints(user,b,key);return send(res,x.ok?200:409,x);}

    if (action === "get_wallet") {
      const p = await profile(user, key);
      return send(res, 200, {
        ok: true,
        userId: user,
        wallet: p.wallet,
        dailyDrawsPlayed:
          p.lastPlayDate === samratDay().day ? p.dailyDrawsPlayed || 0 : 0,
        lastPlayDate: p.lastPlayDate || "",
        unverifiedVC: safeReservedVC(p),
        spendableVC: p.wallet - safeReservedVC(p),
        canWithdraw: p.canWithdraw === true && safeReservedVC(p) === 0,
        wins: p.wins || 0,
        losses: p.losses || 0,
        rounds: p.rounds || 0,
        isAdmin: (process.env.ADMIN_USER_IDS || "")
          .split(",")
          .map((x) => x.trim())
          .includes(user),
      });
    }

    if (action === "place_entry") {
      const x = await placeEntry(user, b, key);
      return send(res, x.ok ? 200 : 409, x);
    }

    if (action === "submit_gift_card") {
      const x = await submitGiftCard(user, b, key);
      return send(res, x.ok ? 200 : 400, x);
    }

    if (action === "auto_create_order") {
      const x = await autoCreateOrder(user, b, key);
      return send(res, x.ok ? 200 : 400, x);
    }

    if (action === "auto_create_payout") {
      const x = await autoCreatePayout(user, b, key);
      return send(res, x.ok ? 200 : 400, x);
    }

    if (action === "instent_create_order") {
      const x = await instentCreateOrder(user, b, key);
      return send(res, x.ok ? 200 : 400, x);
    }

    if (action === "instent_create_payout") {
      const x = await instentCreatePayout(user, b, key);
      return send(res, x.ok ? 200 : 400, x);
    }

    if (action === "paisapay_create_order") {
      const x = await paisaCreateOrder(user, b, key);
      return send(res, x.ok ? 200 : 400, x);
    }

    if (action === "paisapay_create_payout") {
      const x = await paisaCreatePayout(user, b, key);
      return send(res, x.ok ? 200 : 400, x);
    }

    if (action === "request_vc") {
      const x = await requestVC(user, b, key);
      return send(res, x.ok ? 200 : 400, x);
    }

    if (action === "admin_list_vc_requests") {
      const x = await adminListVCRequests(user, key);
      return send(res, x.ok ? 200 : 403, x);
    }

    if (action === "admin_decide_vc_request") {
      const x = await adminDecideVCRequest(user, b, key);
      return send(res, x.ok ? 200 : 409, x);
    }

    if (action === "admin_dashboard") {
      const d = await adminDashboard(user, key);
      return send(res, d.ok ? 200 : 403, d);
    }
    if (action === "admin_visitor_stats") {
      const d = await adminVisitorMetrics(user, key);
      return send(res, d.ok ? 200 : 403, d);
    }
    if (action === "admin_round_report") {
      const d = await adminRoundReport(user, b, key);
      return send(res, d.ok ? 200 : 403, d);
    }
    if (action === "admin_find_player") {
      const d = await adminFindPlayer(user, b, key);
      return send(res, d.ok ? 200 : 403, d);
    }
    if (action === "generate_vouchers") {
      const x = await makeVouchers(user, b, key);
      return send(res, x.ok ? 200 : 403, x);
    }
    if (action === "unused_vouchers") {
      const x = await unusedVouchers(user, key);
      return send(res, x.ok ? 200 : 403, x);
    }
    if (action === "redeem_voucher") {
      const result = await redeemVoucher(user, b, key);
      return send(res, result.ok ? 200 : 400, result);
    }

    if (action === "grant_coins") {
      const x = await grantCoins(user, b, key);
      return send(res, x.ok ? 200 : 403, x);
    }

    if (action === "my_history") {
      const data = await rows(
        "game_entries",
        [eq("userId", user), order("$createdAt", "desc"), lim(100)],
        key
      );

      const groups = new Map();

      for (const e of data) {
        if (!groups.has(e.roundId)) {
          if (groups.size >= 10) continue;
          groups.set(e.roundId, []);
        }

        groups.get(e.roundId).push({
          number: e.selectNumber,
          drawMode: isSingleDigitEntry(e)?'single':'exact',
          resultSource:isIndependentDigitEntry(e)?'independent':isLegacyDigitEntry(e)?'legacy':'exact',
          multiplier: entryMultiplier(e),
          stakeVC: e.stakeVc,
          payoutVC: e.payoutVc || 0,
          status: e.status,
          createdAt: e.$createdAt,
        });
      }

      const rounds = [...groups].map(([roundId, entries]) => ({
        roundId,
        entries,
        spentVC: entries.reduce((s, x) => s + x.stakeVC, 0),
        wonVC: entries.reduce((s, x) => s + x.payoutVC, 0),
      }));

      return send(res, 200, {
        ok: true,
        rounds,
        limitedTo: 100,
      });
    }

    if (action === "my_entries") {
      const current = roundFor(Date.now());
      const x = await rows(
        "game_entries",
        [eq("userId", user), eq("roundId", current.roundId), lim(100)],
        key
      );

      return send(res, 200, {
        ok: true,
        roundId: current.roundId,
        entries: x.map((y) => ({
          number: y.selectNumber,
          drawMode: isSingleDigitEntry(y)?'single':'exact',
          resultSource:isIndependentDigitEntry(y)?'independent':isLegacyDigitEntry(y)?'legacy':'exact',
          multiplier: entryMultiplier(y),
          stakeVC: y.stakeVc,
          status: y.status,
          payoutVC: y.payoutVc,
        })),
      });
    }
  } catch (e) {
    error("Game backend: " + e.message);
    return send(res, e.status === 409 ? 409 : 500, {
      ok: false,
      error: e.message || "Game service error. Check function logs.",
      code: e.status || 500,
    });
  }
};
