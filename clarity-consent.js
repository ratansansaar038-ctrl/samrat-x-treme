/* Optional Microsoft Clarity analytics. No tag is loaded before adult opt-in. */
(function(){
  'use strict';
  const key='samratClarityConsentV1';
  const allowed=new Set(['/','/index.html','/number-draw.html','/speed-tap.html','/memory-x.html','/math-challenge.html','/play.html']);
  if(!allowed.has(location.pathname)||!['samratxtreme.online','www.samratxtreme.online'].includes(location.hostname))return;
  for(const [k,v] of new URLSearchParams(location.search))if(!((k==='v'&&/^\d+$/.test(v))||(k==='game'&&['exact','single'].includes(v))))return;
  let choice=null,loaded=false,bar=null;
  try{choice=localStorage.getItem(key)}catch{}
  function start(){
    if(loaded||choice!=='adult-granted')return;
    loaded=true;
    window.clarity=window.clarity||function(){(window.clarity.q=window.clarity.q||[]).push(arguments)};
    window.clarity('consentv2',{ad_Storage:'denied',analytics_Storage:'granted'});
    (function(c,l,a,r,i,t,y){
        c[a]=c[a]||function(){(c[a].q=c[a].q||[]).push(arguments)};
        t=l.createElement(r);t.async=1;t.src="https://www.clarity.ms/tag/"+i;
        y=l.getElementsByTagName(r)[0];y.parentNode.insertBefore(t,y);
    })(window, document, "clarity", "script", "ztaj4vohm6");
  }
  function remember(value){choice=value;try{localStorage.setItem(key,value)}catch{}}
  function close(){if(bar){bar.remove();bar=null}}
  function button(label,action){const b=document.createElement('button');b.type='button';b.textContent=label;b.style.cssText='border:1px solid #9878c1;border-radius:8px;padding:9px 12px;background:#35234b;color:white;font:600 13px system-ui;cursor:pointer';b.addEventListener('click',action);return b}
  function show(){
    if(bar)return;
    bar=document.createElement('aside');bar.setAttribute('aria-label','Optional analytics consent');
    bar.style.cssText='position:fixed;bottom:12px;left:12px;right:12px;max-width:480px;margin:auto;z-index:10000;background:#1d102d;color:white;padding:13px;border:1px solid #9868c8;border-radius:12px;box-shadow:0 4px 20px #0008;font:13px/1.5 system-ui';
    const p=document.createElement('p');p.style.margin='0 0 8px';p.textContent='Optional analytics: Microsoft Clarity records clicks and page interactions to help improve the site. Allow only if you are 18 or older. You can play without analytics.';
    const row=document.createElement('div');row.style.cssText='display:flex;gap:8px;flex-wrap:wrap;align-items:center';
    row.append(button('18+ • Allow analytics',()=>{remember('adult-granted');close();start()}),button('No thanks',()=>{remember('denied');if(loaded){window.clarity?.('consentv2',{ad_Storage:'denied',analytics_Storage:'denied'});location.reload();return}close()}));
    const a=document.createElement('a');a.href='/privacy.html';a.textContent='Privacy';a.style.color='#ffe080';row.append(a);bar.append(p,row);document.body.append(bar);
  }
  function init(){
    // Keep account and player identifiers out of recordings, including dynamic panels.
    document.querySelectorAll('input,textarea,[contenteditable],#authPanel,#signedPanel,#sharedWalletPanel,#sharedWalletContent,#playerPanel,#adminPanel,#singleDigitVCPanel,#singleDigitMessage,#dailyStreakPanel,#finalePanel,#nearMissNotice,#redeemVoucherPanel,#homeTopPlayersList,#leaderboard,#userName,#wallet,#guestMsg').forEach(el=>el.setAttribute('data-clarity-mask','true'));
    const settings=button('Analytics privacy',show);settings.style.cssText+=';display:block;margin:12px auto;font-size:11px;';
    (document.querySelector('main')||document.body).append(settings);
    if(choice==='adult-granted')start();else if(choice!=='denied')show();
    window.addEventListener('storage',e=>{if(e.key===key&&e.newValue!=='adult-granted'&&loaded){window.clarity?.('consentv2',{ad_Storage:'denied',analytics_Storage:'denied'});location.reload()}});
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init,{once:true});else init();
})();
