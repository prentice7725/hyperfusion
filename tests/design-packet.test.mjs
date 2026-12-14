import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fixture} from './support.mjs';
import {run} from '../scripts/fusion-state.mjs';
import {consult} from '../scripts/executor-bridge.mjs';
import {read} from '../scripts/artifact.mjs';
import {validDesign,designItemOf,DESIGNED_EFFORT,WORKER_DESIGN,REVIEW_DESIGN} from '../scripts/design-packet.mjs';
import {config,taskExecutorOptions} from '../scripts/executor-config.mjs';
import {implementDispatch} from '../scripts/review-plan.mjs';
import {autopilot} from '../scripts/autopilot.mjs';
import {compactView} from '../scripts/lead-view.mjs';

// 2026-12-12 large L02 (606b041): the brief never spelled out "a lead on a worker model gives up that worker seat"; the worker and
// the reviewer both missed it, the round passed at once and the hidden test failed. The lead now writes a design packet before the
// first round, every implement brief and every review carries it, and workers run at a lower effort.

const DESIGN={approach:'Add scripts/roles.mjs and route callers through it.',
 edge_cases:[{id:'E1',case:'the lead runs on a worker model',expected:'that worker seat is given up',ac:'AC1'},{id:'E2',case:'no team file',expected:'previous names'}],
 checks:['a test that a Sonnet lead drops the sonnet seat']};

test('a design needs an approach and 1-30 identified edge cases; unknown fields and bad ids are refused',()=>{
 assert.deepEqual(validDesign({...DESIGN,approach:'  x  '}).approach,'x');
 assert.equal(validDesign({approach:'a',edge_cases:[DESIGN.edge_cases[1]]}).checks,undefined,'checks are optional');
 const bad=[
  [null,/object/],[{edge_cases:DESIGN.edge_cases},/approach/],[{...DESIGN,edge_cases:[]},/1-30/],
  [{...DESIGN,edge_cases:Array.from({length:31},(_,i)=>({id:'E'+(i+1),case:'c',expected:'e'}))},/1-30/],
  [{...DESIGN,edge_cases:[{id:'X1',case:'c',expected:'e'}]},/look like E1/],
  [{...DESIGN,edge_cases:[{id:'E1',case:'c',expected:'e'},{id:'E1',case:'d',expected:'f'}]},/duplicate/],
  [{...DESIGN,edge_cases:[{id:'E1',case:'c',expected:''}]},/case and expected/],
  [{...DESIGN,edge_cases:[{id:'E1',case:'c',expected:'e',ac:'criterion 1'}]},/AC1/],
  [{...DESIGN,edge_cases:[{id:'E1',case:'c',expected:'e',note:'x'}]},/unknown field note/],
  [{...DESIGN,plan:'x'},/unknown field plan/],[{...DESIGN,checks:['']},/checks/]
 ];
 for(const [v,re] of bad)assert.throws(()=>validDesign(v),re,JSON.stringify(v)?.slice(0,80));
});

test('a review finding names a design item with a leading [E<n>] that exists in the design',()=>{
 const d=validDesign(DESIGN);
 assert.equal(designItemOf({issue:'[E1] the seat is kept'},d),'E1');
 assert.equal(designItemOf({issue:' [E2] names changed'},d),'E2');
 assert.equal(designItemOf({issue:'[E9] unknown item'},d),null);
 assert.equal(designItemOf({issue:'see [E1] later'},d),null);
 assert.equal(designItemOf({issue:'[E1] x'},null),null);
});

const initAt=(t,difficulty,extra={})=>{
 const f=fixture(t,{initialize:false});
 run(f.root,'init',{...f.brief,executor:'grok',difficulty,...extra});
 return f;
};
const taskFile=(f,name)=>path.join(f.control,'tasks',f.brief.task_id,name);

test('next asks for the design before the first round of a medium or high task, then for begin',t=>{
 for(const difficulty of ['medium','high']){
  const f=initAt(t,difficulty);
  const n=run(f.root,'next',{});
  assert.equal(n.action,'design',difficulty);assert.match(n.command_line,/ design "[^"]+" -$/);
  assert.deepEqual(Object.keys(n.input),['approach','edge_cases','checks']);
  const out=run(f.root,'design',DESIGN);
  assert.equal(out.status,'recorded');assert.equal(out.design.edge_cases,2);assert.equal(out.design.checks,1);
  assert.deepEqual(read(taskFile(f,'design.json')),validDesign(DESIGN));
  assert.equal(run(f.root,'next',{}).action,'begin',difficulty);
 }
 const low=initAt(t,'low');
 assert.equal(run(low.root,'next',{}).action,'begin','a low task goes straight to begin');
});

// 2026-12-13 large L01 (48a7224): init printed next_action "begin", the lead ran autopilot straight away, autopilot began round 1
// and the design never happened.
test('init, status and autopilot ask for the design before the first round of a medium or high task',async t=>{
 const f=initAt(t,'high',{acceptance_commands:['node -e "process.exit(1)"']});
 assert.equal(f.state().acceptance_baseline.status,'red');
 assert.match(compactView('init',f.state()).next_action,/^design/);
 assert.match(run(f.root,'status',{summary:true}).next_action,/^design/);
 const stopped=await autopilot(f.root);
 assert.equal(stopped.status,'NEEDS_LEAD');assert.equal(stopped.reason,'DESIGN_REQUIRED',JSON.stringify(stopped));
 assert.match(stopped.next_action,/^design/);
 assert.equal(stopped.design_step.action,'design','the input template comes with the stop');
 assert.equal(f.state().phase,'PLAN');assert.equal(f.state().iteration,0,'no round was sent');
 run(f.root,'design',DESIGN);
 assert.equal(run(f.root,'status',{summary:true}).next_action,'begin');
 await autopilot(f.root,{max_steps:1});
 assert.equal(f.state().iteration,1,'with the design recorded, autopilot sends round 1');
 assert.deepEqual(read(taskFile(f,'brief-1.json')).design,validDesign(DESIGN));
 const low=initAt(t,'low',{acceptance_commands:['node -e "process.exit(1)"']});
 assert.equal(compactView('init',low.state()).next_action,'begin');
 await autopilot(low.root,{max_steps:1});
 assert.equal(low.state().iteration,1,'a low task needs no design');
});

test('the design is fixed once the first round begins, and the init brief cannot carry one',t=>{
 const f=initAt(t,'high');
 run(f.root,'design',{...DESIGN,approach:'first draft'});
 run(f.root,'design',DESIGN);
 assert.equal(read(taskFile(f,'design.json')).approach,DESIGN.approach,'a second design before the first round replaces the draft');
 f.begin();f.finish();
 assert.throws(()=>run(f.root,'design',DESIGN),/INVALID_PHASE|Invalid phase/);
 const g=fixture(t,{initialize:false});
 assert.throws(()=>run(g.root,'init',{...g.brief,executor:'grok',design:DESIGN}),/DESIGN: the init brief cannot carry a design/);
});

test('every implement brief carries the recorded design with the worker order; another design or a changed file is refused',t=>{
 const f=initAt(t,'high');
 run(f.root,'design',DESIGN);
 assert.throws(()=>f.begin({design:{...DESIGN,approach:'other'}}),/DESIGN: record the design/);
 f.begin();
 assert.deepEqual(read(taskFile(f,'brief-1.json')).design,validDesign(DESIGN));
 const prompt=JSON.parse(read(taskFile(f,'dispatch-1.json')).prompt);
 assert.deepEqual(prompt.brief.design,validDesign(DESIGN));assert.ok(prompt.instructions.includes(WORKER_DESIGN));
 // 2026-12-14 large L02: a design check "related tests still pass" sent grok into existing test files until the 40-minute limit.
 assert.match(WORKER_DESIGN,/a check asking existing test files to pass is the controller's regression check when brief\.regression_tests is present/);
 f.finish();
 f.review('redo');
 // The lead copies brief-1.json (which holds the same design) and adds orders: accepted.
 f.begin({...read(taskFile(f,'brief-1.json')),lead_feedback:['a.txt:1 handle E1']});
 assert.deepEqual(read(taskFile(f,'brief-2.json')).design,validDesign(DESIGN));
 f.finish();f.review('redo');
 fs.writeFileSync(taskFile(f,'design.json'),JSON.stringify({...DESIGN,approach:'edited on disk'}));
 assert.throws(()=>f.begin(),/design.json does not match/);
});

test('a task without a design keeps its briefs and prompts as before',t=>{
 const f=initAt(t,'high');
 f.begin();
 assert.equal(read(taskFile(f,'brief-1.json')).design,undefined);
 const prompt=JSON.parse(read(taskFile(f,'dispatch-1.json')).prompt);
 assert.ok(!prompt.instructions.includes(WORKER_DESIGN));
});

// Round 1 is rejected; round 2 gets a re-review whose only blocker is new.
const designedTwoRounds=async(t,secondMode,{design=true}={})=>{
 const f=fixture(t,{initialize:false});
 fs.writeFileSync(path.join(f.root,'hyperfusion.config.json'),JSON.stringify({review:{by:'delegate'},external:{default:'grok',available:['grok','sonnet','haiku']}}));
 Object.assign(f.brief,{acceptance_commands:['node -e "process.exit(0)"'],acceptance_baseline_green:'review-loop test: the reviewer, not the command, decides'});
 run(f.root,'init',{...f.brief,executor:'grok',difficulty:'high'});
 if(design)run(f.root,'design',DESIGN);
 const delegate=async()=>{const c=run(f.root,'delegate-review',{});await consult(f.root,c.consult_id);return {id:c.consult_id,out:run(f.root,'consult-finish',{quiescent:true}).review};};
 f.begin();f.finish();
 f.mode('review-redo');
 const first=await delegate();
 assert.equal(first.out.status,'applied');
 f.begin();f.finish();
 f.mode(secondMode);
 const second=await delegate();
 f.mode('ok');
 return {f,first,...second};
};

test('reviewers get the design and the order to check each edge case',async t=>{
 const {f,first}=await designedTwoRounds(t,'review-redo-new');
 const request=JSON.parse(read(taskFile(f,`consult-${first.id}-m1.json`)).prompt);
 assert.deepEqual(request.brief.consult.context.design,validDesign(DESIGN));
 assert.ok(request.instructions.includes(REVIEW_DESIGN));
});

test('a new finding that names a design edge case keeps the rejection on a re-review; other new findings still become follow-ups',async t=>{
 const designed=await designedTwoRounds(t,'review-redo-design');
 assert.equal(designed.out.verdict,'redo',JSON.stringify(designed.out));
 assert.equal(designed.f.state().reviews.at(-1).follow_ups,undefined);
 const plain=await designedTwoRounds(t,'review-redo-new');
 assert.equal(plain.out.verdict,'pass','an untagged new finding still converges');
 // Without a recorded design, an [E1] prefix means nothing.
 const none=await designedTwoRounds(t,'review-redo-design',{design:false});
 assert.equal(none.out.verdict,'pass');
});

test('a designed task runs Sonnet and Terra at low effort unless the operator set it; Grok and review effort stay',t=>{
 assert.deepEqual(DESIGNED_EFFORT,{sonnet:'low',terra:'low'});
 const f=fixture(t,{initialize:false});
 const c=config(f.root);
 for(const owner of ['sonnet','terra']){
  assert.notEqual(taskExecutorOptions(c,owner,'high').reasoning_effort,'low',owner);
  assert.equal(taskExecutorOptions(c,owner,'high',{designed:true}).reasoning_effort,'low',owner);
 }
 assert.equal(taskExecutorOptions(c,'grok','high',{designed:true}).reasoning_effort,taskExecutorOptions(c,'grok','high').reasoning_effort);
 const set={...c,executors:{...c.executors,sonnet:{...c.executors.sonnet,reasoning_effort:'high'}},effort_source:{...c.effort_source,sonnet:'config'}};
 assert.equal(taskExecutorOptions(set,'sonnet','high',{designed:true}).reasoning_effort,'high','an operator setting wins');
 const state=design=>({configuration:c,routing:{difficulty:'high'},iteration:1,...(design?{design:{digest:'d'}}:{})});
 assert.equal(implementDispatch(state(true),'sonnet').options.reasoning_effort,'low');
 assert.equal(implementDispatch(state(false),'sonnet').options.reasoning_effort,c.executors.sonnet.reasoning_effort);
});
