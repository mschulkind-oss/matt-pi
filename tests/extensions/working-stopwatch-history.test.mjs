import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
const js=stripTypeScriptTypes(readFileSync(new URL('../../extensions/working-stopwatch.ts',import.meta.url),'utf8'),{mode:'strip'});
const mod=await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
test('public SDK raw-entry persistence reopens captured run facts without model-context injection',{skip:!process.env.PI_SUBAGENTS_ACTIVITY_SDK},async()=>{
 const {SessionManager}=await import(pathToFileURL(join(process.env.PI_SUBAGENTS_ACTIVITY_SDK,'dist/index.js')).href);
 const dir=mkdtempSync(join(tmpdir(),'foreground-run-sdk-'));
 try{
 const manager=SessionManager.create('/tmp',dir);manager.appendMessage({role:'assistant',content:[{type:'text',text:'actual fixture'}],api:'faux',provider:'faux',model:'faux',usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:Date.now()});
 const handlers=new Map();let time=0,renderer;const ui={setStatus(){},setWidget(){}};
 mod.registerWorkingStopwatch({on:(name,fn)=>handlers.set(name,fn),registerEntryRenderer:(name,fn)=>renderer=fn,appendEntry:(type,data)=>manager.appendCustomEntry(type,data)},{now:()=>time,epochNow:()=>1e12+time,setInterval:()=>1,clearInterval(){}});
 const ctx={mode:'tui',ui};handlers.get('agent_start')({},ctx);time=12345;handlers.get('agent_settled')({},ctx);
 const reopened=SessionManager.open(manager.getSessionFile());const entry=reopened.getBranch().at(-1);
 assert.equal(entry.customType,mod.RUN_ENTRY_TYPE);assert.equal(entry.data.durationMs,12345);assert.equal(entry.data.outcome,'finished');assert.equal(renderer(entry,{}, {fg:(_tone,text)=>text}),undefined);
 assert.doesNotMatch(JSON.stringify(reopened.buildSessionContext().messages),/foreground-run-v1|monotonic-foreground-settlement|durationMs/);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
function harness(){let time=0;const handlers=new Map(),timers=new Map(),entries=[],widgets=[],statuses=[];let renderer,hints;
 const pi={on:(event,fn)=>handlers.set(event,fn),registerEntryRenderer:(name,fn)=>{renderer=fn;},registerEntryHints:(name,fn)=>{hints=fn;},appendEntry:(name,data)=>entries.push({type:'custom',customType:name,data}),sendMessage(){throw Error('context injection');}};
 const ctx={mode:'tui',hasUI:true,ui:{setSemanticSurface:(key,slot,node,options)=>widgets.push({key,rows:node===undefined?undefined:[node.items.map(item=>item.value).join('  ')],options:{placement:slot,...options}}),setStatus:(...args)=>statuses.push(args)}};
 mod.registerWorkingStopwatch(pi,{now:()=>time,epochNow:()=>1e12+time,setInterval:fn=>{timers.set(1,fn);return 1;},clearInterval:id=>timers.delete(id)});
 return {entries,widgets,statuses,timers,at:n=>time=n,emit:(name,event={})=>handlers.get(name)?.(event,ctx),ctx,render:entry=>renderer(entry,{}, {fg:(_tone,text)=>text})?.render(120),hints:entry=>hints?.(entry),tick:()=>timers.get(1)?.()};}
test('live foreground near editor spans retries/compaction; only genuine settlement freezes metadata',()=>{const h=harness();h.emit('agent_start');h.at(8000);h.emit('before_provider_request');h.tick();assert.match(h.widgets.at(-1).rows[0],/Working\s+·\s+8s/);assert.equal(h.widgets.at(-1).options.placement,'aboveEditor');assert.ok(h.statuses.every(([,value])=>value===undefined));
 h.emit('agent_end');h.emit('session_compact');h.at(12000);h.emit('agent_start');h.tick();assert.match(h.widgets.at(-1).rows[0],/Working\s+·\s+12s/);assert.equal(h.entries.length,0);
 h.emit('agent_settled');assert.equal(h.entries.length,1);assert.equal(h.entries[0].data.durationMs,12000);assert.equal(h.entries[0].data.outcome,'finished');assert.equal(h.timers.size,0);assert.equal(h.widgets.at(-1).rows.length,1);assert.equal(h.render(h.entries[0]),undefined);h.emit('agent_settled');assert.equal(h.entries.length,1);
 assert.equal(h.render({...h.entries[0],data:{durationMs:12000}}),undefined);
});
for(const aborted of [true,false])test(`compaction ${aborted?'cancellation':'failure'} inside foreground run is captured, not prematurely frozen`,()=>{
 const h=harness();h.emit('agent_start');h.emit('agent_end');h.at(5000);h.emit('session_compact_failed',{aborted});assert.equal(h.entries.length,0);h.at(8000);h.emit('agent_settled');assert.equal(h.entries[0].data.outcome,aborted?'interrupted':'failed');assert.equal(h.entries[0].data.durationMs,8000);
});
for(const outcome of ['interrupted','failed'])test(`truthful ${outcome} freezes only at settled, replays captured duration`,()=>{const h=harness();const controller=new AbortController();h.ctx.signal=controller.signal;h.emit('agent_start');h.at(5000);if(outcome==='interrupted')controller.abort();else h.emit('message_end',{message:{role:'assistant',stopReason:'error'}});
 assert.equal(h.entries.length,0);h.at(8000);h.tick();h.emit('agent_settled');assert.equal(h.entries[0].data.outcome,outcome);assert.equal(h.entries[0].data.durationMs,8000);assert.match(h.render(h.entries[0])[0],new RegExp(outcome));assert.equal(h.entries[0].type,'custom');assert.equal(h.hints(h.entries[0]).status,outcome==='failed'?'error':'warning');
});

test('finished runs remain recorded without compact transcript clutter',()=>{const h=harness();h.emit('agent_start');h.at(2000);h.emit('agent_settled');
 assert.equal(h.entries.length,1);assert.equal(h.entries[0].data.outcome,'finished');
 assert.equal(h.hints(h.entries[0]),undefined);assert.equal(h.render(h.entries[0]),undefined);
 assert.equal(h.hints({...h.entries[0],data:{durationMs:2000}}),undefined);
});
