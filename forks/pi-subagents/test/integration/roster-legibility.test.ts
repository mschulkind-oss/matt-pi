import assert from "node:assert/strict";
import { it } from "node:test";
import { sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";
import { fleetRosterLine, fleetKnownCounters, fleetRosterElapsed } from "../../src/tui/fleet-roster.ts";
it("suffix model and independent thinking, complete semantic metric units and task boundary",()=>{
 const counters=fleetKnownCounters({tokens:23522,window:125715,toolCount:19,turnCount:22});
 assert.match(counters!,/↓23\.5k/);assert.match(counters!,/\uee9c126k/);
 for(const width of [40,69,70,80,99,100,120,240]){
  const line=fleetRosterLine({role:"delegate",state:"running",model:"global.openai.gpt-6.1-sol · thinking medium",counters,assignment:"Actual task"},width);
  assert.equal(visibleWidth(line),width);assert.doesNotMatch(line,/running|t…/);assert.match(line,/~|…/);
  if(width>=100){assert.match(line,/Sol/);assert.match(line,/medium/);assert.match(line,/│/);}
 }
});
it("Unicode model suffixes, status colors and optional units preserve fixed cells",()=>{
 for(const model of ["provider/界界界gpt-6.1-sol", "provider/👩‍💻👩‍💻gpt-6-luna", "provider/éégpt-sol"]) {
  const line=fleetRosterLine({role:"agent",state:"running",model:`${model} · thinking high`,assignment:"Actual task",counters:fleetKnownCounters({tokens:23522,window:125715,toolCount:9,turnCount:10})},120);
  assert.equal(visibleWidth(line),120);assert.ok(line.isWellFormed());assert.match(line,/Sol|Luna/);assert.match(line,/high/);
  const cell=sliceByColumn(line,59,17,true);assert.doesNotMatch(cell,/…/);assert.match(cell,/↓23\.5k/);
 }
 const colors:string[]=[];fleetRosterLine({state:"failed",role:"owner",assignment:"Task"},120,t=>t,(t,color)=>{colors.push(color);return t;});assert.ok(colors.includes("error"));
});

it("human elapsed and known-zero/unknown metrics remain truthful",()=>{
 assert.equal(fleetRosterElapsed(380000),"06:20");assert.equal(fleetRosterElapsed(2496000),"41:36");
 assert.equal(fleetKnownCounters({}),undefined);assert.match(fleetKnownCounters({tokens:0})!,/↓0/);
 for(const n of [NaN,Infinity,-1,1.5])assert.equal(fleetKnownCounters({tokens:n}),undefined);
});
