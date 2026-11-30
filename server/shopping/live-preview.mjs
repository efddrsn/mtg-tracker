// Operational preview, separate from the Magic Hub and WhatsApp transport.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { openCatalog } from './catalog.mjs';
import { createPreviewRuntime, previewConfiguration } from './preview-server.mjs';
const env={...process.env,SHOPPING_PREVIEW_MODE:'catalog',SHOPPING_LIVE_REFRESH:'1',
 SHOPPING_PREVIEW_HOST:process.env.SHOPPING_PREVIEW_HOST??'0.0.0.0'};
if(!env.SHOPPING_PREVIEW_ORIGIN&&env.RAILWAY_PUBLIC_DOMAIN)env.SHOPPING_PREVIEW_ORIGIN='https://'+env.RAILWAY_PUBLIC_DOMAIN;
const config=previewConfiguration(env);
const delay=Number(env.SHOPPING_SYNC_START_DELAY_MS??0);
if(!Number.isSafeInteger(delay)||delay<0||delay>86400000)throw new Error('Invalid initial sync delay');
let child=null, runtime=null,timer=null,stopping=false,lastScryfallAttempt=0;
async function cli(...args){
 const p=spawn(process.execPath,['server/shopping/catalog-cli.mjs',...args],{env,stdio:'inherit'});
 child=p;
 try{const [code]=await once(p,'exit');return code??1;}finally{if(child===p)child=null;}
}
async function cycle(){
 if(stopping)return;
 try{
  const catalog=openCatalog(join(config.dataDir,'catalog.sqlite'));
  let store;
  try{store=catalog.getStore('moxland');}finally{catalog.close();}
  if(store?.enabled&&store.accessStatus!=='blocked'&&(!store.pauseUntil||Date.parse(store.pauseUntil)<=Date.now())){
   if(!store.lastProbeRun)await cli('sample','moxland');
   if(!stopping)await cli('schedule');
  }
  if(!stopping && env.SHOPPING_SCRYFALL_SYNC==='1' && Date.now()-lastScryfallAttempt>=24*3600000){
   lastScryfallAttempt=Date.now();
   const result=await cli('scryfall');
   if(result!==0)console.error('shopping_scryfall_sync_failed code='+result);
  }
 }catch(error){console.error(JSON.stringify({event:'shopping_sync_error',message:error.message}));}
 finally{if(!stopping)timer=setTimeout(cycle,3600000);}
}
if(await cli('seed')!==0)throw new Error('Unable to initialize catalog');
runtime=createPreviewRuntime(config,{logger:console.error});
runtime.server.listen(config.port,config.bind,()=>{
 console.log(JSON.stringify({event:'shopping_preview_ready',mode:'catalog',port:config.port,agent:config.model?'model':'commands',liveRefresh:true}));
 if(env.SHOPPING_LIGA_HOST_PROBE==='1')void import('./liga-host-probe.mjs').then(({runHostedLigaProbe})=>runHostedLigaProbe(config.dataDir)).catch(error=>console.error('liga_host_probe_error '+JSON.stringify({message:error.message})));
 if(env.SHOPPING_BOOT_SMOKE==='1')void import('./hosted-smoke.mjs').then(({hostedSmoke})=>hostedSmoke(config)).catch(error=>console.error(JSON.stringify({event:'hosted_smoke_failed',message:error.message})));
});
if(env.SHOPPING_SYNC_ENABLED==='1')timer=setTimeout(cycle,delay);
async function stop(){
 if(stopping)return;
 stopping=true;clearTimeout(timer);
 if(child)child.kill('SIGTERM');
 await runtime.close();
}
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>{void stop();});
