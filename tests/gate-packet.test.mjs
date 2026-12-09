import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fixture} from './support.mjs';
import {run} from '../scripts/fusion-state.mjs';
import {autopilot} from '../scripts/autopilot.mjs';
import {consult} from '../scripts/executor-bridge.mjs';
import {NOT_CONVERGING_RULE} from '../scripts/gate-packet.mjs';

// 2026-12-09 worker_brief large L01: after every autopilot stop the lead listed the task directory, parsed review
// and result JSON with node -e and read the cited lines with sed, six to fourteen turns per stop (87-93% of its tokens).

const greenAfterInit=f=>{const mark=path.join(f.temp,'green');return {cmd:`node -e "process.exit(require('fs').existsSync(process.argv[1])?0:1)" "${mark}"`,flip:()=>fs.writeFileSync(mark,'1')};};
const setup=t=>{
 const f=fixture(t,{initialize:false}),g=greenAfterInit(f);f.brief.acceptance_commands=[g.cmd];
 assert.equal(run(f.root,'init',{...f.brief,executor:'grok'}).phase,'PLAN');
 g.flip();return f;
};

test('an autopilot stop at a lead gate carries the gate packet; VERIFY does not',async t=>{
 const f=setup(t);f.mode('lazy');
 const out=await autopilot(f.root);
 assert.equal(out.reason,'AUTOPILOT_WORKER_INCOMPLETE',JSON.stringify(out));
 assert.equal(out.gate.stop,'AUTOPILOT_WORKER_INCOMPLETE');
 assert.equal(out.gate.worker_report.status,'blocked');
 assert.deepEqual(out.gate.worker_report.unresolved,['did not bother']);
 // An incomplete result skips controller acceptance, so the packet has none rather than a stale one.
 assert.equal('acceptance' in out.gate,false);
 assert.match(out.gate.note,/Decide from this packet/);
 const done=setup(t);
 const verify=await autopilot(done.root);
 assert.equal(verify.reason,'VERIFY');
 assert.equal('gate' in verify,false,'VERIFY needs no reading, so no packet');
});

// The state where the third delegated rejection of AC1 waits for the lead (as in review-convergence.test.mjs).
const stuck=async t=>{
 const f=fixture(t,{initialize:false});
 fs.writeFileSync(path.join(f.root,'hyperfusion.config.json'),JSON.stringify({review:{by:'delegate'},external:{default:'grok',available:['grok','sonnet','haiku']}}));
 Object.assign(f.brief,{acceptance_commands:['node -e "process.exit(0)"'],acceptance_baseline_green:'review-loop test: the reviewer, not the command, decides'});
 run(f.root,'init',{...f.brief,executor:'grok'});
 const delegate=async()=>{const c=run(f.root,'delegate-review',{});await consult(f.root,c.consult_id);return run(f.root,'consult-finish',{quiescent:true}).review;};
 const next=()=>{const phase=f.state().phase;if(phase==='REDO')return f.begin();const pick=['sonnet','haiku','grok'].find(x=>x!==f.state().owner);return f.begin({executor:pick});};
 f.begin();f.finish();
 f.mode('review-redo');
 for(let i=0;i<3;i++){
  if(i)next(),f.finish();
  if((await delegate()).status==='pending')break;
 }
 f.mode('ok');
 assert.equal(f.state().pending_review.not_converging.criteria[0],'AC1');
 return f;
};

test('a not_converging gate packet holds the rule, the findings with their code lines and the rejection history',async t=>{
 const f=await stuck(t);
 const p=run(f.root,'gate-packet');
 assert.equal(p.authoritative,false);
 assert.equal(p.round,3);
 assert.equal(p.pending_review.reason,'not_converging');
 assert.deepEqual(p.pending_review.criteria,['AC1']);
 assert.equal(p.pending_review.decision_rule,NOT_CONVERGING_RULE);
 const [finding]=p.findings.items;
 assert.equal(finding.file,'a.txt');assert.equal(finding.line,1);assert.equal(finding.severity,'blocker');
 assert.deepEqual(finding.ac_ids,['AC1']);
 assert.equal(finding.suggestion,'write fixed');
 assert.match(finding.code[0],/^1> /,'the cited line is marked');
 assert.deepEqual(finding.earlier_rounds_same_file_and_criterion,[1,2]);
 assert.deepEqual(p.review_history.map(r=>[r.round,r.verdict]),[[1,'redo'],[2,'redo']]);
 assert.equal(p.acceptance.status,'pass');
 // consult-finish returns the same rule text it always did.
 assert.match(NOT_CONVERGING_RULE,/not a new case just because its trigger/);
});

test('a file changed after the review gets a reason instead of code',async t=>{
 const f=await stuck(t);
 fs.writeFileSync(path.join(f.root,'a.txt'),'edited by hand\n');
 const [finding]=run(f.root,'gate-packet').findings.items;
 assert.equal(finding.code,null);
 assert.match(finding.code_missing,/changed since the review/);
});
