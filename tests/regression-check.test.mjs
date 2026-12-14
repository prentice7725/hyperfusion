import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fixture} from './support.mjs';
import {run} from '../scripts/fusion-state.mjs';
import {autopilot} from '../scripts/autopilot.mjs';
import {read} from '../scripts/artifact.mjs';
import * as contract from '../scripts/contracts.mjs';
import {checkRegressionTests,selectRegressionTests,runRegression,classify,regressionFeedback,rankAffectedTests,affectedTests} from '../scripts/regression-check.mjs';

// 2026-12-10 large L02: workers stay off the full suite (#153) and the benchmark has no CI, so two existing tests broke
// and the task still closed. The controller now runs the existing tests that reach the changed files before VERIFY.

const COMMAND='node --test --test-reporter=tap {file}';
const spec={files:['tests/*.test.mjs'],command:COMMAND};
const repo=t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'hf-regression-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:5}));
 const git=(...a)=>execFileSync('git',['-C',root,...a],{stdio:'pipe'});
 git('init','-q');git('config','user.email','t@example.invalid');git('config','user.name','t');
 const write=(file,body)=>{const out=path.join(root,...file.split('/'));fs.mkdirSync(path.dirname(out),{recursive:true});fs.writeFileSync(out,body);};
 return {root,git,write,commit:()=>{git('add','-A');git('commit','-q','-m','x');}};
};
const testFile=body=>`import test from 'node:test';import assert from 'node:assert/strict';\n${body}\n`;

test('regression_tests takes globs and one {file} command, and needs acceptance commands',()=>{
 assert.equal(checkRegressionTests(spec),true);
 assert.equal(checkRegressionTests({...spec,command:'node --test'}),false);
 assert.equal(checkRegressionTests({...spec,command:'node --test {file} {file}'}),false);
 assert.equal(checkRegressionTests({...spec,files:['../x/*.mjs']}),false);
 assert.equal(checkRegressionTests({...spec,concurrency:9}),false);
 assert.equal(checkRegressionTests({...spec,extra:1}),false);
 assert.equal(checkRegressionTests({...spec,budget_ms:600000}),true);
 assert.equal(checkRegressionTests({...spec,budget_ms:1000}),false);
 const b={task_id:'T',objective:'o',scope:{paths:['src']},constraints:[],success_criteria:['AC1'],allowed_actions:['edit']};
 assert.throws(()=>contract.brief({...b,regression_tests:spec}),/regression_tests need acceptance_commands/);
 assert.throws(()=>contract.brief({...b,acceptance_commands:['x'],regression_tests:{files:[]}}),/Invalid regression_tests/);
 assert.deepEqual(contract.brief({...b,acceptance_commands:['x'],regression_tests:spec}).regression_tests,spec);
});

test('only tests that reach a changed file through imports are selected, minus the acceptance test',t=>{
 const r=repo(t);
 r.write('src/a.mjs','export const a=1;\n');r.write('src/b.mjs','export const b=1;\n');
 r.write('src/uses-a.mjs',"export {a} from './a.mjs';\n");
 r.write('tests/a.test.mjs',testFile("import {a} from '../src/uses-a.mjs';test('a',()=>assert.equal(a,1));"));
 r.write('tests/b.test.mjs',testFile("import {b} from '../src/b.mjs';test('b',()=>assert.equal(b,1));"));
 r.write('tests/accept.test.mjs',testFile("import {a} from '../src/a.mjs';test('acc',()=>assert.equal(a,1));"));
 r.commit();
 const picked=selectRegressionTests(r.root,spec,{changed:['src/a.mjs'],acceptanceCommands:['node --test tests/accept.test.mjs']});
 assert.deepEqual(picked.files,['tests/a.test.mjs']);
 assert.equal(picked.candidates,2);
});

// 2026-12-11 large L01 (main 3b6ef2e): a change to fusion-state.mjs reached 57 of 63 test files, every pre-review check hit the
// 45-minute hard limit with no result, and the forced kill left processes that sent two rounds to RECOVERY_REQUIRED.
test('tests run nearest first: same-name tests, then import distance, then name',()=>{
 const tree=new Map([
  ['scripts/core.mjs',"export const x=1;\n"],
  ['scripts/mid.mjs',"import {x} from './core.mjs';export const y=x;\n"],
  ['tests/a-far.test.mjs',"import {y} from '../scripts/mid.mjs';\n"],
  ['tests/b-near.test.mjs',"import {x} from '../scripts/core.mjs';\n"],
  ['tests/core.test.mjs',"import {y} from '../scripts/mid.mjs';\n"],
  ['tests/unrelated.test.mjs',"import fs from 'node:fs';\n"],
 ]);
 assert.deepEqual(rankAffectedTests(tree,['scripts/core.mjs']),['tests/core.test.mjs','tests/b-near.test.mjs','tests/a-far.test.mjs']);
 assert.deepEqual(affectedTests(tree,['scripts/core.mjs']),['tests/a-far.test.mjs','tests/b-near.test.mjs','tests/core.test.mjs']);
 assert.deepEqual(rankAffectedTests(tree,['README.md']),[]);
});

test('past the time budget no new file starts; the record says which files did not run and counts no regression for them',async t=>{
 const r=repo(t);
 for(const name of ['a','b','c'])r.write(`tests/${name}.test.mjs`,testFile(`test('${name}',()=>assert.ok(true));`));
 r.commit();
 const files=['tests/a.test.mjs','tests/b.test.mjs','tests/c.test.mjs'];
 const record=await runRegression({root:r.root,files,command:COMMAND,concurrency:1,budget_ms:1});
 assert.equal(record.status,'pass',JSON.stringify(record));
 assert.equal(record.coverage,'partial');
 assert.equal(record.ran,1);
 assert.deepEqual(record.not_run,['tests/b.test.mjs','tests/c.test.mjs']);
 assert.equal(record.not_run_count,2);
 const full=await runRegression({root:r.root,files,command:COMMAND,concurrency:3});
 assert.equal(full.coverage,'full');assert.equal(full.ran,3);assert.deepEqual(full.not_run,[]);
});

test('a failure the budget leaves no time to confirm is unconfirmed, not a regression',async t=>{
 const r=repo(t);
 r.write('tests/x.test.mjs',testFile("test('x',()=>assert.ok(true));"));r.write('tests/y.test.mjs',testFile("test('y',()=>assert.ok(true));"));
 r.commit();
 r.write('tests/x.test.mjs',testFile("test('x',()=>assert.ok(false));"));r.write('tests/y.test.mjs',testFile("test('y',()=>assert.ok(false));"));
 const record=await runRegression({root:r.root,files:['tests/x.test.mjs','tests/y.test.mjs'],command:COMMAND,concurrency:2,budget_ms:1});
 assert.equal(record.coverage,'partial');
 assert.deepEqual(record.regressions.map(x=>x.file),['tests/x.test.mjs']);
 assert.deepEqual(record.unconfirmed,['tests/y.test.mjs']);
});

// 2026-12-14 large L02 (82ea82c): a 10-minute budget took 29 minutes. adaptive-review.test.mjs (over 5 minutes on that host) timed out
// on the first run, the rerun and the HEAD copy, about 15 minutes for a "pre-existing" failure with no test names.
const HANG=testFile("test('hangs',()=>new Promise(()=>{setInterval(()=>{},1000);}));");
test('a file that times out again with no failing test is unconfirmed without a HEAD run, and every run is recorded',async t=>{
 const r=repo(t);
 r.write('tests/hang.test.mjs',HANG);r.write('tests/ok.test.mjs',testFile("test('ok',()=>assert.ok(true));"));
 r.commit();
 const record=await runRegression({root:r.root,files:['tests/hang.test.mjs','tests/ok.test.mjs'],command:COMMAND,concurrency:2,file_timeout_ms:1500});
 assert.equal(record.status,'pass',JSON.stringify(record));
 assert.equal(record.coverage,'partial');
 assert.deepEqual(record.timed_out,['tests/hang.test.mjs']);
 assert.deepEqual(record.unconfirmed,['tests/hang.test.mjs']);
 assert.deepEqual(record.pre_existing,[]);assert.deepEqual(record.regressions,[]);
 const hang=record.runs.filter(x=>x.file==='tests/hang.test.mjs');
 assert.deepEqual(hang.map(x=>x.stage),['first','retry'],'no run on the HEAD copy');
 assert.ok(hang.every(x=>x.timed_out&&!x.ok&&x.failed===0));
 assert.deepEqual(record.runs.filter(x=>x.file==='tests/ok.test.mjs').map(x=>[x.stage,x.ok,x.passed]),[['first',true,1]]);
 assert.ok(record.runs.every(x=>Number.isSafeInteger(x.duration_ms)));
});

test('past the hard end (twice the budget plus one file timeout) no confirmation run starts',async t=>{
 const r=repo(t);
 r.write('tests/hang.test.mjs',HANG);
 r.commit();
 const record=await runRegression({root:r.root,files:['tests/hang.test.mjs'],command:COMMAND,concurrency:1,budget_ms:1,file_timeout_ms:1500});
 assert.equal(record.hard_limit_ms,1502);
 assert.deepEqual(record.runs.map(x=>x.stage),['first'],JSON.stringify(record.runs));
 assert.deepEqual(record.unconfirmed,['tests/hang.test.mjs']);
 assert.deepEqual(record.timed_out,[]);
 assert.equal(record.status,'pass');assert.equal(record.coverage,'partial');
});

test('a parallel failure is rerun alone, and only tests that passed on HEAD count as regressions',async t=>{
 const r=repo(t);
 const flag=path.join(r.root,'..',path.basename(r.root)+'-flaky');
 t.after(()=>fs.rmSync(flag,{force:true}));
 r.write('tests/ok.test.mjs',testFile("test('ok',()=>assert.ok(true));"));
 r.write('tests/broken.test.mjs',testFile("test('keeps working',()=>assert.ok(true));"));
 r.write('tests/old.test.mjs',testFile("test('was already broken',()=>assert.ok(false));test('still fine',()=>assert.ok(true));"));
 // Fails on its first run only: stands in for a test disturbed by a parallel neighbour.
 r.write('tests/flaky.test.mjs',testFile(`import fs from 'node:fs';test('flaky',()=>{const seen=fs.existsSync(${JSON.stringify(flag)});fs.writeFileSync(${JSON.stringify(flag)},'1');assert.ok(seen);});`));
 r.commit();
 r.write('tests/broken.test.mjs',testFile("test('keeps working',()=>assert.ok(false));"));
 const files=['tests/broken.test.mjs','tests/flaky.test.mjs','tests/ok.test.mjs','tests/old.test.mjs'];
 const record=await runRegression({root:r.root,files,command:COMMAND,concurrency:4});
 assert.equal(record.status,'fail',JSON.stringify(record));
 assert.deepEqual(record.regressions.map(x=>x.file),['tests/broken.test.mjs']);
 assert.deepEqual(record.regressions[0].newly_failing,['keeps working']);
 assert.deepEqual(record.pre_existing.map(x=>x.file),['tests/old.test.mjs']);
 assert.deepEqual(record.flaky,['tests/flaky.test.mjs']);
 assert.equal(record.passed_first,1);
 const feedback=regressionFeedback({...record,command:COMMAND});
 assert.match(feedback[0],/^Regression: tests\/broken\.test\.mjs passed before this task and fails now \(keeps working\)\. Run it with: node --test --test-reporter=tap tests\/broken\.test\.mjs/);
});

test('a test that newly fails inside an already failing file is still a regression',()=>{
 const final={failed:['old','new'],passed:[]},base={ok:false,failed:['old'],passed:['new']};
 assert.deepEqual(classify(final,base),{regression:true,newly_failing:['new'],baseline:'fail'});
 assert.equal(classify({failed:['old'],passed:[]},base).regression,false);
 assert.equal(classify({failed:[],passed:[]},null).baseline,'unavailable');
});

// Fixture: lib.mjs is in scope and tests/lib.test.mjs checks it. Acceptance only looks at a.txt.
const ACC=`node -e "if(!require('fs').readFileSync('a.txt','utf8').startsWith('fixed')){console.error('not fixed');process.exit(3)}"`;
const setup=t=>{
 const f=fixture(t,{initialize:false});
 f.brief.scope.paths=['a.txt','lib.mjs'];f.brief.acceptance_commands=[ACC];
 fs.writeFileSync(path.join(f.root,'lib.mjs'),'export const value=1;\n');
 fs.mkdirSync(path.join(f.root,'tests'),{recursive:true});
 fs.writeFileSync(path.join(f.root,'tests','lib.test.mjs'),testFile("import {value} from '../lib.mjs';test('value stays 1',()=>assert.equal(value,1));"));
 f.git('add','.');f.git('commit','-m','lib and its test');
 run(f.root,'init',{...f.brief,executor:'grok',regression_tests:spec});
 return f;
};
const art=(f,name)=>read(path.join(f.control,'tasks',f.brief.task_id,name));

test('a worker round that breaks an existing test goes back to the worker from VERIFY with the failing test in the order',t=>{
 const f=setup(t);
 f.begin();
 fs.writeFileSync(path.join(f.root,'a.txt'),'fixed');fs.writeFileSync(path.join(f.root,'lib.mjs'),'export const value=2;\n');
 f.finish(f.result(['a.txt','lib.mjs']));f.review('pass');
 assert.equal(f.state().phase,'VERIFY');
 const s=run(f.root,'regression',{});
 assert.equal(s.phase,'REDO',JSON.stringify(s.last_errors));
 assert.equal(s.regression.status,'fail');
 const last=s.reviews.at(-1);
 assert.equal(last.reviewed_by,'controller');assert.deepEqual(last.blocking_criteria,['Regression: tests/lib.test.mjs']);
 assert.match(last.regression_feedback[0],/value stays 1/);
 f.begin({lead_feedback:'@review'});
 assert.match(art(f,'brief-2.json').lead_feedback.join('\n'),/Regression: tests\/lib\.test\.mjs/);
 assert.deepEqual(art(f,'brief-2.json').regression_tests,spec);

 fs.writeFileSync(path.join(f.root,'lib.mjs'),'export const value=1;\n');
 f.finish(f.result(['lib.mjs']));f.review('pass');
 assert.equal(run(f.root,'verify',{acceptance_satisfied:true}).phase,'CLOSE');
 assert.equal(art(f,'verification.json').regression.status,'pass');
});

test('VERIFY reuses a passing regression record for the same round and tree',t=>{
 const f=setup(t);
 f.begin();fs.writeFileSync(path.join(f.root,'a.txt'),'fixed');f.finish(f.result(['a.txt']));f.review('pass');
 // a.txt reaches no test, so nothing is selected and the check passes at once.
 const s=run(f.root,'regression',{});
 assert.equal(s.phase,'VERIFY');assert.equal(s.regression.status,'pass');
 const file=s.regression.file;
 assert.equal(run(f.root,'verify',{acceptance_satisfied:true}).phase,'CLOSE');
 assert.equal(art(f,'verification.json').regression.file,file);
 assert.deepEqual(art(f,file).selected,[]);
});

test('at REVIEW a regression goes straight back to the worker without a reviewer',t=>{
 const f=setup(t);
 f.begin();
 fs.writeFileSync(path.join(f.root,'a.txt'),'fixed');fs.writeFileSync(path.join(f.root,'lib.mjs'),'export const value=2;\n');
 f.finish(f.result(['a.txt','lib.mjs']));
 assert.equal(f.state().phase,'REVIEW');
 const s=run(f.root,'regression',{});
 assert.equal(s.phase,'REDO',JSON.stringify(s.last_errors));
 assert.equal(s.reviews.at(-1).reviewed_by,'controller');
 assert.equal(s.consults?.length??0,0);
 assert.equal(s.regression.checked_digest,s.post_digest);
});

test('autopilot runs the regression check at REVIEW before the reviewer and reuses it at VERIFY',async t=>{
 const f=setup(t);
 const st=f.state();st.configuration.external.available=['grok'];st.routing.candidates=['grok'];
 fs.writeFileSync(path.join(f.control,'state.json'),JSON.stringify(st));
 f.mode('edit');
 const out=await autopilot(f.root);
 assert.equal(out.phase,'VERIFY',JSON.stringify(out));
 assert.equal(f.state().regression.status,'pass');
 const actions=read(out.journal_file).events.map(e=>e.action);
 assert.equal(actions.filter(a=>a==='regression').length,1,actions.join(','));
 assert.ok(actions.indexOf('regression')<actions.indexOf('delegate-review'),actions.join(','));
});
