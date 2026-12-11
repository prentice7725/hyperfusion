import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fixture} from './support.mjs';
import {run,DIRECTED_RULE,shellAccess} from '../scripts/fusion-state.mjs';
import {autopilot} from '../scripts/autopilot.mjs';
import {read} from '../scripts/artifact.mjs';
import {prompt,LEAD_DIRECTED} from '../scripts/adapters/common.mjs';

// 2026-12-09 large L01: the lead's own takeover edits took 18% (standard) and 40% (lean) of its tokens, because every
// lead turn re-reads the whole context. In a directed takeover the lead writes the fix list and a worker applies it on
// the lead takeover budget, so the lead spends two turns (begin, autopilot) instead of a dozen.

const brief={task_id:'t1',round:1,repo_root:'/nowhere',allowed_actions:['edit'],scope:{paths:['src/**']},success_criteria:['AC1: works'],lead_feedback:[{file:'src/a.js',line:3,comment:'return 0 for empty input'}]};

test('only a lead-directed round carries the order to apply the fix list as written',()=>{
 const plain=JSON.parse(prompt(brief,{owner:'grok'})).instructions;
 assert.ok(!plain.includes(LEAD_DIRECTED));
 for(const style of [undefined,'lean']){
  const directed=JSON.parse(prompt({...brief,brief_style:style,lead_directed:true},{owner:'grok'})).instructions;
  assert.ok(directed.includes(LEAD_DIRECTED),String(style));
 }
 assert.match(LEAD_DIRECTED,/Apply each item as written\. Do not redesign/);
 assert.match(LEAD_DIRECTED,/report that item in unresolved instead of improvising/);
});

// Acceptance passes only once a.txt says "fixed": the fake grok worker in its default mode changes nothing, so three
// rounds fail acceptance and the controller asks for a takeover.
const exhausted=async t=>{
 const f=fixture(t,{initialize:false});
 f.brief.acceptance_commands=[`node -e "process.exit(require('fs').readFileSync('a.txt','utf8')==='fixed'?0:1)"`];
 run(f.root,'init',{...f.brief,executor:'grok'});
 const s=f.state();s.configuration.external.available=['grok'];s.routing.candidates=['grok'];s.active_executor='grok';
 fs.writeFileSync(path.join(f.control,'state.json'),JSON.stringify(s));
 const out=await autopilot(f.root);
 assert.equal(out.phase,'TAKEOVER_REQUIRED',JSON.stringify(out));
 return {f,out};
};
const order={takeover_reason:'grok rounds ran out; one exact fix remains',lead_feedback:[{file:'a.txt',line:1,comment:'replace the content with fixed'}]};

// 2026-12-10 large L02: the lead read exhausted worker budgets as ruling out Grok and Terra, picked Sonnet to run one
// failing test, and Sonnet had no shell without executor_bash_rules, so two rounds were lost.
test('directed candidates show shell access by CLI, and the rule says worker budgets do not rule them out',()=>{
 assert.deepEqual(['grok','terra','luna','sol','sonnet','haiku','antigravity'].map(shellAccess),['own','own','own','own','rules','rules','none']);
 assert.match(DIRECTED_RULE,/Worker round budgets do not limit a directed takeover/);
 assert.match(DIRECTED_RULE,/pick an own candidate or pass executor_bash_rules/);
});

test('a takeover stop lists directed candidates, and a directed worker round runs on the lead budget through review',async t=>{
 const {f,out}=await exhausted(t);
 assert.ok(out.gate.takeover.directed_candidates.includes('grok'),JSON.stringify(out.gate.takeover));
 assert.equal(out.gate.takeover.recommended,out.gate.takeover.directed_candidates[0]);
 assert.equal(out.gate.takeover.rule,DIRECTED_RULE);
 // Every candidate shows its shell, so the lead does not hand a test run to a worker that cannot run commands.
 assert.deepEqual(Object.keys(out.gate.takeover.shell),out.gate.takeover.directed_candidates);
 assert.equal(out.gate.takeover.shell.grok,'own');
 assert.equal(run(f.root,'next').takeover.recommended,out.gate.takeover.recommended);

 f.mode('edit');
 const begun=run(f.root,'begin',{...f.brief,...order,executor:'grok'});
 assert.equal(begun.transport,'executor-cli');
 const s=f.state();
 assert.equal(s.owner,'grok');assert.equal(s.attempts.grok,3);assert.equal(s.attempts.lead,1);
 assert.equal(s.implementation_selection.source,'lead-directed');
 assert.deepEqual(s.directed_takeovers,[{round:4,executor:'grok',reason:order.takeover_reason}]);
 const dir=path.join(f.control,'tasks',f.brief.task_id);
 assert.ok(JSON.stringify(begun).includes(LEAD_DIRECTED.slice(0,80)),'the worker is told to apply the list as written');

 const done=await autopilot(f.root);
 assert.equal(done.phase,'VERIFY',JSON.stringify(done));
 assert.equal(fs.readFileSync(path.join(f.root,'a.txt'),'utf8'),'fixed');
 assert.equal(read(path.join(dir,'result-4.json')).status,'complete');
});

test('a directed takeover needs a candidate worker and a fix list; without executor the lead edits as before',async t=>{
 const {f}=await exhausted(t);
 assert.throws(()=>run(f.root,'begin',{...f.brief,...order,executor:'sol'}),/DIRECTED_TAKEOVER: sol cannot take a directed takeover here/);
 assert.throws(()=>run(f.root,'begin',{...f.brief,takeover_reason:order.takeover_reason,executor:'grok'}),/DIRECTED_TAKEOVER: lead_feedback must be your fix list/);
 assert.throws(()=>run(f.root,'begin',{...f.brief,...order,executor:'grok',takeover_reason:' '}),/Takeover requires a recorded reason/);
 assert.equal(f.state().phase,'TAKEOVER_REQUIRED');assert.equal(f.state().attempts.lead,0);
 const lead=run(f.root,'begin',{...f.brief,takeover_reason:order.takeover_reason});
 assert.equal(lead.transport,'lead-takeover');assert.equal(f.state().owner,'lead');
});
