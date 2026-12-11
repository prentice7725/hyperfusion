import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fixture} from './support.mjs';
import {run,earlierFindings,regressionDueAtReview} from '../scripts/fusion-state.mjs';
import {consult} from '../scripts/executor-bridge.mjs';
import {consultSchema,prompt,REVIEW_ORIGIN,FINDING_ORIGINS} from '../scripts/adapters/common.mjs';
import * as contract from '../scripts/contracts.mjs';
import {read} from '../scripts/artifact.mjs';

// 2026-12-11 large L01 and L02 (main 3b27638): the reviewer found new blockers in already-reviewed code every round, so both
// tasks spent every worker round and the directed takeover and ended BLOCKED although the hidden tests passed. A re-review now
// blocks only on earlier findings still open and on regressions; new findings become follow-ups when acceptance passed.

const consultBrief=mode=>({task_id:'t',round:2,objective:'o',scope:{paths:['a']},constraints:[],success_criteria:['AC1'],allowed_actions:['read'],consult:{id:'c1',member:'m1',mode,question:'q',focus:[],context:{}}});
const instructions=mode=>JSON.parse(prompt(consultBrief(mode),{token:'consult',owner:'sol'})).instructions;

test('review findings must carry an origin; other consult modes do not get the field or the order',()=>{
 assert.deepEqual(FINDING_ORIGINS,['earlier','regression','new']);
 const review=consultSchema(consultBrief('review')).properties.findings.items;
 assert.ok(review.required.includes('origin'));assert.deepEqual(review.properties.origin.enum,FINDING_ORIGINS);
 const advisor=consultSchema(consultBrief('advisor')).properties.findings.items;
 assert.equal('origin' in advisor.properties,false);
 assert.ok(instructions('review').includes(REVIEW_ORIGIN));
 for(const mode of ['advisor','committee'])assert.ok(!instructions(mode).includes(REVIEW_ORIGIN),mode);
 assert.match(REVIEW_ORIGIN,/On a re-review only earlier and regression findings block/);
});

test('the consult contract takes the three origins and refuses anything else',()=>{
 const base={task_id:'t',consult_id:'c1',member:'m1',summary:'s',root_cause:'',plan:[],recommended_verdict:'redo',confidence:'high',blocking_criteria:['AC1']};
 const finding=origin=>({file:'a.txt',line:1,severity:'blocker',issue:'x',suggestion:'',origin});
 for(const origin of [...FINDING_ORIGINS,undefined])assert.ok(contract.consultResult({...base,findings:[finding(origin)]},'t','c1','m1','review'));
 assert.throws(()=>contract.consultResult({...base,findings:[finding('old')]},'t','c1','m1','review'),/origin/);
});

test('earlier findings are the blocker and major findings of the last rejection before this round',()=>{
 const f=(severity,issue)=>({file:'a.txt',line:2,severity,issue});
 const reviews=[
  {round:1,verdict:'redo',reviewed_by:'sol',findings:[f('blocker','first')]},
  {round:2,verdict:'redo',reviewed_by:'controller',blocking_criteria:['Regression: tests/x.test.mjs']},
  {round:3,verdict:'redo',reviewed_by:'sol',findings:[f('major','third'),f('minor','style')]},
  {round:4,verdict:'redo',reviewed_by:'sol',findings:[f('blocker','current round')]}
 ];
 assert.equal(earlierFindings({iteration:1,reviews}),null);
 const out=earlierFindings({iteration:4,reviews});
 assert.equal(out.round,3);assert.deepEqual(out.findings.map(x=>x.issue),['third']);
 assert.equal(earlierFindings({iteration:3,reviews:reviews.slice(0,2)}).round,1,'a controller rejection has no findings and is skipped');
 assert.equal(earlierFindings({iteration:5,reviews:[{round:1,verdict:'pass',findings:[f('blocker','x')]}]}),null);
});

// Round 1 is rejected with a located blocker; round 2 is reviewed in the given mode.
const twoRounds=async(t,secondMode)=>{
 const f=fixture(t,{initialize:false});
 fs.writeFileSync(path.join(f.root,'hyperfusion.config.json'),JSON.stringify({review:{by:'delegate'},external:{default:'grok',available:['grok','sonnet','haiku']}}));
 Object.assign(f.brief,{acceptance_commands:['node -e "process.exit(0)"'],acceptance_baseline_green:'review-loop test: the reviewer, not the command, decides'});
 run(f.root,'init',{...f.brief,executor:'grok'});
 const delegate=async()=>{const c=run(f.root,'delegate-review',{});await consult(f.root,c.consult_id);return {id:c.consult_id,out:run(f.root,'consult-finish',{quiescent:true}).review};};
 f.begin();f.finish();
 f.mode('review-redo');
 assert.equal((await delegate()).out.status,'applied');
 assert.equal(f.state().phase,'REDO');
 f.begin();f.finish();
 f.mode(secondMode);
 const second=await delegate();
 f.mode('ok');
 return {f,...second};
};
const request=(f,id)=>JSON.parse(read(path.join(f.control,'tasks',f.brief.task_id,`consult-${id}-m1.json`)).prompt);

test('a re-review whose only blockers are new passes the round and records them as follow-ups',async t=>{
 const {f,id,out}=await twoRounds(t,'review-redo-new');
 assert.equal(out.status,'applied',JSON.stringify(out));assert.equal(out.verdict,'pass');
 const s=f.state();
 assert.equal(s.phase,'VERIFY');
 const record=s.reviews.at(-1);
 assert.equal(record.verdict,'pass');assert.deepEqual(record.blocking_criteria,[]);
 assert.deepEqual(record.follow_ups,['a.txt:1 [blocker] AC1 misses a case nobody reported before']);
 assert.equal(record.converged.reviewer_verdict,'redo');assert.equal(record.converged.new_findings,1);
 // The reviewer saw what the earlier review rejected, so it could sort its findings.
 const earlier=request(f,id).brief.consult.context.earlier_findings;
 assert.equal(earlier.round,1);assert.equal(earlier.findings[0].issue,'AC1 not met');
});

test('an earlier finding that is still open or a regression keeps the rejection',async t=>{
 for(const mode of ['review-redo-earlier','review-redo-regression']){
  const {f,out}=await twoRounds(t,mode);
  assert.equal(out.status,'applied',mode);assert.equal(out.verdict,'redo',mode);
  // The same AC1 rejected twice hands the task to another worker; either way it does not reach VERIFY.
  assert.ok(['REDO','ALTERNATIVE_REQUIRED'].includes(f.state().phase),mode);
  assert.equal(f.state().reviews.at(-1).follow_ups,undefined,mode);
 }
});

test('the first review of a task blocks on new findings as before',async t=>{
 const f=fixture(t,{initialize:false});
 fs.writeFileSync(path.join(f.root,'hyperfusion.config.json'),JSON.stringify({review:{by:'delegate'},external:{default:'grok',available:['grok','sonnet']}}));
 Object.assign(f.brief,{acceptance_commands:['node -e "process.exit(0)"'],acceptance_baseline_green:'review-loop test'});
 run(f.root,'init',{...f.brief,executor:'grok'});
 f.begin();f.finish();f.mode('review-redo-new');
 const c=run(f.root,'delegate-review',{});
 assert.equal(request(f,c.consult_id).brief.consult.context.earlier_findings,undefined);
 await consult(f.root,c.consult_id);
 assert.equal(run(f.root,'consult-finish',{quiescent:true}).review.verdict,'redo');
 assert.equal(f.state().phase,'REDO');
});

test('the regression check runs at review on the first accepted round, after a failed check and on a takeover round',()=>{
 const brief={regression_tests:{files:['tests/*.test.mjs'],command:'node --test {file}'}};
 const s=(extra={})=>({phase:'REVIEW',iteration:3,owner:'grok',post_digest:'d3',directed_takeovers:[],...extra});
 assert.equal(regressionDueAtReview(s(),brief),true,'no regression record yet');
 assert.equal(regressionDueAtReview(s(),{}),false,'the task has no regression_tests');
 assert.equal(regressionDueAtReview(s({phase:'VERIFY'}),brief),false);
 assert.equal(regressionDueAtReview(s({regression:{round:2,status:'pass',checked_digest:'d2'}}),brief),false,'an earlier round passed');
 assert.equal(regressionDueAtReview(s({regression:{round:2,status:'fail',checked_digest:'d2'}}),brief),true);
 assert.equal(regressionDueAtReview(s({regression:{round:2,status:'error',checked_digest:'d2'}}),brief),true);
 assert.equal(regressionDueAtReview(s({regression:{round:2,status:'pass',checked_digest:'d2'},directed_takeovers:[{round:3,executor:'grok'}]}),brief),true);
 assert.equal(regressionDueAtReview(s({owner:'lead',regression:{round:2,status:'pass',checked_digest:'d2'}}),brief),true);
 assert.equal(regressionDueAtReview(s({regression:{round:3,status:'error',checked_digest:'d3'}}),brief),false,'this tree was already checked');
});
