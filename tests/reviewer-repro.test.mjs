import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fixture} from './support.mjs';
import {run} from '../scripts/fusion-state.mjs';
import {consult} from '../scripts/executor-bridge.mjs';
import {prompt,consultSchema,REVIEW_REPRO,WORKER_REPRO,WORKER_REPRO_UNRUN} from '../scripts/adapters/common.mjs';
import {commandOrders as claudeOrders} from '../scripts/adapters/claude.mjs';
import {commandOrders as agyOrders} from '../scripts/adapters/antigravity.mjs';
import {result as checkResult,consultResult} from '../scripts/contracts.mjs';

// 2026-12-09 large L01 standard: 24% of the lead's tokens went to probe scripts it wrote to confirm review findings
// (copy the sources, export an internal function, run a few inputs). Reviewers now write the repro; the next worker
// turns it into a failing test and reports it; the controller never runs reviewer-written commands.

const brief={task_id:'t1',round:1,repo_root:'/nowhere',allowed_actions:['edit'],scope:{paths:['src/**']},success_criteria:['AC1: works'],acceptance_commands:['node test.mjs']};
const body=extra=>JSON.parse(prompt({...brief,...extra},{owner:'terra'}));
const consultPrompt=mode=>JSON.parse(prompt({task_id:'t',consult:{id:'c1',member:'m1',mode}},{owner:'sol'}));

test('reviewers write a repro for blocking findings; the schema asks every finding for one',()=>{
 assert.match(REVIEW_REPRO,/every blocker or major finding, fill repro/);
 assert.match(REVIEW_REPRO,/Leave repro empty for minor and nit/);
 for(const mode of ['review','advisor'])assert.ok(consultPrompt(mode).instructions.includes(REVIEW_REPRO),mode);
 assert.ok(!consultPrompt('committee').instructions.includes(REVIEW_REPRO));
 const finding=consultSchema({task_id:'t',consult:{id:'c1',member:'m1',mode:'review'}}).properties.findings.items;
 assert.ok(finding.required.includes('repro'));assert.equal(finding.properties.repro.type,'string');
});

test('only a round whose feedback carries a repro gets the repro order and the repro_results slot',()=>{
 const plain=body({lead_feedback:[{file:'src/a.js',line:3,comment:'AC1 fails'}]});
 assert.ok(!plain.instructions.includes(WORKER_REPRO));assert.equal('repro_results' in plain.result_template,false);
 for(const style of [undefined,'lean']){
  const repro=body({brief_style:style,lead_feedback:[{file:'src/a.js',line:3,comment:'AC1 fails [repro: call f("") and expect 0]'}]});
  assert.ok(repro.instructions.includes(WORKER_REPRO),String(style));
  assert.deepEqual(repro.result_template.repro_results,[]);
 }
 assert.match(WORKER_REPRO,/write its repro as a test and run it/);
 assert.match(WORKER_REPRO,/not_reproduced \(it passed before your change; then change no code for that item/);
});

// A headless worker without a shell ends with no result after one refused command, so it writes the test but does not run it.
test('workers without a shell write the repro test but do not run it',()=>{
 const text=JSON.stringify({instructions:['existing order',WORKER_REPRO]});
 const edit={allowed_actions:['read','edit','test'],acceptance_commands:['node --test tests/check.test.mjs']};
 const bare=JSON.parse(claudeOrders(text,[],edit)).instructions;
 assert.ok(!bare.includes(WORKER_REPRO)&&bare.includes(WORKER_REPRO_UNRUN));
 const ruled=JSON.parse(claudeOrders(text,['Bash(node --test*)'],edit)).instructions;
 assert.ok(ruled.includes(WORKER_REPRO),'a Claude worker allowed to run tests keeps the order to run the repro');
 const agy=JSON.parse(agyOrders(text,[],edit)).instructions;
 assert.ok(!agy.includes(WORKER_REPRO)&&agy.includes(WORKER_REPRO_UNRUN));
 assert.match(WORKER_REPRO_UNRUN,/do not run it in this round/);
});

const baseResult={task_id:'t1',round:1,status:'complete',summary:'done',files_read:[],files_changed:[],commands_run:[],tests:[],unresolved:[],risks:[],needs_lead_decision:false,recommended_next_action:'review'};

test('repro_results are optional: valid rows are kept, malformed rows are dropped, never failing the round',()=>{
 const good={finding:'F-0123456789abcdef01234567',status:'reproduced',test:'node --test tests/repro.test.mjs'};
 const kept=checkResult({...baseResult,repro_results:[good,{finding:'',status:'reproduced',test:''},{finding:'x',status:'maybe',test:''},'junk']},'t1',1);
 assert.deepEqual(kept.repro_results,[good]);
 const none=checkResult({...baseResult,repro_results:'junk'},'t1',1);
 assert.equal('repro_results' in none,false);
 // Codex's strict schema makes the slot required, so an empty list must pass too (tests/r2-feedback.test.mjs).
 assert.equal('repro_results' in checkResult({...baseResult,repro_results:[]},'t1',1),false);
 assert.equal('repro_results' in checkResult({...baseResult},'t1',1),false);
});

test('a review finding may carry a string repro and nothing else',()=>{
 const review={task_id:'t',consult_id:'c1',member:'m1',summary:'AC1 fails',root_cause:'',plan:[],recommended_verdict:'redo',confidence:'high',blocking_criteria:['AC1'],
  findings:[{file:'a.txt',line:1,severity:'blocker',issue:'AC1 not met',suggestion:'',repro:'read a.txt, expect fixed'}]};
 assert.equal(consultResult(review,'t','c1','m1','review').findings[0].repro,'read a.txt, expect fixed');
 assert.throws(()=>consultResult({...review,findings:[{...review.findings[0],repro:5}]},'t','c1','m1','review'),/repro/);
});

test('a reviewer repro reaches the gate packet and the next worker, and the worker report comes back in the packet',async t=>{
 const f=fixture(t,{initialize:false});
 fs.writeFileSync(path.join(f.root,'hyperfusion.config.json'),JSON.stringify({review:{by:'delegate'},external:{default:'grok',available:['grok','sonnet','haiku']}}));
 Object.assign(f.brief,{acceptance_commands:['node -e "process.exit(0)"'],acceptance_baseline_green:'repro test: the reviewer, not the command, decides'});
 run(f.root,'init',{...f.brief,executor:'grok'});
 f.begin();f.finish();
 f.mode('review-redo-repro');
 const c=run(f.root,'delegate-review',{});await consult(f.root,c.consult_id);run(f.root,'consult-finish',{quiescent:true});
 f.mode('ok');
 assert.equal(f.state().phase,'REDO');
 const [finding]=run(f.root,'gate-packet').findings.items;
 assert.equal(finding.repro,'read a.txt and expect the text fixed');
 const begun=run(f.root,'begin',{...f.brief,lead_feedback:'@review'});
 const sent=JSON.parse(fs.readFileSync(path.join(f.control,'tasks',f.brief.task_id,'brief-2.json'),'utf8')).lead_feedback;
 assert.ok(sent.some(x=>x.file==='a.txt'&&x.comment.includes('[repro: read a.txt and expect the text fixed]')),JSON.stringify(sent));
 assert.ok(JSON.stringify(begun).includes(WORKER_REPRO.slice(0,60)),'the worker of round 2 is told to test the repro first');
 f.finish({...f.result(),repro_results:[{finding:'a.txt:1',status:'reproduced',test:'node --test tests/repro.test.mjs'}]});
 assert.deepEqual(run(f.root,'gate-packet').worker_report.repro_results,[{finding:'a.txt:1',status:'reproduced',test:'node --test tests/repro.test.mjs'}]);
});
