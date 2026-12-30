import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, chmodSync, linkSync, renameSync, statSync, existsSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';
const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const modules =
  process.env.PI_RECAP_TEST_NODE_MODULES ||
  [
    join(REPO_ROOT, 'forks/pi/node_modules'),
    '/home/agent/.local/share/pi-fork/node_modules',
    join(process.env.HOME || '', '.local/share/pi-fork/node_modules'),
  ].find((d) => d && existsSync(join(d, '@earendil-works')));
if (!modules) throw Error('Set PI_RECAP_TEST_NODE_MODULES to the tested Pi node_modules');
const require = createRequire(join(modules, 'package.json'));
const { createJiti } = require('jiti');
const sdkAliases = { '@earendil-works/pi-tui': join(modules, '@earendil-works/pi-tui/dist/index.js'), '@earendil-works/pi-ai': join(modules, '@earendil-works/pi-ai/dist/index.js') };
const jiti = createJiti(import.meta.url, { alias: sdkAliases });
const mod = await jiti.import('../../extensions/session-recap/index.ts');
const accounting = await jiti.import('../../extensions/session-recap/accounting.ts');
function fixture() {
 const handlers = {}, commands = {}, flags = {}, widgets = [], notices = [];
 const dir = mkdtempSync(join(tmpdir(), 'recap-offline-'));
 let calls = 0, captured, resolve;
 const response = {role:'assistant', provider:'amazon-bedrock', model:'active', api:'bedrock-converse-stream', content:[{type:'text',text:'Fixing the parser; next check the fixture.'}], stopReason:'stop', usage:{input:1000,cacheRead:2000,cacheWrite:500,output:100,totalTokens:3600,cost:{input:.003,cacheRead:.0006,cacheWrite:.001875,output:.0015,total:.006975},provider:{source:'provider',inputTokens:1000,outputTokens:100}}};
 const entries = [{type:'message',id:'u',message:{role:'user',content:'Fix parser'}},{type:'message',id:'a',message:{role:'assistant',content:[{type:'text',text:'Investigated parser and reproduced issue. '.repeat(12)},{type:'toolCall',name:'bash',arguments:{secret:'NEVER-SEND'}}],stopReason:'stop'}}];
 const ctx = { mode:'tui',hasUI:true,model:{provider:'amazon-bedrock',id:'active',api:'bedrock-converse-stream',cost:{input:3,cacheRead:.3,cacheWrite:3.75,output:15}},isIdle:()=>true,hasPendingMessages:()=>false,sessionManager:{getBranch:()=>entries,getSessionId:()=> 'offline',getSessionFile:()=>join(dir,'session.jsonl'),buildSessionProjection:()=>({messages:entries.map(e=>e.message)})},ui:{getEditorText:()=>'',setWidget:(k,v)=>widgets.push(v),setStatus:()=>{},theme:{fg:(_,s)=>s,bold:s=>s},onTerminalInput:fn=>{ctx.input=fn;return ()=>{ctx.input=undefined}},notify:(text)=>notices.push(text)},modelRegistry:{streamSimple:(model,context,options)=>{calls++;captured={model,context,options};return {result:()=>new Promise(r=>{resolve=()=>r(response)})}}}};
 const pi={on:(name,fn)=>handlers[name]=fn,registerCommand:(name,cmd)=>commands[name]=cmd,registerFlag:(name,f)=>flags[name]=f.default,getFlag:name=>flags[name]};
 mod.default(pi);
 return {ctx,handlers,commands,flags,widgets,notices,entries,response,dir,get calls(){return calls},get captured(){return captured},finish:()=>resolve(),cleanup:()=>rmSync(dir,{recursive:true,force:true})};
}
test('projected, bounded context excludes raw tools, thinking and controls',()=>{
 const f=fixture();
 try { const text=mod.projectedTranscript(f.ctx); assert(!text.includes('NEVER-SEND')); assert(text.includes('Fix parser')); assert(text.length<=12000); f.ctx.sessionManager.buildSessionProjection=()=>({messages:[{role:'user',content:'[redacted]\u001b[31m\u202e'},{role:'toolResult',content:'secret'}]}); assert.equal(mod.projectedTranscript(f.ctx),'Recent activity (since the user\'s last message):\nUser: [redacted]'); } finally {f.cleanup()}
});
test('ambient active runtime, bounded request; cancellation records paid usage, drops UI, dedupes attempts', async()=>{
 const f=fixture();
 try {
 await f.handlers.session_start({reason:'startup'},f.ctx);
 const pending=f.commands.recap.handler('',f.ctx); await Promise.resolve();
 assert.equal(f.calls,1); assert.equal(f.captured.model,f.ctx.model); assert.equal(f.captured.options.maxTokens,256); assert.equal(f.captured.options.maxRetries,0); assert.equal(f.captured.options.cacheRetention,'none'); assert.deepEqual(f.captured.options.performanceCorrelation,{purpose:'recap',sessionId:'offline'}); assert(!JSON.stringify(f.captured.context).includes('NEVER-SEND'));
 await f.handlers.input({},f.ctx); f.finish(); await pending;
 assert(!f.widgets.some(v=>typeof v==='function'));
 const rows=readFileSync(join(f.dir,'session.jsonl.recap-usage.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
 assert.equal(rows.length,2); assert.equal(rows[1].outcome,'cancelled'); assert.equal(rows[1].usage.input,1000); assert.equal(rows[1].repricedUsd,.006975);
 await f.commands.recap.handler('',f.ctx); assert.equal(f.calls,1);
 const totals=accounting.summarizeUsage(rows); assert.equal(totals.attempts,1); assert.equal(totals.repricedUsd,.006975);
 } finally {await f.handlers.session_shutdown({},f.ctx); f.cleanup()}
});
test('headless, pending queue, composing and active foreground never call',async()=>{
 for(const change of [c=>{c.mode='rpc';c.hasUI=false;},c=>c.hasPendingMessages=()=>true,c=>c.ui.getEditorText=()=> 'draft',c=>c.isIdle=()=>false]) {
  const f=fixture();try {change(f.ctx); await f.commands.recap.handler('',f.ctx); assert.equal(f.calls,0); await f.handlers.session_start({reason:'startup'},f.ctx); assert.equal(f.calls,0)}finally{await f.handlers.session_shutdown({},f.ctx); f.cleanup()}
 }
});
test('late results after branch/progress/shutdown keep original-session paid receipt without display',async()=>{
 for(const event of ['session_tree','session_compact','message_end','session_shutdown']) {
  const f=fixture();try {
   await f.handlers.session_start({reason:'resume'},f.ctx);
   const pending=f.commands.recap.handler('',f.ctx);await Promise.resolve();
   await f.handlers[event]({},f.ctx); f.finish();await pending;
   assert(!f.widgets.some(v=>typeof v==='function'));
   const rows=accounting.readUsage(join(f.dir,'session.jsonl'));
   assert.equal(rows[1].outcome,'cancelled');assert.equal(rows[1].usage.output,100);
  }finally{await f.handlers.session_shutdown({},f.ctx);f.cleanup()}
 }
});
test('shown widget fits narrow Unicode widths, no retained height; wheel keeps it, refocus dismisses',async()=>{
 const tui=await import(pathToFileURL(join(modules,'@earendil-works/pi-tui/dist/index.js')));
 const f=fixture();try {
  await f.handlers.session_start({reason:'startup'},f.ctx);
  f.response.content=[{type:'text',text:'Parser 界🙂 '.repeat(45)+'\u001b[31m\u202e'}];
  const pending=f.commands.recap.handler('',f.ctx);await Promise.resolve();f.finish();await pending;
  const factory=f.widgets.find(v=>typeof v==='function');assert(factory);
  const widget=factory({},f.ctx.ui.theme);
  for(const width of [1,4,12,80,200]) {const lines=widget.render(width);assert(lines.length<=5);for(const line of lines) assert(tui.visibleWidth(line)<=width)}
  f.ctx.input('\u001b[<64;1;1M');assert.equal(f.widgets.at(-1),factory,'fullscreen wheel input no longer dismisses');
  f.ctx.input('\u001b[I');assert.equal(f.widgets.at(-1),undefined);
 }finally{await f.handlers.session_shutdown({},f.ctx);f.cleanup()}
});
test('widget uses wide available cells and reflows the same sanitized Unicode summary on resize',async()=>{
 const tui=await import(pathToFileURL(join(modules,'@earendil-works/pi-tui/dist/index.js')));
 const f=fixture();try {
  f.response.content=[{type:'text',text:'Parser 界🙂 e\u0301 '.repeat(40)+'\u001b[31m\u202e'}];
  const pending=f.commands.recap.handler('',f.ctx);await Promise.resolve();f.finish();await pending;
  const widget=f.widgets.find(v=>typeof v==='function')({},f.ctx.ui.theme);
  const wide=widget.render(200), medium=widget.render(120);
  assert(tui.visibleWidth(wide[1])>120,'200-cell window must not retain a fixed wrap cap');
  assert(tui.visibleWidth(medium[1])>100,'120-cell window must use more than 100 cells');
  const narrow=widget.render(12);
  assert.equal(narrow.length,5);assert(narrow.at(-1).endsWith(' …'),'clipped body retains ellipsis');
  for(const width of [1,4,12,80,120,200]) {
   const lines=widget.render(width);assert(lines.length<=5);
   for(const line of lines) {assert(tui.visibleWidth(line)<=width);assert(!/[\u202e]/u.test(line));assert(!line.includes('\u001b[31m'));assert(!line.includes('\ufffd'))}
  }
  assert.deepEqual(widget.render(200),wide,'re-expansion reflows original summary, not clipped rows');
  assert.deepEqual(widget.render(120),medium);assert.equal(f.calls,1,'resize never generates another recap');
 }finally{await f.handlers.session_shutdown({},f.ctx);f.cleanup()}
});
test('timer ownership and settled-only idle; focus split sequences and composition guard',async()=>{
 const realSet=globalThis.setTimeout,realClear=globalThis.clearTimeout;
 const timers=new Map();let id=0;
 globalThis.setTimeout=(fn,ms)=>{const key=++id;timers.set(key,{fn,ms});return key};globalThis.clearTimeout=key=>timers.delete(key);
 const f=fixture();try {
  await f.handlers.session_start({reason:'resume'},f.ctx);assert.equal(f.calls,0);assert.equal(timers.size,1);assert.equal([...timers.values()][0].ms,120000);
  await f.handlers.agent_start({},f.ctx);assert.equal(timers.size,0);
  await f.handlers.agent_settled({},f.ctx);assert.equal(timers.size,1);
  f.ctx.input('\u001b[');f.ctx.input('O');assert.equal(timers.size,1);assert.equal([...timers.values()][0].ms,90000);
  f.ctx.ui.getEditorText=()=> 'composing';const [timerId,timer]=[...timers.entries()][0];timers.delete(timerId);timer.fn();await Promise.resolve();assert.equal(f.calls,0);
  f.ctx.input('\u001b[I');assert.equal(timers.size,0);
 }finally{await f.handlers.session_shutdown({},f.ctx);f.cleanup();globalThis.setTimeout=realSet;globalThis.clearTimeout=realClear}
});
test('real installed projection honors omission and replacement; real loader accepts one recap',async()=>{
 const core=await import(pathToFileURL(join(modules,'@earendil-works/pi-coding-agent/dist/core/session-manager.js')));
 const loader=await import(pathToFileURL(join(modules,'@earendil-works/pi-coding-agent/dist/core/extensions/loader.js')));
 const f=fixture();try {
  const entries=[{type:'message',id:'u',parentId:null,timestamp:'2026-01-01',message:{role:'user',content:'SECRET',timestamp:1}},{type:'context_edit',id:'r',parentId:'u',timestamp:'2026-01-01',targetId:'u',replacement:{content:'safe replacement'}}];
  f.ctx.sessionManager.buildSessionProjection=()=>core.buildSessionProjection(entries,'r');
  assert(mod.projectedTranscript(f.ctx).includes('safe replacement'));assert(!mod.projectedTranscript(f.ctx).includes('SECRET'));
  entries.push({type:'context_edit',id:'o',parentId:'r',timestamp:'2026-01-01',targetId:'u',replacement:null});
  f.ctx.sessionManager.buildSessionProjection=()=>core.buildSessionProjection(entries,'o');assert.equal(mod.projectedTranscript(f.ctx),'');
  const result=await loader.loadExtensions([fileURLToPath(new URL('../../extensions/session-recap/index.ts',import.meta.url))],f.dir);
  assert.deepEqual(result.errors,[]);assert.equal(result.extensions.length,1);
 }finally{f.cleanup()}
});
test('resume/reload dedupes unchanged attempts; unknown crashes are not counted as free',async()=>{
 const f=fixture();try {
  await f.handlers.session_start({reason:'startup'},f.ctx);
  const pending=f.commands.recap.handler('',f.ctx);await Promise.resolve();f.finish();await pending;
  await f.handlers.session_shutdown({},f.ctx);await f.handlers.session_start({reason:'reload'},f.ctx);
  await f.commands.recap.handler('',f.ctx);assert.equal(f.calls,1);
  const total=accounting.summarizeUsage([{kind:'recap_auxiliary',attemptId:'crash',phase:'started',estimatedUsd:null,repricedUsd:null}]);assert.equal(total.unknown,1);
 }finally{await f.handlers.session_shutdown({},f.ctx);f.cleanup()}
});
test('registered custom API uses same active registry; no auth gate/fallback',async()=>{
 const f=fixture();try {
  f.ctx.model={...f.ctx.model,provider:'custom',id:'custom-active',api:'custom-unregistered-in-compat'};
  f.response.provider='custom';f.response.model='custom-active';f.response.api=f.ctx.model.api;
  const pending=f.commands.recap.handler('',f.ctx);await Promise.resolve();assert.equal(f.captured.model,f.ctx.model);f.finish();await pending;
  assert.equal(f.calls,1);assert(f.widgets.some(v=>typeof v==='function'));
 }finally{await f.handlers.session_shutdown({},f.ctx);f.cleanup()}
});
test('accounting unavailable fails closed before dispatch; provider-error usage is kept',async()=>{
 const f=fixture();try {
  f.ctx.sessionManager.getSessionFile=()=>join(f.dir,'absent','session.jsonl');
  await f.commands.recap.handler('',f.ctx);assert.equal(f.calls,0);
  f.ctx.sessionManager.getSessionFile=()=>join(f.dir,'session.jsonl');
  f.response.stopReason='error';
  const pending=f.commands.recap.handler('',f.ctx);await Promise.resolve();f.finish();await pending;
  assert.equal(f.calls,1);assert(!f.widgets.some(v=>typeof v==='function'));
  assert.equal(accounting.readUsage(join(f.dir,'session.jsonl'))[1].outcome,'error');
 }finally{await f.handlers.session_shutdown({},f.ctx);f.cleanup()}
});
test('unsafe receipt symlink refuses before any dispatch',async()=>{
 const f=fixture();try {
  const target=join(f.dir,'other');writeFileSync(target,'preserve\n');symlinkSync(target,join(f.dir,'session.jsonl.recap-usage.jsonl'));
  await f.commands.recap.handler('',f.ctx);assert.equal(f.calls,0);assert.equal(readFileSync(target,'utf8'),'preserve\n');
 }finally{await f.handlers.session_shutdown({},f.ctx);f.cleanup()}
});
test('missing normalized-zero usage explicitly unknown, not free',()=>{
 const row=accounting.usageRecord({attemptId:'x',sessionId:'s',model:{provider:'p',id:'m',cost:{input:1,output:2,cacheRead:1,cacheWrite:1}},outcome:'error',response:{usage:{input:0,output:0,cacheRead:0,cacheWrite:0,cost:{total:0}}}});
 assert.equal(row.coverage,'unknown'); assert.equal(row.repricedUsd,null); assert.equal(row.estimatedUsd,null);
});

for (const unsafe of ['valid-json-symlink','nonprivate','hardlink','directory','oversize']) {
 test(`checked reader refuses ${unsafe} at startup, restoration, cost and before append`,async()=>{
  const f=fixture(), file=join(f.dir,'session.jsonl'), path=`${file}.recap-usage.jsonl`;
  const json=JSON.stringify({kind:'recap_auxiliary',attemptId:'old',phase:'started',transcriptHash:'valid-hash'})+'\n';
  try {
   if(unsafe==='valid-json-symlink') {const target=join(f.dir,'target');writeFileSync(target,json,{mode:0o600});symlinkSync(target,path)}
   if(unsafe==='nonprivate') {writeFileSync(path,json,{mode:0o600});chmodSync(path,0o644)}
   if(unsafe==='hardlink') {writeFileSync(path,json,{mode:0o600});linkSync(path,join(f.dir,'alias'))}
   if(unsafe==='directory') {execFileSync('mkdir',[path])}
   if(unsafe==='oversize') {writeFileSync(path,'{}'+' '.repeat(8*1024*1024)+'\n',{mode:0o600})}
   assert.throws(()=>accounting.readUsage(file));
   await f.handlers.session_start({reason:'startup'},f.ctx);
   await f.commands.recap.handler('cost',f.ctx);assert(f.notices.some(text=>text.includes('unavailable')));
   await f.commands.recap.handler('',f.ctx);assert.equal(f.calls,0);
  }finally{await f.handlers.session_shutdown({},f.ctx);f.cleanup()}
 });
}
test('FIFO reader and writer refuse without hanging; descriptor owner validation precedes read',()=>{
 const f=fixture();try {
  const file=join(f.dir,'session.jsonl');execFileSync('mkfifo',['-m','600',`${file}.recap-usage.jsonl`]);
  const script=`const {createRequire}=require('node:module');const req=createRequire(${JSON.stringify(join(modules,'package.json'))});const {createJiti}=req('jiti');(async()=>{const a=await createJiti(${JSON.stringify(fileURLToPath(new URL('../../extensions/session-recap/accounting.ts',import.meta.url)))},{alias:${JSON.stringify(sdkAliases)}}).import(${JSON.stringify(fileURLToPath(new URL('../../extensions/session-recap/accounting.ts',import.meta.url)))});let refused=0;try{a.readUsage(${JSON.stringify(file)})}catch{refused++}try{a.beginUsage(${JSON.stringify(file)},'s',{provider:'p',id:'m'},'hash')}catch{refused++}if(refused!==2)process.exitCode=1})()`;
  const result=spawnSync(process.execPath,['-e',script],{timeout:15000,encoding:'utf8'});assert.equal(result.error,undefined);assert.equal(result.status,0,result.stderr);
  rmSync(`${file}.recap-usage.jsonl`);writeFileSync(`${file}.recap-usage.jsonl`,'{}\n',{mode:0o600});
  const getuid=process.getuid;try {process.getuid=()=>getuid()+1;assert.throws(()=>accounting.readUsage(file))}finally{process.getuid=getuid}
 }finally{f.cleanup()}
});
function priceRow(usage, cost={input:3,output:15,cacheRead:.3,cacheWrite:3.75}) {
 return accounting.usageRecord({attemptId:'priced',sessionId:'s',outcome:'shown',model:{provider:'p',id:'m',cost},response:{provider:'p',model:'m',usage}});
}
test('mixed positive/default-zero counters stay partial with inspectable contributions, not full price',()=>{
 const row=priceRow({input:1000,output:0,cacheRead:0,cacheWrite:0,cost:{total:.003},provider:{raw:{inputTokens:1000}}});
 assert.equal(row.coverage,'partial');assert.deepEqual(row.unknownCounters,['output','cacheRead','cacheWrite']);
 assert.equal(row.repricedUsd,null);assert.equal(row.estimatedUsd,null);assert.equal(row.knownContributionUsd,.003);
 const total=accounting.summarizeUsage([row]);assert.equal(total.unknown,1);assert.equal(total.partial,1);assert.equal(total.repricedUsd,0);assert.equal(total.knownContributionUsd,.003);
});
test('provider-proven priced zeros are complete, optional reasoning/total do not poison coverage',()=>{
 const row=priceRow({input:1000,output:0,cacheRead:0,cacheWrite:0,cost:{total:.003},provider:{cachedTokens:0,cacheWriteTokens:0,raw:{inputTokens:1000,outputTokens:0}}});
 assert.equal(row.coverage,'complete');assert.deepEqual(row.unknownCounters,[]);assert.equal(row.repricedUsd,.003);assert.equal(accounting.summarizeUsage([row]).unknown,0);
 const zero=priceRow({input:0,output:0,cacheRead:0,cacheWrite:0,cost:{total:0},provider:{cachedTokens:0,cacheWriteTokens:0,raw:{inputTokens:0,outputTokens:0}}});
 assert.equal(zero.coverage,'complete');assert.equal(zero.repricedUsd,0);assert.equal(zero.estimatedUsd,0);
});
test('request-wide strict tier boundaries and 1h-write subset match installed SDK without reasoning double count',async()=>{
 const sdk=await import(pathToFileURL(join(modules,'@earendil-works/pi-ai/dist/models.js')));
 const cost={input:3,output:15,cacheRead:.3,cacheWrite:3.75,tiers:[{inputTokensAbove:2000,input:9,output:30,cacheRead:.9,cacheWrite:11.25},{inputTokensAbove:1000,input:6,output:20,cacheRead:.6,cacheWrite:7.5}]};
 for(const sum of [1000,1001,2000,2001]) for(const long of [0,250,500]) {
  const usage={input:sum-600,cacheRead:100,cacheWrite:500,cacheWrite1h:long,output:100,reasoning:99,totalTokens:sum+100,cost:{total:1}};
  const row=priceRow(usage,cost);const copy=structuredClone(usage);const expected=sdk.calculateCost({cost},copy).total;
  assert.equal(row.coverage,'complete');assert.equal(row.repricedUsd,expected);assert.deepEqual(usage.cost,{total:1});assert.equal(row.rateUnits,'USD per million tokens');
 }
 const row=priceRow({input:0,cacheRead:0,cacheWrite:500,cacheWrite1h:500,output:0,cost:{total:.003},provider:{cachedTokens:0,raw:{inputTokens:0,outputTokens:0}}});assert.equal(row.repricedUsd,.003);
});
test('ordinary terminal interaction rearms empty settled fallback; composing/foreground/queued expiry never dispatch',async()=>{
 const set=globalThis.setTimeout,clear=globalThis.clearTimeout,timers=new Map();let id=0;
 globalThis.setTimeout=(fn,ms)=>{const key=++id;timers.set(key,{fn,ms});return key};globalThis.clearTimeout=key=>timers.delete(key);
 const f=fixture();try {
  f.flags['recap-disable-focus']=true;await f.handlers.session_start({},f.ctx);
  f.ctx.input('\u001b[A');await Promise.resolve();assert.equal(timers.size,1);assert.equal([...timers.values()][0].ms,120000);
  for(const guard of ['composing','foreground','queue']) {
   f.ctx.ui.getEditorText=()=>'';f.ctx.isIdle=()=>true;f.ctx.hasPendingMessages=()=>false;
   f.ctx.input('\u001b[A');await Promise.resolve();assert.equal(timers.size,1);
   if(guard==='composing')f.ctx.ui.getEditorText=()=> 'draft';if(guard==='foreground')f.ctx.isIdle=()=>false;if(guard==='queue')f.ctx.hasPendingMessages=()=>true;
   const [key,timer]=[...timers.entries()][0];timers.delete(key);timer.fn();await Promise.resolve();assert.equal(f.calls,0);
  }
 }finally{await f.handlers.session_shutdown({},f.ctx);f.cleanup();globalThis.setTimeout=set;globalThis.clearTimeout=clear}
});
test('ordinary typing keeps a shown recap; a submitted message dismisses it and expiry never hides it',async()=>{
 const set=globalThis.setTimeout,clear=globalThis.clearTimeout,timers=new Map();let id=0;
 globalThis.setTimeout=(fn,ms)=>{const key=++id;timers.set(key,{fn,ms});return key};globalThis.clearTimeout=key=>timers.delete(key);
 const f=fixture();try {
  await f.handlers.session_start({reason:'startup'},f.ctx);
  const pending=f.commands.recap.handler('',f.ctx);await Promise.resolve();f.finish();await pending;
  const factory=f.widgets.at(-1);assert.equal(typeof factory,'function','recap is shown');
  assert.equal(timers.size,0,'a shown recap holds no timer');
  const sets=f.widgets.length;
  f.ctx.input('a');await Promise.resolve();
  assert.equal(f.widgets.at(-1),factory,'ordinary keystroke keeps the recap visible');
  assert.equal(f.widgets.length,sets,'keystroke neither hides nor reshows');
  assert.equal(timers.size,1,'interaction still rearms the idle fallback');
  assert.equal([...timers.values()][0].ms,120000,'rearm is delayed, not immediate');
  f.ctx.input('bc');await Promise.resolve();
  assert.equal(f.widgets.at(-1),factory,'continued typing keeps the recap visible');
  const [key,timer]=[...timers.entries()][0];timers.delete(key);timer.fn();await Promise.resolve();await Promise.resolve();
  assert.equal(f.calls,1,'unchanged transcript is not regenerated at expiry');
  assert.equal(f.widgets.at(-1),factory,'expiry neither hides nor reshows the visible recap');
  await f.handlers.input({},f.ctx);await Promise.resolve();
  assert.equal(f.widgets.at(-1),undefined,'a submitted message dismisses the recap');
 }finally{await f.handlers.session_shutdown({},f.ctx);f.cleanup();globalThis.setTimeout=set;globalThis.clearTimeout=clear}
});
test('nested public blocking prompts invalidate timer and in-flight widget; only final end rearms',async()=>{
 const f=fixture();try {
  await f.handlers.session_start({},f.ctx);const pending=f.commands.recap.handler('',f.ctx);await Promise.resolve();
  await f.handlers.ui_prompt_start({kind:'select'},f.ctx);await f.handlers.ui_prompt_start({kind:'editor'},f.ctx);
  f.finish();await pending;assert(!f.widgets.some(v=>typeof v==='function'));assert.equal(accounting.readUsage(join(f.dir,'session.jsonl'))[1].outcome,'cancelled');
  await f.handlers.ui_prompt_end({kind:'editor'},f.ctx);f.entries[1].message.content[0].text+=' changed';await f.commands.recap.handler('',f.ctx);assert.equal(f.calls,1);
  await f.handlers.ui_prompt_end({kind:'select'},f.ctx);const next=f.commands.recap.handler('',f.ctx);await Promise.resolve();assert.equal(f.calls,2);f.finish();await next;
 }finally{await f.handlers.session_shutdown({},f.ctx);f.cleanup()}
});
test('branch/session destination relocation retains paid receipt only in captured original file',async()=>{
 const f=fixture();try {
  await f.handlers.session_start({},f.ctx);const pending=f.commands.recap.handler('',f.ctx);await Promise.resolve();
  f.ctx.sessionManager.getSessionFile=()=>join(f.dir,'different.jsonl');f.ctx.sessionManager.getSessionId=()=> 'different';
  await f.handlers.session_tree({},f.ctx);f.finish();await pending;
  const rows=accounting.readUsage(join(f.dir,'session.jsonl'));assert.equal(rows[1].sessionId,'offline');assert.equal(rows[1].outcome,'cancelled');assert.equal(rows[1].usage.input,1000);
  assert.deepEqual(accounting.readUsage(join(f.dir,'different.jsonl')),[]);assert(!f.widgets.some(v=>typeof v==='function'));
 }finally{await f.handlers.session_shutdown({},f.ctx);f.cleanup()}
});
test('inode replacement cannot settle original attempt into replacement receipt',()=>{
 const f=fixture();try {
  const file=join(f.dir,'session.jsonl');const receipt=accounting.beginUsage(file,'s',f.ctx.model,'hash');
  renameSync(receipt.path,join(f.dir,'original-receipt'));writeFileSync(receipt.path,'{}\n',{mode:0o600});
  assert.throws(()=>receipt.settle(priceRow(f.response.usage)));assert.equal(readFileSync(receipt.path,'utf8'),'{}\n');
  const rows=readFileSync(join(f.dir,'original-receipt'),'utf8').trim().split('\n').map(JSON.parse);assert.equal(rows.length,1);assert.equal(rows[0].phase,'started');assert.equal(statSync(receipt.path).mode&0o777,0o600);
 }finally{f.cleanup()}
});
test('cost command explicitly counts partially priced attempts and separates partial contributions',async()=>{
 const f=fixture();try {
  f.response.usage={input:1000,output:0,cacheRead:0,cacheWrite:0,cost:{total:.003},provider:{raw:{inputTokens:1000}}};
  const pending=f.commands.recap.handler('',f.ctx);await Promise.resolve();f.finish();await pending;
  await f.commands.recap.handler('cost',f.ctx);
  const note=f.notices.at(-1);assert(note.includes('1 incomplete/unknown usage (1 partial)'));assert(note.includes('1 incomplete/unknown pricing'));assert(note.includes('Partial known-counter contributions USD 0.00300000'));assert(note.includes('NOT full price'));
 }finally{await f.handlers.session_shutdown({},f.ctx);f.cleanup()}
});
test('optional breakdowns remain recorded without making priced coverage known; mirror zeros are not provider proof',()=>{
 const row=priceRow({input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:10,reasoning:2,cost:{total:0}});
 assert.equal(row.coverage,'unknown');assert.equal(row.usage.totalTokens,10);assert.equal(row.usage.reasoning,2);assert.equal(row.repricedUsd,null);
 const mirror=priceRow({input:1000,output:0,cacheRead:0,cacheWrite:0,cost:{total:.003},provider:{source:'mirror',cachedTokens:0,cacheWriteTokens:0}});
 assert.equal(mirror.coverage,'partial');assert.deepEqual(mirror.unknownCounters,['output','cacheRead','cacheWrite']);
});
test('public prompt nesting suspends armed timers and rearms only after final end, never after shutdown',async()=>{
 const set=globalThis.setTimeout,clear=globalThis.clearTimeout,timers=new Map();let id=0;
 globalThis.setTimeout=(fn,ms)=>{const key=++id;timers.set(key,{fn,ms});return key};globalThis.clearTimeout=key=>timers.delete(key);
 const f=fixture();try {
  await f.handlers.session_start({},f.ctx);assert.equal(timers.size,1);
  await f.handlers.ui_prompt_start({},f.ctx);assert.equal(timers.size,0);await f.handlers.ui_prompt_start({},f.ctx);
  f.ctx.input('x');await Promise.resolve();assert.equal(timers.size,0);
  await f.handlers.ui_prompt_end({},f.ctx);assert.equal(timers.size,0);await f.handlers.ui_prompt_end({},f.ctx);assert.equal(timers.size,1);
  await f.handlers.session_shutdown({},f.ctx);await f.handlers.ui_prompt_end({},f.ctx);assert.equal(timers.size,0);
 }finally{await f.handlers.session_shutdown({},f.ctx);f.cleanup();globalThis.setTimeout=set;globalThis.clearTimeout=clear}
});

test('partial usage missing cacheWrite is valid when cacheWrite1h is 0, focus parser preserves trailing sequences, detach guards TTY writes, and /recap cost handles --no-session',async()=>{
 const cost={input:3,output:15,cacheRead:.3,cacheWrite:3.75};
 const row=priceRow({input:1000,output:100,cost:{total:.01}},cost);
 assert.equal(row.coverage,'partial');
 assert.ok(typeof row.knownContributionUsd==='number' && row.knownContributionUsd>0,'partial usage without cacheWrite still prices known counters when cacheWrite1h is 0');

 const origWrite=process.stdout.write;
 const origIsTTY=process.stdout.isTTY;
 const writes=[];
 process.stdout.write=(chunk)=>{writes.push(String(chunk));return true};
 Object.defineProperty(process.stdout,'isTTY',{value:true,configurable:true});
 const f=fixture();
 try {
  f.flags['recap-disable-focus']=true;
  await f.handlers.session_start({},f.ctx);
  await f.handlers.session_shutdown({},f.ctx);
  assert.equal(writes.includes('\x1b[?1004l'),false,'detachFocusReporting must not write disable sequence when focus reporting was never enabled');

  f.flags['recap-disable-focus']=false;
  await f.handlers.session_start({},f.ctx);
  assert.equal(writes.includes('\x1b[?1004h'),true);
  f.ctx.input('a\x1b[O');
  await Promise.resolve();
  assert.equal(f.calls,0);
  // Focus-out was parsed despite leading 'a'; verify /recap cost in --no-session mode
  f.ctx.sessionManager.getSessionFile=()=>undefined;
  await f.commands.recap.handler('cost',f.ctx);
  const note=f.notices.at(-1);
  assert.equal(note.includes('undefined.recap-usage.jsonl'),false,'/recap cost must not print undefined.recap-usage.jsonl');
  assert.match(note,/--no-session/);
 } finally {
  await f.handlers.session_shutdown({},f.ctx);
  f.cleanup();
  process.stdout.write=origWrite;
  Object.defineProperty(process.stdout,'isTTY',{value:origIsTTY,configurable:true});
 }
});
