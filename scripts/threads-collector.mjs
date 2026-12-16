import { app } from 'electron';
import { profilesByLabel } from '../dist/domain/browser-profile.js';
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync, renameSync } from 'node:fs';
import { resolve, join, relative, isAbsolute, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createDiscoveryFrontier, extendWarmSlice, createDiscoveryDiagnostics, settleDiscoveryPage } from './discovery-frontier.mjs';
import { runtimePaths } from '../dist/infrastructure/config/runtime-paths.js';
import { createBrowserProfiles } from '../dist/infrastructure/browser/profile-repository.js';
import { createElectronSecretStore } from '../dist/infrastructure/secrets/electron-secret-store.js';
import { createBrowserHost } from '../dist/infrastructure/browser/browser-host.js';
import { createOwnedObserverResolver } from '../dist/infrastructure/browser/electron-observer-target.js';
import { createResponseObserverManager } from '../dist/infrastructure/browser/response-observer.js';
import { parseThreadsSearch } from '../dist/infrastructure/browser/threads-search-parser.js';
import { createThreadsCollectorStore } from '../dist/infrastructure/browser/threads-collector-store.js';
import { isWithinTimeRange } from '../dist/shared/time-range.js';
const hash=v=>createHash('sha256').update(v).digest('hex');
const arg=name=>{const i=process.argv.indexOf(name);return i<0?null:process.argv[i+1];};
async function timed(work,ms,code){let timer;try{return await Promise.race([work,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(code)),ms);})]);}finally{clearTimeout(timer);}}
const bounded=(n,min,max)=>Number.isSafeInteger(n)&&n>=min&&n<=max;
const validIsoDate=v=>typeof v==='string'&&v.trim().length>0&&Number.isFinite(Date.parse(v));
export async function runThreadsCollector({config,host,profileId,onProgress=()=>{},shouldStop=()=>false,resume=false,recoverStalled=true,onRecords=null,onQueryEnd=null,beforeNextPage=null,collectionLimitReason=null,continueQuerySlice=null}){
 if(!/^[a-z0-9][a-z0-9-]{2,80}$/.test(config.runId)||!Array.isArray(config.queries)||!config.queries.length||config.queries.length>1000||config.queries.some(q=>typeof q!=='string'||!q.trim()||q.length>200)||!bounded(config.maxScrollsPerQuery,0,200)||!bounded(config.maxMinutes,1,1440)||!bounded(config.targetTotal,1,50000)||!bounded(config.settleMs,2000,15000)||(config.maxReplayPages!==undefined&&!bounded(config.maxReplayPages,1,2000))||(config.warmPageLimit!==undefined&&!bounded(config.warmPageLimit,1,200))||(config.publishedAfter!==undefined&&!validIsoDate(config.publishedAfter))||(config.publishedBefore!==undefined&&!validIsoDate(config.publishedBefore))||(config.publishedAfter!==undefined&&config.publishedBefore!==undefined&&Date.parse(config.publishedAfter)>Date.parse(config.publishedBefore)))throw Error('CONFIG_INVALID');
 const timeWindow=config.publishedAfter||config.publishedBefore?{after:config.publishedAfter??null,before:config.publishedBefore??null}:null;
 const directory=resolve(config.output),rel=relative(resolve(process.cwd()),directory);
 if(!isAbsolute(config.output)||(rel!=='..'&&!rel.startsWith('..'+sep)&&!isAbsolute(rel)))throw Error('OUTPUT_MUST_BE_OUTSIDE_WORKSPACE');
 const runDirectory=join(directory,'runs',config.runId);mkdirSync(runDirectory,{recursive:true});
 const manifestPath=join(runDirectory,'manifest.json'),fingerprint=hash(JSON.stringify(config));
 let manifest=existsSync(manifestPath)?JSON.parse(readFileSync(manifestPath,'utf8')):null;
 if(manifest&&manifest.config_sha256!==fingerprint)throw Error('RUN_CONFIG_CHANGED');
 if(!manifest){manifest={run_id:config.runId,started_at:new Date().toISOString(),config_sha256:fingerprint,config};writeFileSync(manifestPath,JSON.stringify(manifest,null,2),{flush:true});}
 const store=createThreadsCollectorStore(directory),deadline=Date.parse(manifest.started_at)+config.maxMinutes*60000;
 if(store.count>=config.targetTotal)return {run_id:config.runId,stop_reason:'TARGET_REACHED',new_this_run:store.records().filter(r=>r.first_observation.run_id===config.runId).length,elapsed_ms:Date.now()-Date.parse(manifest.started_at),session_flush:'OK',summary:store.export()};
 if(Date.now()>deadline)throw Error('RUN_DEADLINE_EXPIRED_USE_NEW_RUN_ID');
 const stopPath=join(runDirectory,'STOP');if(existsSync(stopPath)){if(resume)renameSync(stopPath,stopPath+'.ack-'+Date.now());else throw Error('RUN_STOPPED_USE_RESUME');}
 const checkpointPath=join(runDirectory,'checkpoint.json');
 let checkpoint=existsSync(checkpointPath)?JSON.parse(readFileSync(checkpointPath,'utf8')):{job_index:0,batch_sequence:0};
 const modes=config.modes||['top','recent'];
 const jobs=config.interleaveModes===true?config.queries.flatMap(query=>modes.map(mode=>({query,mode}))):modes.flatMap(mode=>config.queries.map(query=>({query,mode})));
 if(jobs.some(j=>!['top','recent'].includes(j.mode)))throw Error('SEARCH_MODE_INVALID');
 const frontier=config.includeContextCandidates===true?createDiscoveryFrontier({platform:'threads',runId:config.runId,jobs,pageBudget:config.maxScrollsPerQuery,checkpoint,checkpointExisted:existsSync(checkpointPath),maxReplayPages:config.maxReplayPages}):null;
 const saveCheckpoint=()=>{if(frontier)checkpoint={...checkpoint,discovery_frontier:frontier.snapshot()};store.checkpoint(runDirectory,checkpoint);};
 let active=null,jobIndex=checkpoint.job_index,scrollIndex=0,epoch=0,closing=false,captureAdmission=true,stopReason=null,observer=null,observerStarted=0,reads=0,lastNext=null,lastEmbedded=null;
 const initial=store.count,pending=new Map(),requestInfo=new Map(),operations=new Map(),readers=new Set(),queryDiagnostics=[];let diagnostics=createDiscoveryDiagnostics(),lastDiagnosis=null,lastGeometry=null;
 const event=value=>{const row={at:new Date().toISOString(),...value,total:store.count};appendFileSync(join(runDirectory,'events.jsonl'),JSON.stringify(row)+'\n',{flush:true});writeFileSync(join(runDirectory,'status.json'),JSON.stringify(row,null,2));onProgress({event:row.event,total:store.count,...(typeof row.replaying==='boolean'?{replaying:row.replaying}:{}),new_this_run:store.count-initial,...(typeof row.query==='string'?{query:row.query}:{}),...(Number.isInteger(row.job_index)?{job_index:row.job_index}:{}),...(typeof row.stop_reason==='string'?{stop_reason:row.stop_reason}:{})});};
 const externalStop=()=>shouldStop()||existsSync(stopPath)||Date.now()>deadline;
 const check=()=>{if(stopReason)throw Error(stopReason);if(shouldStop()||existsSync(stopPath))throw Error('USER_STOP');if(Date.now()>deadline)throw Error('RUN_DEADLINE');const limit=collectionLimitReason?.();if(limit)throw Error(limit);};
 check();
 const profile=(await host.list()).find(p=>p.id===profileId&&p.platform==='threads');
 if(!profile||profile.persistenceError)throw Error('PROFILE_SELECTION_REQUIRED');
 let wc,manager,onRequest,onRendererGone,profileClosed=false,rendererReject=null;
 const rendererGone=new Promise((_resolve,reject)=>{rendererReject=reject;});
 rendererGone.catch(()=>{});
 const timedWithRenderer=(work,ms,code)=>Promise.race([timed(work,ms,code),rendererGone]);
 try {
 await host.open(profile.id);const target=host.observerTarget(profile.id);
 if(!target)throw Error('PROFILE_UNAVAILABLE');
 wc=target.contents;wc.setBackgroundThrottling(false);
 onRendererGone=(_e,details)=>{
  if(closing||details?.reason==='clean-exit')return;
  const reason=details?.reason==='oom'?'RENDERER_OOM':'RENDERER_CRASHED';
  stopReason=reason;
  event({event:'RENDERER_GONE',stop_reason:reason,reason:details?.reason??'unknown',exit_code:details?.exitCode??null});
  rendererReject?.(new Error(reason));
 };
 wc.on?.('render-process-gone',onRendererGone);
 const execute=script=>timedWithRenderer(wc.executeJavaScript(script),15000,'RENDERER_TIMEOUT');
 manager=createResponseObserverManager({resolveOwned:createOwnedObserverResolver(host),urlAllowed:url=>{try{const u=new URL(url);return u.origin==='https://www.threads.com'&&u.pathname.includes('graphql');}catch{return false;}},resourceTypes:['XHR','Fetch'],mimeTypes:['application/json','text/plain','text/html','text/javascript'],limits:{maxBodyBytes:12*1024*1024,maxBufferedBytes:32*1024*1024,maxTotalCapturedBytes:96*1024*1024,maxPendingRequests:100,maxResults:100,maxCapturedResponses:200,maxRunMs:60000,requestTimeoutMs:30000,commandTimeoutMs:5000}});
 const current=()=>{const t=host.observerTarget(profile.id);if(!t||t.webContentsId!==target.webContentsId||t.viewGeneration!==target.viewGeneration)throw Error('OWNER_CHANGED');};
 async function snapshot(){
  current();
  const s=await execute(`({url:location.href,text:document.body.innerText.slice(0,30000),login:!!document.querySelector('input[type="password"]'),alerts:[...document.querySelectorAll('[role="alert"],[role="dialog"]')].map(e=>e.innerText).join(' ').slice(0,3000),links:[...document.querySelectorAll('a[href*="/post/"]')].map(e=>e.href)})`);
  if(/login|checkpoint|challenge/.test(new URL(s.url).pathname)||s.login||/try again later|too many requests|temporarily blocked|tạm thời bị chặn/i.test(s.alerts))throw Error('ACCOUNT_BARRIER');
  if(active&&(new URL(s.url).searchParams.get('q')!==active.query||new URL(s.url).pathname!=='/search'))throw Error('NAVIGATION_CHANGED');return s;
 }
 async function persist(objects,method,digest,info){
  if(!active||closing||info&&info.epoch!==epoch)return;
  current();
  const parsed=parseThreadsSearch(objects,{query:active.query,mode:active.mode,collectedAt:new Date().toISOString(),method,includeContextCandidates:config.includeContextCandidates===true});
  if(!parsed.connections){if(info?.operation?.includes('Search')){diagnostics.add('unsupported_responses');}if(info?.operation?.includes('Search'))event({event:'SEARCH_SHAPE_UNSUPPORTED',operation:info.operation,root_keys:objects.map(o=>Object.keys(o?.data||{}))});return;}
  let filteredOutOfTimeRange=0;
  if(timeWindow){
   const totalParsed=parsed.records.length;
   parsed.records=parsed.records.filter(r=>isWithinTimeRange(r.published_at,timeWindow));
   filteredOutOfTimeRange=totalParsed-parsed.records.length;
   if(filteredOutOfTimeRange>0)diagnostics.add('filtered_out_of_time_range',filteredOutOfTimeRange);
  }
  diagnostics.add('parsed_batches');diagnostics.add('parsed_records',parsed.records.length);
  if(method==='BROWSER_RESPONSE'||lastNext===null)lastNext=parsed.has_next_page;
  const batchId=`${config.runId}-${++checkpoint.batch_sequence}`;
  const provenance={run_id:config.runId,batch_id:batchId,query_index:jobIndex,scroll_index:scrollIndex,method,response_sha256:digest,operation:info?.operation??null,request_id:info?.id??null};
  if(parsed.records.length&&onRecords)await onRecords(parsed.records,{...provenance,platform:'threads',observed_at:new Date().toISOString()});
  const saved=store.persist(parsed.records,provenance);diagnostics.add('new_roots',saved.new_records);checkpoint={...checkpoint,job_index:jobIndex};saveCheckpoint();
  event({event:'BATCH',...provenance,...saved,filtered_out_of_time_range:filteredOutOfTimeRange,has_next_page:parsed.has_next_page,skipped:parsed.skipped});
  const s=await snapshot();
  appendFileSync(join(runDirectory,'verification.jsonl'),JSON.stringify({batch_id:batchId,dom_sha256:hash(s.text),permalink_matches:parsed.records.filter(r=>s.links.includes(r.post_url)).map(r=>r.post_id),text_prefix_matches:parsed.records.filter(r=>s.text.includes(r.text.slice(0,60))).map(r=>r.post_id)})+'\n',{flush:true});
 }
 onRequest=(_e,method,p,child)=>{
  if(closing||!captureAdmission||child||method!=='Network.requestWillBeSent')return;
  let url;try{url=new URL(p.request?.url);}catch{return;}
  if(url.origin!=='https://www.threads.com'||!url.pathname.includes('graphql'))return;
  const requestEpoch=epoch;
  const task=(async()=>{let body=p.request.postData;if(!body&&p.request.hasPostData){try{body=(await wc.debugger.sendCommand('Network.getRequestPostData',{requestId:p.requestId})).postData;}catch{}}
   const name=new URLSearchParams(body||'').get('fb_api_req_friendly_name');const operation=name&&/^[A-Za-z0-9_]{1,200}$/.test(name)?name:null;
   requestInfo.set(p.requestId,{id:p.requestId,epoch:requestEpoch,operation});while(requestInfo.size>500)requestInfo.delete(requestInfo.keys().next().value);
   if(operation)operations.set(operation,(operations.get(operation)||0)+1);
   if(operation&&!operation.includes('Search'))observer?.ignoreRequest?.(p.requestId);
   if(operation?.includes('Search')&&requestEpoch===epoch)diagnostics.add('search_requests');
   if(operation?.includes('Search'))event({event:'SEARCH_REQUEST',operation,job_index:jobIndex,scroll_index:scrollIndex});
  })();pending.set(p.requestId,task);void task.finally(()=>pending.delete(p.requestId)).catch(()=>{stopReason='REQUEST_CAPTURE_FAILED';});
 };
 wc.debugger.on('message',onRequest);
 const decode=body=>{const text=Buffer.from(body).toString('utf8').replace(/^for\s*\(;;\);/,'');try{return [JSON.parse(text)];}catch{return text.split(/\r?\n/).flatMap(line=>{try{return [JSON.parse(line)];}catch{return [];}});}};
 async function attach(){
  if(observer&&Date.now()-observerStarted<45000&&observer.snapshot().state==='ATTACHED'){observer.resumeRequests?.();captureAdmission=true;return;}
  if(observer?.snapshot().state==='ATTACHED')await drain(true);
  manager.stopAll();captureAdmission=true;observer=await manager.attach(target,'LIVE');observerStarted=Date.now();const handle=observer;
  const reader=(async()=>{while(!closing){const read=await handle.read(1000);if(closing||read.kind==='END')break;if(read.kind!=='EVENT')continue;const e=read.event;
   if(e.kind!=='BODY'){event({event:'OBSERVER',code:e.code});continue;}
   reads++;try{if(pending.has(e.transportRequestId))await pending.get(e.transportRequestId);const info=requestInfo.get(e.transportRequestId);
    if(!info||info.epoch!==epoch||!info.operation?.includes('Search'))continue;
    diagnostics.add('response_bodies');
    if([401,403,429].includes(e.status)){stopReason='ACCOUNT_BARRIER';event({event:'HTTP_BARRIER',status:e.status});continue;}
    const objects=decode(e.body),errors=JSON.stringify(objects.flatMap(o=>o?.errors||o?.error||[]));
    if(/rate.?limit|challenge|checkpoint|login required|temporarily blocked/i.test(errors)){stopReason='ACCOUNT_BARRIER';event({event:'GRAPHQL_BARRIER',response_sha256:hash(e.body)});continue;}
    await persist(objects,'BROWSER_RESPONSE',hash(e.body),info);
   }catch(e){stopReason=e.message==='ACCOUNT_BARRIER'?'ACCOUNT_BARRIER':'CAPTURE_FAILED';event({event:'CAPTURE_FAILED',code:stopReason});}finally{reads--;requestInfo.delete(e.transportRequestId);}
  }})().catch(()=>{stopReason='OBSERVER_READER_FAILED';});
  readers.add(reader);void reader.finally(()=>readers.delete(reader));
 }
 async function embedded(){const strings=await execute(`(()=>{let n=0;const a=[];for(const s of document.querySelectorAll('script[type="application/json"]')){const t=s.textContent||'';n+=t.length;if(n>24000000||a.length>=200)throw Error('EMBEDDED_LIMIT');a.push(t);}return a;})()`);const digest=hash(strings.join('\n'));if(digest===lastEmbedded)return;lastEmbedded=digest;await persist(strings.flatMap(s=>{try{return[JSON.parse(s)];}catch{return[];}}),'EMBEDDED_DOCUMENT_JSON',digest,null);}
 async function drain(finish=false){
  if(['RENDERER_OOM','RENDERER_CRASHED'].includes(stopReason)||wc.isDestroyed())return;
  // A page barrier waits for received bodies/persistence, not global network idle.
  // At a handoff, freeze NEW request admission and wait boundedly for admitted Search traffic.
  if(finish){captureAdmission=false;observer?.pauseRequests?.();}
  let quiet=0;
  for(let n=0;n<120;n++){
   const state=observer?.snapshot();
   const busy=reads||pending.size||(finish?(state?.pendingRequests??0):0)||(state?.queuedResults??0)||(state?.activeReads??0);
   quiet=busy?0:quiet+1;if(quiet>=2)return;
   await sleep(100);
  }
  const finalState=observer?.snapshot();
  const activeWork=reads||pending.size||(finalState?.queuedResults??0)||(finalState?.activeReads??0);
  if(finish&&!activeWork){event({event:'CAPTURE_DRAIN_PARTIAL',pending_requests:finalState?.pendingRequests??0});return;}
  throw Error('CAPTURE_DRAIN_TIMEOUT');
 }
 try{
  event({event:'START',run_id:config.runId,existing_records:initial,profile_platform:profile.platform,code_sha256:hash(readFileSync(new URL(import.meta.url))),component_hashes:Object.fromEntries(['../dist/infrastructure/browser/threads-search-parser.js','../dist/infrastructure/browser/threads-collector-store.js','../dist/infrastructure/browser/browser-host.js'].map(path=>[path,hash(readFileSync(new URL(path,import.meta.url)))]))});
  const jobIndices=frontier?frontier.indices({resume,recoverStalled}):jobs.map((_,index)=>index).filter(index=>index>=checkpoint.job_index);
  for(const ji of jobIndices){
   check();await drain();if(beforeNextPage)await beforeNextPage();check();const slice=frontier?.begin(ji)??{allowed:true,replayDepth:0,maxScroll:config.maxScrollsPerQuery};
   if(frontier){checkpoint={...checkpoint,job_index:ji};saveCheckpoint();}
   if(!slice.allowed){event({event:slice.reason??'REPLAY_BUDGET_REACHED',job_index:ji,replay_depth:slice.replayDepth});continue;}
   diagnostics=createDiscoveryDiagnostics();lastDiagnosis=null;lastGeometry=null;active=jobs[ji];jobIndex=ji;epoch++;scrollIndex=0;lastNext=null;lastEmbedded=null;await attach();
   const url=new URL('https://www.threads.com/search');url.searchParams.set('q',active.query);url.searchParams.set('serp_type','default');if(active.mode==='recent')url.searchParams.set('filter','recent');
   event({event:'QUERY',job_index:ji,...active});await timedWithRenderer(wc.loadURL(url.href),30000,'NAVIGATION_TIMEOUT');await sleep(config.settleMs);check();await snapshot();await embedded();let noProgress=slice.emptyPages??0,queryStop='PAGE_BUDGET_REACHED';
   for(let scroll=1;scroll<=slice.maxScroll;scroll++){
    check();if(beforeNextPage)await beforeNextPage();check();if(store.count>=config.targetTotal)break;if(lastNext===false){queryStop='NATIVE_END_OBSERVED';event({event:'SOURCE_EXHAUSTED',job_index:ji});break;}
    await attach();scrollIndex=scroll;const count=store.count,beforeDiagnostics=diagnostics.snapshot();diagnostics.add('scrolls');
    const geometry=await execute(`(()=>{const root=document.scrollingElement;const scrollable=e=>e.clientHeight>250&&e.scrollHeight>e.clientHeight+100&&/auto|scroll/.test(getComputedStyle(e).overflowY);const primary=[...document.querySelectorAll('main,[role="main"]')].filter(scrollable);const candidates=primary.length?primary:root.scrollHeight>root.clientHeight+100?[]:[...document.querySelectorAll('div')].filter(scrollable);const e=candidates.sort((a,b)=>b.clientHeight-a.clientHeight)[0]||root;const before=e.scrollTop;e.scrollTo({top:e.scrollHeight,behavior:'instant'});return {before,after:e.scrollTop,height:e.scrollHeight,client:e.clientHeight,root:e===root};})()`);
    await settleDiscoveryPage({settleMs:config.settleMs,sleep,check,diagnostics,count:()=>store.count,beforeCount:count,
     pending:()=>observer?.snapshot().pendingRequests??0,refresh:async()=>{await snapshot();await embedded();await drain();}});const gained=store.count-count;noProgress=gained?0:scroll<=slice.replayDepth?noProgress:noProgress+1;
    if(frontier){check();frontier.page(ji,scroll,gained);saveCheckpoint();}
    lastDiagnosis=diagnostics.diagnose(beforeDiagnostics,{gained,hasNext:lastNext,pendingRequests:observer?.snapshot().pendingRequests??0});lastGeometry=geometry;
    event({event:'YIELD',job_index:ji,scroll_index:scroll,new_records:gained,no_progress:noProgress,replaying:scroll<=slice.replayDepth,...geometry,
     diagnosis:lastDiagnosis,diagnostics:diagnostics.snapshot()});
    if(scroll>slice.replayDepth&&noProgress>=4){queryStop='NO_PROGRESS';event({event:'NO_PROGRESS',job_index:ji});break;}
    if(extendWarmSlice(slice,{currentScroll:scroll,gained,pageBudget:config.maxScrollsPerQuery,warmPageLimit:config.warmPageLimit,maxReplayPages:config.maxReplayPages,canContinue:!onQueryEnd&&!!continueQuerySlice?.()}))event({event:'WARM_SLICE',job_index:ji,scroll_index:scroll,max_scroll:slice.maxScroll});
   }
   await drain(true);check();if(frontier)frontier.finish(ji,lastNext===false?'NATIVE_END_OBSERVED':queryStop);
   queryDiagnostics.push({query:active.query,mode:active.mode,reason:lastNext===false?'NATIVE_END_OBSERVED':queryStop,has_next_page:lastNext,last_diagnosis:lastDiagnosis,last_scroll:lastGeometry,...diagnostics.snapshot()});checkpoint={...checkpoint,job_index:ji+1};saveCheckpoint();
   if(onQueryEnd){const completedQuery=active.query;active=null;epoch++;manager.stopAll();await timed(Promise.allSettled([...readers,...pending.values()]),12000,'CAPTURE_DRAIN_TIMEOUT');wc.debugger.removeListener('message',onRequest);try{await onQueryEnd({window:wc,profileId:profile.id,platform:'threads',query:completedQuery,shouldStop:externalStop});}finally{if(!wc.isDestroyed())wc.debugger.on('message',onRequest);}check();}
   if(store.count>=config.targetTotal&&ji>=config.queries.length-1){stopReason='TARGET_REACHED';break;}
  }
  stopReason??=frontier?.stopReason()??'QUERY_BUDGET_COMPLETE';
 }catch(e){if(!['RENDERER_OOM','RENDERER_CRASHED'].includes(stopReason))stopReason=e.message;}
 finally{
  if(!['RENDERER_OOM','RENDERER_CRASHED','CAPTURE_DRAIN_TIMEOUT','USER_STOP','RAW_BUDGET_REACHED','RAW_PLATFORM_SOFT_CAP_REACHED'].includes(stopReason)&&!wc.isDestroyed()){try{await drain(true);}catch{stopReason='CAPTURE_DRAIN_TIMEOUT';}}active=null;closing=true;manager.stopAll();if(!wc.isDestroyed()){wc.debugger.removeListener('message',onRequest);if(onRendererGone)wc.removeListener?.('render-process-gone',onRendererGone);}let sessionFlush='OK';
  try{await timed(Promise.allSettled([...readers,...pending.values()]),12000,'CAPTURE_DRAIN_TIMEOUT');await timed(host.close(profile.id),60000,'SESSION_FLUSH_TIMEOUT');profileClosed=true;}catch{sessionFlush='FAILED';}
  const receipt={run_id:config.runId,stop_reason:stopReason,new_this_run:store.records().filter(r=>r.first_observation.run_id===config.runId).length,new_this_invocation:store.count-initial,elapsed_ms:Date.now()-Date.parse(manifest.started_at),session_flush:sessionFlush,summary:store.export(),operations:Object.fromEntries(operations),diagnostics:queryDiagnostics,checkpoint,content_review:'NOT_REQUESTED'};
  writeFileSync(join(runDirectory,'receipt.json'),JSON.stringify(receipt,null,2),{flush:true});event({event:'STOP',...receipt});
  return receipt;
 }
 } finally {
  active=null;closing=true;manager?.stopAll();
  if(wc&&!wc.isDestroyed()){if(onRequest)wc.debugger.removeListener('message',onRequest);if(onRendererGone)wc.removeListener?.('render-process-gone',onRendererGone);}
  if(!profileClosed)await timed(host.close(profile.id),60000,'SESSION_FLUSH_TIMEOUT');
 }
}

async function main(){
 const configPath=arg('--config');if(!configPath)throw Error('CONFIG_REQUIRED');
 const config=JSON.parse(readFileSync(resolve(configPath),'utf8'));
 const paths=runtimePaths(app.getPath('appData'));
 for(const [name,path]of Object.entries(paths)){mkdirSync(path,{recursive:true});app.setPath(name,path);}
 app.setName('FindLink');app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
 if(!app.requestSingleInstanceLock())throw Error('CSD_ALREADY_RUNNING');
 let stopping=false,finished=false;
 const onClosed=()=>{stopping=true;};
 const onQuit=e=>{if(!finished){e.preventDefault();stopping=true;}};
 app.on('window-all-closed',onClosed);app.on('before-quit',onQuit);
 await app.whenReady();
 const profiles=createBrowserProfiles(join(paths.userData,'data'));
 const label = config.profileLabel || 'FindLink Threads';
 const matches = profilesByLabel((await profiles.list()).filter(p=>p.platform==='threads'), label);
 if(matches.length>1)throw Error('PROFILE_AMBIGUOUS');
 const profile=matches[0]||await profiles.create(label,'threads');
 const host=createBrowserHost({profiles,secrets:createElectronSecretStore(join(paths.userData,'secrets')),journalDirectory:join(paths.userData,'data','session-snapshots'),manualLoginEnabled:true,backgroundThrottling:false});
 let receipt;
 try{
  const {ensureThreadsLogin}=await import('./threads-login.mjs');
  await host.open(profile.id);const wc=host.observerTarget(profile.id)?.contents;if(!wc)throw Error('PROFILE_UNAVAILABLE');
  await timed(ensureThreadsLogin(wc,resolve('.env'),script=>timed(wc.executeJavaScript(script),15000,'RENDERER_TIMEOUT')),45000,'LOGIN_TIMEOUT');
  receipt=await runThreadsCollector({config,host,profileId:profile.id,resume:process.argv.includes('--resume'),shouldStop:()=>stopping,onProgress:value=>console.log(JSON.stringify(value))});
 }finally{await host.shutdown();finished=true;app.removeListener('window-all-closed',onClosed);app.removeListener('before-quit',onQuit);}
 app.exit(receipt.stop_reason==='ACCOUNT_BARRIER'?3:receipt.session_flush==='OK'&&['TARGET_REACHED','QUERY_BUDGET_COMPLETE','SOURCE_EXHAUSTED','REPLAY_BUDGET_REACHED','USER_STOP','RUN_DEADLINE','WINDOW_CLOSED'].includes(receipt.stop_reason)?0:1);
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(e=>{console.error('THREADS_COLLECTOR_FAILED:'+e.message);app.exit(1);});
