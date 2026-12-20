import type { ExtensionAPI, ExtensionContext, SemanticNode } from "@earendil-works/pi-coding-agent";

export const STATUS_KEY = "working-stopwatch";
/**
 * The line's slot in the aboveEditor stack, stated on every repaint. Pi orders widgets of EQUAL
 * priority by registration order, and `setWidget` re-inserts the key on every call, so leaving this
 * line and a pass-scoped line below it both at the default 0 swapped them on each one-second tick.
 * The timer holds the top slot because it is the line present for the whole run: it must not move
 * when a pass-scoped line appears and clears below it.
 */
export const WORKING_STOPWATCH_WIDGET_PRIORITY = 10;
export const RUN_ENTRY_TYPE = "foreground-run-v1";
/** Width the status text is laid out at; the semantic renderer truncates to the real terminal width. */
const STOPWATCH_WIDTH = 120;
/** Single dim metrics strip; spans are populated so neither renderer prepends a leading space. */
function stopwatchNode(text: string): SemanticNode {
 return {kind:"metricsBar",items:[{id:STATUS_KEY,label:"",value:text,tone:"dim",spans:[{text,tone:"dim"}]}]};
}
export function formatElapsed(ms: number): string {
 const seconds=Math.floor(Math.max(0,ms)/1000),minutes=Math.floor(seconds/60);
 return minutes?`${minutes}m${seconds%60}s`:`${seconds}s`;
}
type RequestFacts={startedAt:number;elapsedMs:number;firstDeltaAt?:number;generationMs?:number;outputTokens?:number;basis:string;phase:string};
/** Show only known foreground observations; never slice a number or expose placeholder metrics. */
export function formatRequestStatus(runMs:number|undefined,facts?:RequestFacts,width=120,outcome:"working"|"finished"|"interrupted"|"failed"="working"):string {
 width=Number.isFinite(width)?Math.max(0,Math.floor(width)):0;
 if(runMs===undefined||!Number.isFinite(runMs)||runMs<0)return "".padEnd(width);
 const state={working:"Working",finished:"Finished",interrupted:"Interrupted",failed:"Failed"}[outcome];
 let duration=formatElapsed(runMs);
 if(duration.length>10){const bound=`≥${Math.floor(runMs/60000)}m`;duration=bound.length<=10?bound:"≥99999999m";}
 const primary=`${state.padEnd(11)} · ${duration.padStart(10)}`;
 const compact=`${state} · ${duration}`;
 if(width<primary.length)return (compact.length<=width?compact:state.length<=width?state:"").padEnd(width);
 let row=primary;
 if(outcome==="working"&&facts?.phase==="streaming"&&facts.basis!=="unknown"&&facts.outputTokens!==undefined&&Number.isSafeInteger(facts.outputTokens)&&facts.outputTokens>=0&&facts.generationMs!==undefined&&Number.isFinite(facts.generationMs)&&facts.generationMs>0){
  const rate=facts.outputTokens/facts.generationMs*1000;
  const estimate=facts.basis==="sdk-estimate"?"~":"";
  let value=Number.isFinite(rate)?`${estimate}${rate.toFixed(1)}`:"≥1e308";
  if(value.length>8)value=`~${rate.toExponential(0).replace("e+","e")}`;
  const output=` · Output ${value} tok/s`;
  if(row.length+output.length<=width)row+=output;
 }
 return row.padEnd(width);
}
type Timer=ReturnType<typeof setInterval>;
type Dependencies={now:()=>number;epochNow?:()=>number;setInterval:(callback:()=>void,ms:number)=>Timer;clearInterval:(timer:Timer)=>void};
type RunFacts={version:1;startedAt:number;endedAt:number;durationMs:number;outcome:"finished"|"interrupted"|"failed";basis:"monotonic-foreground-settlement"};
/**
 * A `length` stop used its allowance; whether that is an answer depends on where the allowance went.
 * A reasoning loop spends all of it on thinking and stops at the cap with no text and no tool call,
 * so the turn produced nothing and must not settle as `finished`. Blank text is not output either.
 */
function producedNothing(message:{content:readonly {type:string;text?:string}[]}):boolean {
 return !message.content.some(block=>block.type==="toolCall"||(block.type==="text"&&typeof block.text==="string"&&block.text.trim().length>0));
}
function validFacts(value:unknown):value is RunFacts {
 if(!value||typeof value!=="object")return false;
 const facts=value as RunFacts;
 return facts.version===1&&facts.basis==="monotonic-foreground-settlement"&&["finished","interrupted","failed"].includes(facts.outcome)&&[facts.startedAt,facts.endedAt,facts.durationMs].every(n=>Number.isFinite(n)&&n>=0);
}
/** Public raw-entry persistence: no custom message, model context, or background completion claim. */
export function registerWorkingStopwatch(pi:ExtensionAPI,dependencies:Dependencies={now:()=>performance.now(),epochNow:()=>Date.now(),setInterval:(fn,ms)=>setInterval(fn,ms),clearInterval:timer=>clearInterval(timer)}):void {
 let start:number|undefined,startEpoch=0,interrupted=false,failed=false,shutdown=false,generation=0;
 let timer:Timer|undefined,ui:ExtensionContext["ui"]|undefined,lastRunMs:number|undefined,lastOutcome:"finished"|"interrupted"|"failed"="finished",signal:AbortSignal|undefined,onAbort:(()=>void)|undefined,latestFacts:RequestFacts|undefined;
 const epoch=dependencies.epochNow??(()=>Date.now());
 pi.events?.on?.("response_metrics:update",payload=>{const facts=(payload as {facts?:RequestFacts}|undefined)?.facts;latestFacts=facts;});
 const text=(facts:RunFacts)=>`Foreground Run ${formatElapsed(facts.durationMs)} · ${facts.outcome}`;
 if(typeof pi.registerEntryRenderer==="function")pi.registerEntryRenderer(RUN_ENTRY_TYPE,(entry,_options,theme)=>validFacts(entry.data)&&entry.data.outcome!=="finished"?{render:width=>[theme.fg("dim",text(entry.data as RunFacts).slice(0,Math.max(0,width)))],invalidate(){}}:undefined);
 // Successful settlement stays in raw history, not the human transcript: it must not
 // interrupt rolling activity. Unsuccessful runs retain a readable attention boundary.
 if(typeof pi.registerEntryHints==="function")pi.registerEntryHints(RUN_ENTRY_TYPE,entry=>validFacts(entry.data)&&entry.data.outcome!=="finished"?{label:text(entry.data as RunFacts),status:entry.data.outcome==="failed"?"error":"warning"}:undefined);
 function detach(){if(signal&&onAbort)signal.removeEventListener("abort",onAbort);signal=undefined;onAbort=undefined;}
 function stop(){generation++;if(timer!==undefined)dependencies.clearInterval(timer);timer=undefined;detach();}
 function surface(text:string|undefined){
  try {if(typeof ui?.setSemanticSurface!=="function")return false;
   ui.setSemanticSurface(STATUS_KEY,"aboveEditor",text===undefined?undefined:stopwatchNode(text),{priority:WORKING_STOPWATCH_WIDGET_PRIORITY});return true;
  }catch{return false;}
 }
 function publish(){if(!ui)return;const runMs=start===undefined?lastRunMs:dependencies.now()-start,observed=latestFacts,facts=start!==undefined&&observed&&observed.startedAt>=startEpoch?observed:undefined;if(!surface(formatRequestStatus(runMs,facts,STOPWATCH_WIDTH,start===undefined?lastOutcome:"working").trimEnd())){stop();ui=undefined;}}
 function reset(){stop();ui?.setStatus?.(STATUS_KEY,undefined);ui=undefined;lastRunMs=undefined;start=undefined;interrupted=false;failed=false;latestFacts=undefined;}
 pi.on("session_start",(_event,ctx)=>{reset();shutdown=false;if(ctx.hasUI){ui=ctx.ui;publish();}});
 pi.on("agent_start",(_event,ctx)=>{
  if(shutdown||!ctx.hasUI)return;
  if(start===undefined){start=dependencies.now();startEpoch=epoch();interrupted=false;failed=false;latestFacts=undefined;ui=ctx.ui;ui.setStatus?.(STATUS_KEY,undefined);publish();
   if(ui){const current=generation;timer=dependencies.setInterval(()=>{if(current===generation)publish();},1000);}
  }
  detach();if(ui&&ctx.signal&&start!==undefined){signal=ctx.signal;const current=generation;onAbort=()=>{if(current===generation)interrupted=true;};signal.addEventListener("abort",onAbort);if(signal.aborted)onAbort();}
 });
 pi.on("message_end",event=>{if(start===undefined||event.message.role!=="assistant")return;const reason=event.message.stopReason;if(reason==="error")failed=true;else if(reason==="aborted")interrupted=true;else if(reason==="length")failed=producedNothing(event.message);else if(reason==="stop"||reason==="toolUse")failed=false;});
 // agent_end is not settlement: queues, retries and compaction may follow.
 pi.on("agent_end",()=>{detach();publish();});
 pi.on("session_compact_failed",event=>{if(start===undefined)return;if(event.aborted)interrupted=true;else failed=true;});
 pi.on("agent_settled",()=>{
  if(start===undefined)return;
  const facts:RunFacts={version:1,startedAt:startEpoch,endedAt:epoch(),durationMs:Math.max(0,dependencies.now()-start),outcome:interrupted?"interrupted":failed?"failed":"finished",basis:"monotonic-foreground-settlement"};
  stop();start=undefined;lastRunMs=facts.durationMs;lastOutcome=facts.outcome;
  if(typeof pi.appendEntry==="function"&&typeof pi.registerEntryRenderer==="function"){
   // Core persists before publication; a real append failure remains a visible extension error.
   pi.appendEntry(RUN_ENTRY_TYPE,facts);publish();
  }else surface(`${formatRequestStatus(lastRunMs,latestFacts,STOPWATCH_WIDTH-15).trimEnd()} (not recorded)`);
 });
 pi.on("session_shutdown",()=>{shutdown=true;surface(undefined);reset();});
}
export default function(pi:ExtensionAPI):void{registerWorkingStopwatch(pi);}
