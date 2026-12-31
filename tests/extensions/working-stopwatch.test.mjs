import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
await import('../helpers/pi-sdk-resolver.mjs');
const { renderSemanticNode } = await import('../../forks/pi/packages/coding-agent/src/modes/interactive/components/semantic-surface.ts');
const { visibleWidth } = await import('@earendil-works/pi-tui');
const stripAnsi = text => text.replace(/\x1b\[[0-9;]*m/g, '');
const source=readFileSync(new URL('../../extensions/working-stopwatch.ts',import.meta.url),'utf8');
const mod=await import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(source,{mode:'strip'})).toString('base64')}`);
const plainTheme={fg:(_tone,text)=>text,bold:text=>text};
 function harness(mode='tui'){
 let time=0,next=0;const handlers=new Map(),eventListeners=new Map(),timers=new Map(),callbacks=[],records=[],widgets=[];const controller=new AbortController();
 const surfaces=[];const ctx={mode,hasUI:mode==='tui',signal:controller.signal,ui:{setStatus:()=>{},setSemanticSurface:(key,slot,node,options)=>{surfaces.push({key,slot,node,options});widgets.push(node===undefined?undefined:(_t,theme)=>({render:width=>renderSemanticNode(node,width,{fg:theme.fg,bold:theme.bold??(text=>text)}).lines}));}}};
 const events={on:(ch,fn)=>{if(!eventListeners.has(ch))eventListeners.set(ch,new Set());eventListeners.get(ch).add(fn);return()=>eventListeners.get(ch)?.delete(fn);},emit:(ch,payload)=>{for(const fn of eventListeners.get(ch)??[])fn(payload);}};
 const pi={on:(name,fn)=>handlers.set(name,fn),events,registerEntryRenderer(){},appendEntry:(type,data)=>records.push({type,data})};
 mod.registerWorkingStopwatch(pi,{now:()=>time,epochNow:()=>1e12+time,setInterval:fn=>{callbacks.push(fn);timers.set(++next,fn);return next;},clearInterval:id=>timers.delete(id)});
 return {handlers,events,timers,callbacks,records,widgets,surfaces,controller,ctx,at:n=>time=n,emit:(name,event={})=>handlers.get(name)?.(event,ctx),tick:()=>{for(const fn of timers.values())fn();}};
}
test('elapsed floors seconds with human minute/second units and never wraps days',()=>{for(const [ms,text] of [[0,'0s'],[999,'0s'],[59000,'59s'],[60000,'1m0s'],[3599999,'59m59s'],[3600000,'60m0s'],[90061000,'1501m1s']])assert.equal(mod.formatElapsed(ms),text);});
test('reserved strip is quiet when idle and has plain run state and duration while active',()=>{
 const h=harness();h.emit('session_start');
 const row=()=>h.widgets.at(-1)({}, {fg:(_tone,text)=>text}).render(120)[0];
 assert.equal(row().trim(),'');h.emit('agent_start');h.at(100000);h.tick();
 assert.match(row(),/Working\s+·\s+1m40s/);assert.doesNotMatch(row(),/\?|tok\/s|[◷↦≈∑↓]/);
 h.emit('agent_settled');assert.match(row(),/Finished\s+·\s+1m40s/);
 assert.ok(row().length<=120);assert.equal(typeof h.widgets.at(-1),'function');
});
test('one labeled generation rate appears only with known live measurements',()=>{
 const facts={startedAt:1e12,elapsedMs:100000,generationMs:98000,outputTokens:490,basis:'sdk-estimate',phase:'streaming'};
 const measured=mod.formatRequestStatus(100000,facts,120);
 assert.match(measured,/Output\s+~5\.0 tok\/s/);assert.equal((measured.match(/tok\/s/g)||[]).length,1);
 assert.doesNotMatch(measured,/4\.9|\?|[◷↦≈∑↓]/);
 for(const partial of [{...facts,basis:'unknown'},{...facts,outputTokens:undefined},{...facts,generationMs:undefined},{...facts,phase:'waiting'},{...facts,phase:'finished'}]){
  const row=mod.formatRequestStatus(100000,partial,120);assert.doesNotMatch(row,/Output|tok\/s|\?/);
 }
 const reported=mod.formatRequestStatus(100000,{...facts,basis:'sdk-reported',outputTokens:0},120);
 assert.match(reported,/Output\s+0\.0 tok\/s/);assert.doesNotMatch(reported,/~0/);
 const h=harness();h.emit('session_start');h.emit('agent_start');h.events.emit('response_metrics:update',{facts});h.at(100000);h.tick();
 const wideRow=h.widgets.at(-1)({}, plainTheme).render(120)[0];
 assert.match(wideRow,/^Working     ·      1m40s\s+· Output ~5\.0 tok\/s$/);
 h.emit('agent_settled');
 const settledRow=h.widgets.at(-1)({}, plainTheme).render(120)[0];
 assert.equal(settledRow,'Finished    ·      1m40s');
 assert.doesNotMatch(settledRow,/Output|tok\/s/);
});
test('restored or prior request facts cannot supply a new run rate',()=>{
 const h=harness();h.events.emit('response_metrics:update',{facts:{startedAt:1000,elapsedMs:100000,generationMs:98000,outputTokens:490,basis:'sdk-reported',phase:'streaming'}});
 const row=()=>h.widgets.at(-1)({}, {fg:(_tone,text)=>text}).render(120)[0];
 h.emit('session_start');assert.equal(row().trim(),'');h.emit('agent_start');h.at(100000);h.tick();assert.doesNotMatch(row(),/Output|tok\/s/);
});
test('responsive strip omits complete fields and never displays unknown placeholders or clipped units',()=>{
 const facts={startedAt:1000,elapsedMs:100000,generationMs:98000,outputTokens:490,basis:'sdk-reported',phase:'streaming'};
 for(const width of Array.from({length:161},(_,i)=>i)){
  const known=mod.formatRequestStatus(100000,facts,width),unknown=mod.formatRequestStatus(undefined,undefined,width);
  assert.equal(known.length,width);assert.equal(unknown.length,width);assert.equal(unknown.trim(),'');
  assert.doesNotMatch(known,/\?|[◷↦≈∑↓]|tok\/$| tok$|(?:^|\s)[\d.]+\/s/);
  if(known.includes('tok/s'))assert.match(known,/Output\s+5\.0 tok\/s/);
 }
 for(const width of [80,96,120]){
  const small=mod.formatRequestStatus(999,facts,width),large=mod.formatRequestStatus(100000,facts,width);
  assert.equal(small.indexOf('·'),large.indexOf('·'));assert.equal(small.indexOf('Output'),large.indexOf('Output'));
  const overflow=mod.formatRequestStatus(Number.MAX_SAFE_INTEGER,{...facts,outputTokens:Number.MAX_SAFE_INTEGER,generationMs:Number.MIN_VALUE},width);
  assert.doesNotMatch(overflow,/Infinity|NaN|\?/);assert.match(overflow,/≥\d+m/);assert.match(overflow,/≥1e308 tok\/s/);
 }
});
test('discovery, idle and non-TUI events allocate no timers or records',()=>{for(const mode of ['rpc','print']){const h=harness(mode);h.emit('agent_start');h.emit('agent_end');h.emit('agent_settled');assert.equal(h.timers.size,0);assert.equal(h.records.length,0);}const h=harness();h.emit('agent_end');h.emit('agent_settled');assert.equal(h.timers.size,0);});
test('queued starts reuse one monotonic foreground clock; agent_end does not settle',()=>{const h=harness();h.emit('agent_start');h.at(5000);h.emit('agent_end');h.emit('agent_start');assert.equal(h.timers.size,1);assert.equal(h.records.length,0);h.at(12345);h.emit('agent_settled');assert.equal(h.records[0].data.durationMs,12345);assert.equal(h.timers.size,0);});
test('abort is observed but does not freeze before genuine foreground settlement',()=>{const h=harness();h.emit('agent_start');h.at(2000);h.controller.abort();assert.equal(h.timers.size,1);assert.equal(h.records.length,0);h.at(4000);h.emit('agent_settled');assert.equal(h.records[0].data.durationMs,4000);assert.equal(h.records[0].data.outcome,'interrupted');});
test('stale callbacks, replacement, shutdown and repeated settlement cannot republish or duplicate records',()=>{const h=harness();h.emit('agent_start');const stale=h.callbacks[0];h.emit('session_start');const before=h.widgets.length;stale();assert.equal(h.widgets.length,before);h.emit('agent_start');h.at(1000);h.emit('agent_settled');h.emit('agent_settled');assert.equal(h.records.length,1);h.emit('session_shutdown');h.emit('agent_start');assert.equal(h.timers.size,0);});
test('a length stop with no text and no tool call settles failed, not finished',()=>{
 for(const content of [[],[{type:'thinking',thinking:'x'.repeat(108422)}],[{type:'thinking',thinking:'loop'},{type:'text',text:'   \n\t '}],[{type:'text',text:''}]]){
  const h=harness();h.emit('agent_start');h.at(70760);
  h.emit('message_end',{message:{role:'assistant',stopReason:'length',content}});
  h.emit('agent_settled');
  assert.equal(h.records.length,1);assert.notEqual(h.records[0].data.outcome,'finished');assert.equal(h.records[0].data.outcome,'failed');
 }
});
test('negative control: a length stop carrying one text block still settles finished',()=>{
 const h=harness();h.emit('agent_start');h.at(70760);
 h.emit('message_end',{message:{role:'assistant',stopReason:'length',content:[{type:'thinking',thinking:'loop'},{type:'text',text:'the answer'}]}});
 h.emit('agent_settled');
 assert.equal(h.records[0].data.outcome,'finished');
});
test('a length stop whose only output is a tool call is not a failed run',()=>{
 const h=harness();h.emit('agent_start');h.at(5000);
 h.emit('message_end',{message:{role:'assistant',stopReason:'length',content:[{type:'toolCall',id:'t1',name:'read',arguments:{}}]}});
 h.emit('agent_settled');
 assert.equal(h.records[0].data.outcome,'finished');
});
test('a later stop after a length stop with nothing usable still settles finished',()=>{
 const h=harness();h.emit('agent_start');h.at(5000);
 h.emit('message_end',{message:{role:'assistant',stopReason:'length',content:[{type:'thinking',thinking:'loop'}]}});
 h.at(6000);h.emit('message_end',{message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'recovered'}]}});
 h.emit('agent_settled');
 assert.equal(h.records[0].data.outcome,'finished');
});
test('duration remains monotonic even when epoch time moves backward',()=>{const h=harness();h.emit('agent_start');const old=Date.now;Date.now=()=>-1;try{h.at(60000);h.emit('agent_settled');assert.equal(h.records[0].data.durationMs,60000);}finally{Date.now=old;}});
test('source uses public raw-entry API, never model-visible message injection or phase footer strings',()=>{assert.match(source,/pi\.appendEntry\(RUN_ENTRY_TYPE/);assert.doesNotMatch(source,/sendMessage|sendUserMessage|Waiting |Streaming /);assert.match(source,/agent_settled/);});
test('publishes a single dim metricsBar on the aboveEditor slot at the stopwatch priority, and clears it',()=>{
 const h=harness();h.emit('session_start');h.emit('agent_start');h.at(1000);h.tick();
 const last=h.surfaces.at(-1);
 assert.equal(last.key,'working-stopwatch');assert.equal(last.slot,'aboveEditor');assert.equal(last.options.priority,mod.WORKING_STOPWATCH_WIDGET_PRIORITY);
 assert.equal(last.node.kind,'metricsBar');
 for(const item of last.node.items){assert.equal(item.label,'');assert.deepEqual(item.spans,[{text:item.value,tone:'dim'}]);}
 h.emit('session_shutdown');assert.equal(h.surfaces.at(-1).node,undefined);
});
test('semantic metricsBar degrades cleanly across narrow (36-44 cols), ultra-narrow (<24 cols), and wide (120 cols) without mid-number truncation',()=>{
 assert.doesNotMatch(source,/STOPWATCH_WIDTH\s*=\s*120/);
 const facts={startedAt:1e12,elapsedMs:100000,generationMs:98000,outputTokens:490,basis:'sdk-estimate',phase:'streaming'};
 const h=harness();h.emit('session_start');h.emit('agent_start');h.events.emit('response_metrics:update',{facts});h.at(100000);h.tick();
 const node=h.surfaces.at(-1).node;
 assert.equal(node.kind,'metricsBar');
 assert.equal(node.items.length,3);
 assert.deepEqual(node.items.map(item=>item.priority),[1,2,3]);

 // Wide (120 cols): preserves fixed-column primary alignment + full streaming rate
 const wide=renderSemanticNode(node,120,plainTheme).lines[0];
 assert.equal(wide,'Working     ·      1m40s  · Output ~5.0 tok/s');

 // Narrow panes (36-44 cols): drops `· Output ~5.0 tok/s` cleanly instead of slicing `tok/s` mid-number
 for(let width=36;width<=44;width++){
  const row=renderSemanticNode(node,width,plainTheme).lines[0];
  assert.ok(row.length<=width,`width ${width}: "${row}"`);
  assert.equal(row,'Working     ·      1m40s',`width ${width} should drop rate cleanly`);
  assert.doesNotMatch(row,/Output|tok\/|tok$|~5/);
 }

 // Ultra-narrow panes (11-23 cols): drops duration cleanly to state instead of slicing `1m40s`
 for(let width=11;width<=23;width++){
  const row=renderSemanticNode(node,width,plainTheme).lines[0];
  assert.ok(row.length<=width,`width ${width}: "${row}"`);
  assert.equal(row.trim(),'Working',`width ${width} should degrade cleanly to state`);
  assert.doesNotMatch(row,/·|1m40s|1m/);
 }

 // Full sweep (1-160 cols): never clips units or slices a number mid-token
 for(let width=1;width<=160;width++){
  const raw=renderSemanticNode(node,width,plainTheme).lines[0];
  assert.ok(visibleWidth(raw)<=width,`width ${width}: vis=${visibleWidth(raw)}`);
  const row=stripAnsi(raw);
  assert.doesNotMatch(row,/tok\/$| tok$|Output\s+~?[\d.]*$|·\s+\d+m?\d*$/);
  if(row.includes('Output'))assert.match(row,/· Output ~5\.0 tok\/s$/);
  if(row.includes('·'))assert.match(row,/·\s+1m40s/);
 }

 // Wide without streaming facts matches exact lockstep fixed-column output
 const idleFactsNode=mod.buildStopwatchNode(100000,undefined,'working');
 assert.equal(renderSemanticNode(idleFactsNode,120,plainTheme).lines[0],'Working     ·      1m40s');
 const finishedNode=mod.buildStopwatchNode(100000,undefined,'finished');
 assert.equal(renderSemanticNode(finishedNode,120,plainTheme).lines[0],'Finished    ·      1m40s');
});

test('session_start clears aboveEditor surface before dropping ui, renderer returns [] at width<=0, and appendEntry throw still publishes settled state',()=>{
 const h=harness();
 h.emit('session_start');
 h.emit('agent_start');
 h.at(1000);
 h.tick();
 assert.ok(h.surfaces.at(-1).node);
 // Switching to headless session_start clears the previous aboveEditor surface.
 const headlessCtx={mode:'print',hasUI:false,ui:h.ctx.ui};
 h.handlers.get('session_start')({},headlessCtx);
 assert.equal(h.surfaces.at(-1).node,undefined);

 // Entry renderer returns [] at width <= 0 and appendEntry failure still updates widget from Working to Finished.
 let rendererFn;
 const surfaces2=[];
 const pi2={
  on:(name,fn)=>h.handlers.set(`p2:${name}`,fn),
  events:h.events,
  registerEntryRenderer:(_name,fn)=>{rendererFn=fn;},
  appendEntry:()=>{throw new Error('disk full');},
 };
 mod.registerWorkingStopwatch(pi2,{now:()=>1000,epochNow:()=>2000,setInterval:()=>1,clearInterval:()=>{}});
 const comp=rendererFn({data:{version:1,startedAt:1000,endedAt:2000,durationMs:1000,outcome:'failed',basis:'monotonic-foreground-settlement'}},{expanded:false},plainTheme);
 assert.deepEqual(comp.render(0),[]);
 assert.deepEqual(comp.render(-5),[]);

 const ctx2={mode:'tui',hasUI:true,ui:{setStatus:()=>{},setSemanticSurface:(_k,_s,node)=>surfaces2.push(node)}};
 h.handlers.get('p2:session_start')({},ctx2);
 h.handlers.get('p2:agent_start')({},ctx2);
 assert.throws(()=>h.handlers.get('p2:agent_settled')({},ctx2),/disk full/);
 assert.match(surfaces2.at(-1).items[0].value,/Finished/);
});
