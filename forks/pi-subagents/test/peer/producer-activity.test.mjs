import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdirSync,readFileSync,writeFileSync,existsSync,mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
const sdkRoot=process.env.PI_SUBAGENTS_ACTIVITY_SDK;
assert.ok(sdkRoot,'PI_SUBAGENTS_ACTIVITY_SDK must name the accepted SDK49 coding-agent package');
const U=await import(pathToFileURL(join(sdkRoot,'dist/index.js')));
const B=await import(pathToFileURL(join(sdkRoot,'dist/bundle/index.js')));
const {RoutineToolTranscriptContainer}=await import(pathToFileURL(join(sdkRoot,'dist/modes/interactive/components/routine-tool-transcript.js')));
const {stripTerminalSequences}=await import(pathToFileURL(join(sdkRoot,'../tui/dist/index.js')));
const plain=lines=>lines.map(stripTerminalSequences).join('\n');
const fixture=fileURLToPath(new URL('./fixtures/producer-activity.ts',import.meta.url));
async function load(sdk=U, entry=fixture, startup=false) {
 sdk.initTheme('dark');const dir=mkdtempSync(join(tmpdir(),'producer-activity-'));const bus=sdk.createEventBus();let control;
 bus.on('producer-ready',value=>{control=value;});
 const loaded=await sdk.discoverAndLoadExtensions([entry],dir,join(dir,'empty-agent'),bus);assert.deepEqual(loaded.errors,[]);
 const manager=sdk.SessionManager.create(dir,join(dir,'sessions'));
 // A real file-backed session must have an assistant entry before custom records flush.
 manager.appendMessage({role:'user',content:[{type:'text',text:'ORIGINAL HUMAN'}, {type:'image',data:'OPAQUE IMAGE',mimeType:'image/png'}],timestamp:0});
 manager.appendMessage({role:'assistant',content:[{type:'text',text:'CANONICAL NARRATION',textSignature:'sig'}],api:'openai-responses',provider:'openai',model:'offline',stopReason:'stop',timestamp:1,usage:{input:0,output:0,totalTokens:0,cacheRead:0,cacheWrite:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}});
 const runner=new sdk.ExtensionRunner(loaded.extensions,loaded.runtime,dir,manager,{});const sent=[],wakes=[];
 runner.bindCore({sendUserMessage(content,options){wakes.push({content,options});manager.appendMessage({role:'user',content,timestamp:Date.now(),display:options.display});},sendMessage(message,options){sent.push({message,options});manager.appendCustomMessageEntry(message.customType,message.content,message.display,message.details);},appendEntry(type,data){manager.appendCustomEntry(type,data);},getAllTools:()=>runner.getAllRegisteredTools().map(x=>x.definition),getThinkingLevel:()=> 'high'},{isIdle:()=>true});
 bus.emit('producer-get');assert.ok(control);control.state.supervisorOwnerSessionId=manager.getSessionId();if(startup)await runner.emit({type:'session_start',reason:'switch'});
 const dispose=control.dispose;control.dispose=async()=>{dispose();await runner.emit({type:'session_shutdown',reason:'exit'});};
 return {...loaded,runner,manager,bus,control,sent,wakes,dir,sdk};
}
function event(overrides={}) {return {type:'needs_attention',to:'needs_attention',ts:62000,runId:'scout-run',agent:'scout',index:0,message:'scout needs attention (no observed activity for 60s)',reason:'idle',elapsedMs:60000,...overrides};}
function row(h,message){return new h.sdk.CustomMessageComponent({...message,role:'custom',timestamp:62000},h.runner.getMessageRenderer(message.customType),undefined,0,{},h.runner.getMessageHints(message.customType),h.runner.getMessageActivity(message.customType));}
function receipt(h,args,result,id='reply-call'){const component=new h.sdk.ToolExecutionComponent('subagent_supervisor',id,args,{showImages:false,activityProvider:h.runner.getToolActivity('subagent_supervisor')},h.runner.getToolDefinition('subagent_supervisor'),{requestRender(){}},h.dir);component.updateArgs(args);component.setArgsComplete();component.updateResult(result);return component;}
async function reply(h,journal='recorded'){
 const channelDir=join(h.dir,'channel-'+journal);mkdirSync(join(channelDir,'requests'),{recursive:true});mkdirSync(join(channelDir,'replies'),{recursive:true});h.control.dirs.push(channelDir);
 const id='ask-'+journal;writeFileSync(join(channelDir,'requests',id+'.json'),JSON.stringify({type:'subagent.supervisor.request',id,createdAt:Date.now(),reason:'need_decision',message:'REAL QUESTION',expectsReply:true,orchestratorSessionId:h.manager.getSessionId(),runId:'child-run',agent:'worker',childIndex:0}));
 h.control.channel.start();assert.ok(h.control.channel.pending.has(id));
 const originalAppend=h.runtime.appendEntry;
 if(journal==='failed') h.runtime.appendEntry=()=>{throw new Error('REAL JOURNAL FAILURE');};
 // Actual unavailable capability is tested with an own property of the loaded API, not an invented journal.
 if(journal==='unavailable') h.control.pi.appendEntry=undefined;
 const args={action:'reply',replyTo:id,message:'ACTUAL DELIVERED ANSWER'};h.manager.appendMessage({role:'assistant',content:[{type:'toolCall',id:'reply-call',name:'subagent_supervisor',arguments:args,thoughtSignature:'THOUGHT SIGNATURE'}],api:'openai-responses',provider:'openai',model:'offline',stopReason:'toolUse',timestamp:2,usage:{input:0,output:0,totalTokens:0,cacheRead:0,cacheWrite:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}});let result;
 try{result=await h.runner.getToolDefinition('subagent_supervisor').execute('reply-call',args);}finally{h.runtime.appendEntry=originalAppend;delete h.control.pi.appendEntry;}
 assert.equal(h.control.channel.pending.size,0);assert.equal(existsSync(join(channelDir,'requests',id+'.json')),false);
 assert.equal(JSON.parse(readFileSync(join(channelDir,'replies',id+'.json'))).message,args.message);
 return {args,result,id};
}
for(const [build,sdk] of [['unbundled',U],['bundled',B]]) {
 test(build+': actual producer delivery/public disk registration/optional details/fallback and held callbacks',async()=>{
  const h=await load(sdk);try {
   h.bus.emit('producer-control',{source:'async',event:event()});assert.equal(h.sent.length,1);assert.deepEqual(h.sent[0].options,{triggerTurn:true});
   const input=h.sent[0].message;const canonical=JSON.stringify(input);const provider=h.runner.getMessageActivity(input.customType);assert.ok(provider);
   assert.equal(provider({role:'custom',customType:input.customType,content:'missing',display:true,timestamp:1}),undefined);
   for(const elapsedMs of [-1,Infinity,NaN,'60000'])assert.equal(provider({...input,details:{...input.details,event:{...input.details.event,elapsedMs}}}),undefined);const unsafe=row(h,{...input,details:{...input.details,event:{...input.details.event,agent:'scout\x1b[2J'}}});assert.equal(unsafe.activityRowData().description.includes(String.fromCharCode(27)),false);

   assert.equal(provider({...input,details:undefined}),undefined);
   const component=row(h,input);assert.deepEqual(component.routineActivity(true),{kind:'observation',count:1,status:'info'});assert.equal(component.activityRowData().elapsedMs,60000);
   const calls=h.control.calls.message;for(const width of [1,2,40,80,120]) {component.render(width);component.renderActivityRow(width);component.invalidate();}component.setExpanded(true);assert.match(plain(component.render(120)),/no observed activity for 60s/);component.setExpanded(false);assert.equal(h.control.calls.message,calls);assert.equal(JSON.stringify(input),canonical);
   for(const details of [undefined,{}, {source:'async',event:event()}, {...input.details,activity:undefined},{...input.details,activity:{version:99}}, {...input.details,event:event({reason:'supervisor_request'})}, {...input.details,event:event({recentFailureSummary:'REAL FAILURE'})}]) assert.equal(row(h,{...input,details}).routineActivity(true),undefined);
   const other={path:'other-owner',resolvedPath:'other-owner',messageActivity:new Map([[input.customType,()=>({disposition:'activity',origin:'extension',reason:'event',label:'OTHER'})]]),toolActivity:new Map(),handlers:new Map(),tools:new Map()};
   h.extensions.push(other);component.updateMessage({...input,role:'custom',timestamp:1});assert.equal(component.routineActivity(true),undefined);h.extensions.pop();component.updateMessage({...input,role:'custom',timestamp:2});assert.equal(component.routineActivity(true).kind,'observation');
   h.control.registrations.get(input.customType)();h.control.pi.registerMessageActivity(input.customType,()=>({disposition:'activity',origin:'extension',reason:'event',label:'REPLACEMENT'}));component.updateMessage({...input,role:'custom',timestamp:3});assert.equal(component.routineActivity(true),undefined);
   h.runtime.invalidate();assert.equal(provider({...input,role:'custom',timestamp:4}),undefined);
  }finally{await h.control.dispose();}
 });
 test(build+': actual native pending/reply/admin journal and receipt distinctions',async()=>{
  const h=await load(sdk);try{
   const {args,result,id}=await reply(h);assert.equal(result.content[0].text,`Replied to supervisor request ${id}.`);
   const entry=h.manager.getBranch().find(e=>e.type==='custom'&&e.customType==='subagent_supervisor_reply');assert.equal(entry.data.message,args.message);
   const ask=h.sent.find(x=>x.message.customType==='subagent_supervisor_request');assert.ok(ask);assert.equal(row(h,ask.message).routineActivity(true).kind,'receipt');
   const classifyAsk=h.runner.getMessageActivity(ask.message.customType),classifyReply=h.runner.getEntryActivity(entry.customType);
   for(const field of ['requestId','runId','agent','reason','requestBody'])assert.deepEqual(classifyAsk({...ask.message,role:'custom',timestamp:1,details:{...ask.message.details,[field]:undefined}}),{disposition:'communication',origin:'supervisor',reason:'dialogue'});
   for(const data of [undefined,{}, {...entry.data,reason:'human_message'}, {...entry.data,createdAt:NaN}, {...entry.data,message:42}])assert.deepEqual(classifyReply({...entry,data}),{disposition:'communication',origin:'supervisor',reason:'dialogue'});
   const requestRow=row(h,ask.message);requestRow.setExpanded(true);assert.match(plain(requestRow.render(240)),/REAL QUESTION/);
   const renderedEntry=new h.sdk.CustomEntryComponent(entry,h.runner.getEntryRenderer(entry.customType),{},h.runner.getEntryHints(entry.customType),h.runner.getEntryActivity(entry.customType));assert.equal(renderedEntry.routineActivity(true).kind,'receipt');renderedEntry.setExpanded(true);assert.match(plain(renderedEntry.render(240)),/ACTUAL DELIVERED ANSWER/);
   assert.equal(receipt(h,args,result).routineActivity(true).kind,'receipt');assert.equal(receipt(h,args,result).activityRowData().elapsedMs,undefined);
   for(const action of ['list','pending','status']){const value=await h.runner.getToolDefinition('subagent_supervisor').execute('admin',{action});assert.equal(receipt(h,{action},value,'admin-'+action).routineActivity(true).kind,'receipt');}
   const held=h.runner.getToolActivity('subagent_supervisor');const base={args,result,toolCallId:'reply-call',cwd:h.dir,argsComplete:true,executionStarted:true,isPartial:false,isError:false};assert.equal(held({...base,argsComplete:false}),undefined);assert.equal(held({...base,isPartial:true}),undefined);assert.equal(held({...base,args:{action:'unknown'}}),undefined);assert.equal(held({...base,result:{content:[{type:'text',text:'Replied to DOES NOT PROVE ANYTHING'}],isError:true},isError:true}),undefined);
   await assert.rejects(h.runner.getToolDefinition('subagent_supervisor').execute('bad',{action:'reply',replyTo:'missing',message:'X'}),/No pending/);
   const failed={...result,details:{...result.details,activity:{...result.details.activity,outcome:'failed'}},isError:true};assert.equal(held({...base,result:failed,isError:true}).status,'error');assert.equal(held({...base,isError:true}).status,'error');assert.equal(receipt(h,args,failed).routineActivity(true).kind,'receipt');
   const other={path:'tool-owner',resolvedPath:'tool-owner',messageActivity:new Map(),toolActivity:new Map([['subagent_supervisor',()=>({disposition:'activity',origin:'extension',reason:'event',label:'OTHER'})]]),handlers:new Map(),tools:new Map()};
   h.extensions.push(other);assert.equal(held(base),undefined);h.extensions.pop();assert.equal(held(base).reason,'receipt');
   const c=receipt(h,args,result),calls=h.control.calls.tool;for(let i=0;i<5;i++){c.render(120);c.invalidate();}assert.equal(h.control.calls.tool,calls);h.control.registrations.get('subagent_supervisor')();h.control.pi.registerToolActivity('subagent_supervisor',()=>({disposition:'activity',origin:'extension',reason:'event',label:'NEW'}));assert.equal(held(base),undefined);
  }finally{await h.control.dispose();}
 });
 for(const journal of ['failed','unavailable'])test(build+': authoritative delivery survives '+journal+' journal and actual answer remains readable',async()=>{
  const h=await load(sdk);try{const {args,result}=await reply(h,journal);assert.equal(result.details.journal.status,journal);assert.match(result.content[0].text,/Replied to/);assert.match(result.content[0].text,/ACTUAL DELIVERED ANSWER/);assert.match(result.content[0].text,/journal/i);assert.equal(receipt(h,args,result).routineActivity(true),undefined);assert.equal(h.manager.getBranch().filter(e=>e.type==='custom'&&e.customType==='subagent_supervisor_reply').length,0);}finally{await h.control.dispose();}
 });
}
test('unbundled actual activity container and file-backed persistence/reopen preserve canonical records/counts/detail',async()=>{
 const h=await load();try{
  h.bus.emit('producer-control',{source:'async',event:event()});const input=h.sent[0].message;const {args,result}=await reply(h);const old={...input,content:'HISTORICAL ORIGINAL',details:{source:'async',event:event()}};h.manager.appendCustomMessageEntry(old.customType,old.content,true,old.details);
  h.manager.appendMessage({role:'toolResult',toolCallId:'reply-call',toolName:'subagent_supervisor',content:result.content,details:result.details,isError:false,timestamp:3});
  const file=h.manager.getSessionFile(),disk=readFileSync(file),branch=JSON.stringify(h.manager.getBranch()),llm=JSON.stringify(U.convertToLlm(h.manager.buildSessionContext().messages)),serialized=U.serializeConversation(U.convertToLlm(h.manager.buildSessionContext().messages));
  const group=new RoutineToolTranscriptContainer();const notice=row(h,input),tool=receipt(h,args,result);group.addChild(notice);group.addChild(tool);assert.match(plain(group.render(240)),/1\s+observation/);assert.match(plain(group.render(240)),/1\s+receipt/);assert.doesNotMatch(plain(group.render(240)),/calls?|tasks?|\d+\s*\//);
  group.setActivityPresentation('list');assert.equal(group.render(240).length,2);group.setActivityPresentation('full');assert.match(plain(group.render(240)),/no observed activity for 60s/);assert.match(plain(group.render(240)),/Replied to/);assert.equal(row(h,old).routineActivity(true),undefined);

  const mode={getAppKeyDisplay:()=> 'Ctrl+O',pendingTools:new Map(),chatContainer:group,loadedResourcesContainer:{children:[]},pendingMessagesContainer:{children:[]},sessionManager:h.manager,session:{extensionRunner:h.runner,modelRuntime:{}},settingsManager:U.SettingsManager.inMemory(),getRegisteredToolDefinition:name=>h.runner.getToolDefinition(name),getMarkdownThemeWithSettings:()=>undefined,getMarkdownTransformers:()=>[],toolOutputExpanded:false,outputPad:0,ui:{requestRender(){}},addCacheWarmingUsage(){},showWarning(){},showStatus(){}};
  for(const method of ['getUserMessageFoldOptions','renderSessionItems','addMessageToChat','addCustomEntryToChat','renderSessionEntries','rebuildChatFromMessages','getUserMessageText','toggleActivityInspection','toggleToolOutputExpansion','setToolsExpanded'])mode[method]=U.InteractiveMode.prototype[method];
  group.setActivityPresentation('summary');mode.rebuildChatFromMessages();let rendered=plain(group.render(240));assert.match(rendered,/1\s+observation/);assert.match(rendered,/3\s+receipts?/);assert.doesNotMatch(rendered,/REAL QUESTION|ACTUAL DELIVERED ANSWER/);assert.match(rendered,/HISTORICAL ORIGINAL/);assert.match(rendered,/ORIGINAL HUMAN/);assert.equal(group.children.filter(child=>child.routineActivity?.(true)?.kind==='receipt').length,3);assert.equal(group.children.filter(child=>child.routineActivity?.(true)?.kind==='observation').length,1);assert.doesNotMatch(rendered,/\d+\s+(?:calls?|task results?)/);assert.match(rendered,/3 receipts?/);

  const beforeInspection=h.control.calls.message+h.control.calls.tool;mode.toggleActivityInspection();assert.equal(group.getActivityPresentation(),'head-tail');mode.toggleToolOutputExpansion();assert.equal(group.getActivityPresentation(),'full');rendered=plain(group.render(240));assert.match(rendered,/Replied to/);assert.match(rendered,/REAL QUESTION/);assert.match(rendered,/ACTUAL DELIVERED ANSWER/);assert.match(rendered,/no observed activity for 60s/);assert.equal(h.control.calls.message+h.control.calls.tool,beforeInspection);
  group.setActivityPresentation('summary');const summary=group.render(240);const summaryIndex=summary.findIndex(line=>/observation/.test(stripTerminalSequences(line)));assert.ok(summaryIndex>=0);const local=group.handleMouse({x:1,y:summaryIndex,type:'click',button:'left',screenX:1,screenY:summaryIndex});assert.equal(local.handled,true);assert.match(plain(group.render(240)),/no observed activity/);
  assert.equal(U.AgentSession.prototype.getLastAssistantText.call({messages:h.manager.getBranch().filter(entry=>entry.type==='message'&&entry.message.role==='assistant').map(entry=>entry.message).slice(0,1)}),'CANONICAL NARRATION');const copy=U.AgentSession.prototype.getLastAssistantText.call({messages:U.convertToLlm(h.manager.buildSessionContext().messages)});assert.equal(copy,undefined);
  mode.setToolsExpanded(false,'summary');mode.rebuildChatFromMessages();assert.match(plain(group.render(240)),/3\s+receipts?/);
  assert.equal(JSON.stringify(h.manager.getBranch()),branch);assert.equal(JSON.stringify(U.convertToLlm(h.manager.buildSessionContext().messages)),llm);assert.equal(U.serializeConversation(U.convertToLlm(h.manager.buildSessionContext().messages)),serialized);
  const reopened=U.SessionManager.open(file);assert.equal(JSON.stringify(reopened.getBranch()),branch);assert.equal(JSON.stringify(U.convertToLlm(reopened.buildSessionContext().messages)),llm);assert.equal(U.serializeConversation(U.convertToLlm(reopened.buildSessionContext().messages)),serialized);assert.deepEqual(readFileSync(file),disk);
 }finally{await h.control.dispose();}
});

for(const [build,sdk] of [['unbundled',U],['bundled',B]]) {
 test(build+': SDK49 capabilities masked preserves absent-registration keeps ordinary renderer/native administrative behavior',async()=>{
  const h=await load(sdk,fileURLToPath(new URL('./fixtures/producer-activity-legacy.ts',import.meta.url)));try{
   h.bus.emit('producer-control',{source:'async',event:event()});assert.equal(h.runner.getMessageActivity('subagent_control_notice'),undefined);const c=row(h,h.sent[0].message);assert.equal(c.routineActivity(true),undefined);c.setExpanded(true);assert.match(plain(c.render(120)),/no observed activity for 60s/);
   assert.equal(h.runner.getToolActivity('subagent_supervisor'),undefined);
   for(const action of ['list','pending','status']){const result=await h.runner.getToolDefinition('subagent_supervisor').execute('admin',{action});assert.ok(receipt(h,{action},result).routineActivity(true));}
   const {args,result}=await reply(h,'unavailable');const original=JSON.stringify(result),legacyReceipt=receipt(h,args,result);assert.equal(legacyReceipt.routineActivity(true).kind,'tool');assert.match(result.content[0].text,/ACTUAL DELIVERED ANSWER/);legacyReceipt.setExpanded(true);assert.match(plain(legacyReceipt.render(240)),/ACTUAL DELIVERED ANSWER/);assert.match(plain(legacyReceipt.render(240)),/journal unavailable/);assert.equal(JSON.stringify(result),original);
  }finally{await h.control.dispose();}
 });
 test(build+': actual publication contrasts communication origins/failure/ask with typed idle, not prose/elapsed heuristics',async()=>{
  const h=await load(sdk);try{
   const variants=[{source:'goal',event:event()}, {source:'async',event:event({reason:'supervisor_request',currentTool:'contact_supervisor'})}, {source:'async',event:event({reason:'tool_failures',recentFailureSummary:'ACTUAL TOOL FAILURE'})}, {source:'async',event:event({currentTool:'read'})}, {source:'async',event:event({reason:undefined})}];
   for(const [i,value] of variants.entries()){h.bus.emit('producer-control',{...value,event:{...value.event,runId:'contrast-'+i}});const message=h.sent.at(-1).message;assert.equal(message.details.activity,undefined);const c=row(h,message);assert.equal(c.routineActivity(true),undefined);c.setExpanded(true);assert.match(plain(c.render(200)),/Subagent needs attention|needs attention/);}
   h.bus.emit('producer-control',{source:'async',event:event({runId:'no-duration',elapsedMs:undefined,ts:9e12,message:'ARBITRARY PROSE NOT USED'})});const noTime=row(h,h.sent.at(-1).message);assert.equal(noTime.routineActivity(true).kind,'observation');assert.equal(noTime.activityRowData().elapsedMs,undefined);
   h.bus.emit('producer-control',{source:'foreground',event:event({runId:'foreground'})});assert.equal(h.sent.length,variants.length+1);
  }finally{await h.control.dispose();}
 });
}

test('actual file-backed async watcher event → publication → registered component, unchanged attention and dedup/trigger',async()=>{
 const h=await load(U,fixture,true);try{
  const runDir=join(h.dir,'async-watched');mkdirSync(runDir);const observed=event({runId:'async-watched'});
  writeFileSync(join(runDir,'status.json'),JSON.stringify({runId:'async-watched',mode:'single',state:'running',startedAt:1000,lastUpdate:Date.now(),activityState:'needs_attention',steps:[{agent:'scout',status:'running',activityState:'needs_attention'}]}));
  writeFileSync(join(runDir,'events.jsonl'),JSON.stringify({type:'subagent.control',channels:['event'],event:observed})+'\n');
  h.control.tracker.handleStarted({id:'async-watched',asyncDir:runDir,agent:'scout'});
  const deadline=Date.now()+1000;while(!h.sent.length&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(h.sent.length,1);assert.deepEqual(h.sent[0].options,{triggerTurn:false});assert.deepEqual(h.wakes,[{content:'Subagent updates above.',options:{deliverAs:'steer',display:false}}]);assert.equal(h.control.state.asyncJobs.get('async-watched').activityState,'needs_attention');assert.deepEqual(h.sent[0].message.details.event,observed);assert.equal(row(h,h.sent[0].message).routineActivity(true).kind,'observation');
  h.bus.emit('subagent:control-event',h.sent[0].message.details);assert.equal(h.sent.length,1);assert.equal(h.wakes.length,1);const path=h.manager.getSessionFile(),disk=readFileSync(path);const reopened=U.SessionManager.open(path);assert.equal(JSON.stringify(reopened.getBranch()),JSON.stringify(h.manager.getBranch()));const wake=reopened.getBranch().find(entry=>entry.type==='message'&&entry.message.role==='user'&&entry.message.content==='Subagent updates above.');assert.equal(wake.message.display,false);assert.deepEqual(readFileSync(path),disk);assert.equal(readFileSync(join(runDir,'events.jsonl'),'utf8'),JSON.stringify({type:'subagent.control',channels:['event'],event:observed})+'\n');
 }finally{await h.control.dispose();}
});
