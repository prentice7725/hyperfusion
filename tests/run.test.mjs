import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {run,inScope,validateBrief} from '../scripts/run.mjs';

process.env.HF_TEAM_FILE='off';
const FAKE=fileURLToPath(new URL('./fake-worker.mjs',import.meta.url));
const git=(cwd,...a)=>execFileSync('git',a,{cwd,encoding:'utf8'});

function fixture() {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'hf-run-'));
 git(root,'init','-q');git(root,'config','user.email','t@example.invalid');git(root,'config','user.name','t');git(root,'config','core.autocrlf','false');
 fs.writeFileSync(path.join(root,'lib.mjs'),'export const value=1;\n');
 fs.writeFileSync(path.join(root,'check.test.mjs'),"import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport {value} from './lib.mjs';\ntest('value',()=>assert.equal(value,2));\n");
 git(root,'add','-A');git(root,'commit','-qm','init');
 const state=fs.mkdtempSync(path.join(os.tmpdir(),'hf-state-'));
 const log=path.join(state,'fake.log');
 const env=mode=>({...process.env,HF_STATE_DIR:state,HF_CLAUDE_BIN:FAKE,HF_CODEX_BIN:path.join(state,'missing','codex'),HF_GROK_BIN:path.join(state,'missing','grok'),
  CLAUDE_FAKE_MODE:mode,CLAUDE_FAKE_LOG:log,HF_TEST_SECRET:'do-not-pass'});
 const calls=()=>fs.existsSync(log)?fs.readFileSync(log,'utf8').trim().split('\n').map(l=>JSON.parse(l)):[];
 return {root,env,calls};
}
const brief=(extra={})=>({task:'Make value equal 2 in lib.mjs.',acceptance:['node --test check.test.mjs'],protect:['check.test.mjs'],minutes:2,...extra});

test('validates the brief and matches scope globs',()=>{
 assert.throws(()=>validateBrief({task:'x'}),/acceptance/);
 assert.throws(()=>validateBrief({...brief(),protect:['../x']}),/repository-relative/);
 assert.throws(()=>validateBrief({...brief(),extra:1}),/unknown brief keys/);
 assert.ok(inScope('src/a/b.mjs',['src/**']));
 assert.ok(inScope('src/a.mjs',['src']));
 assert.ok(!inScope('other/a.mjs',['src/**','*.md']));
 assert.ok(inScope('README.md',['src/**','*.md']));
});

test('refuses acceptance commands that already pass',async()=>{
 const f=fixture();
 await assert.rejects(run(f.root,{brief:brief({acceptance:['node -e "process.exit(0)"']}),worker:'sonnet',env:f.env('fix')}),{code:'ACCEPTANCE_ALREADY_GREEN'});
 assert.equal(f.calls().length,0);
});

test('a passing run reports the diff and leaves the user index alone; the worker gets no lead secrets',async()=>{
 const f=fixture();
 const r=await run(f.root,{brief:brief(),worker:'sonnet',env:f.env('fix')});
 assert.equal(r.status,'PASS',JSON.stringify(r));
 assert.deepEqual(r.files,['M lib.mjs']);
 assert.equal(r.worker_summary,'fake fix done');
 assert.ok(fs.readFileSync(r.patch,'utf8').includes('+export const value=2;'));
 assert.equal(git(f.root,'diff','--cached','--name-only'),'');
 assert.equal(f.calls()[0].leaked,null);
 assert.ok(f.calls()[0].args.includes('--session-id'));
});

test('falls through to the next worker when the first ones are not installed',async()=>{
 const f=fixture();
 const r=await run(f.root,{brief:brief(),env:f.env('fix')});
 assert.equal(r.status,'PASS');
 assert.equal(r.worker,'sonnet');
 assert.deepEqual(r.tried.map(t=>t.worker),['terra','grok']);
});

test('a modified protected test fails the run without running acceptance',async()=>{
 const f=fixture();
 const r=await run(f.root,{brief:brief(),worker:'sonnet',env:f.env('tamper')});
 assert.equal(r.status,'FAIL');
 assert.equal(r.reason,'PROTECTED_TEST_MODIFIED');
 assert.deepEqual(r.protected_changed,['check.test.mjs']);
 assert.deepEqual(r.acceptance,[]);
});

test('one send-back resumes the same session, and a third round is refused',async()=>{
 const f=fixture();
 const first=await run(f.root,{brief:brief(),worker:'sonnet',env:f.env('wrong')});
 assert.equal(first.status,'FAIL');
 assert.equal(first.reason,'ACCEPTANCE_FAILED');
 assert.match(first.failure,/value|2|3/);
 const second=await run(f.root,{continueRun:first.run,feedback:'value must be 2, not 3',env:f.env('fix')});
 assert.equal(second.status,'PASS',JSON.stringify(second));
 assert.equal(second.round,2);
 const [a,b]=f.calls();
 const id=a.args[a.args.indexOf('--session-id')+1];
 assert.equal(b.args[b.args.indexOf('--resume')+1],id);
 assert.match(b.prompt,/value must be 2, not 3/);
 await assert.rejects(run(f.root,{continueRun:second.run,feedback:'again',env:f.env('fix')}),{code:'ROUND_LIMIT'});
});

for(const [mode,reason] of [['crash','WORKER_ERROR'],['noop','NO_CHANGES']])test(`a send-back the worker did not act on (${mode}) fails although acceptance still passes`,async()=>{
 const f=fixture();
 const first=await run(f.root,{brief:brief(),worker:'sonnet',env:f.env('fix')});
 assert.equal(first.status,'PASS',JSON.stringify(first));
 const second=await run(f.root,{continueRun:first.run,feedback:'add a comment',env:f.env(mode)});
 assert.equal(second.status,'FAIL',JSON.stringify(second));
 assert.equal(second.reason,reason);
 assert.deepEqual(second.acceptance.map(a=>a.status),['pass']);
});

test('flags files outside the scope',async()=>{
 const f=fixture();
 const r=await run(f.root,{brief:brief({scope:['lib.mjs']}),worker:'sonnet',env:f.env('outscope')});
 assert.equal(r.status,'PASS');
 assert.deepEqual(r.out_of_scope,['other/notes.txt']);
});

test('masks personal data before the task reaches the worker',async()=>{
 const f=fixture();
 const r=await run(f.root,{brief:brief({task:'Make value equal 2. Ask alice@example.com if unsure.'}),worker:'sonnet',env:f.env('fix')});
 assert.ok(r.masked>=1);
 assert.ok(!f.calls()[0].prompt.includes('alice@example.com'));
});

test('a worker that runs past its time is stopped and reported',async()=>{
 const f=fixture();
 const r=await run(f.root,{brief:brief({minutes:0.05}),worker:'sonnet',env:f.env('sleep')});
 assert.equal(r.status,'FAIL');
 assert.equal(r.reason,'WORKER_TIMEOUT');
});

test('a worker at its usage limit is reported as WORKER_LIMIT when picked by name',async()=>{
 const f=fixture();
 const r=await run(f.root,{brief:brief(),worker:'sonnet',env:f.env('limit')});
 assert.equal(r.status,'FAIL');
 assert.equal(r.reason,'WORKER_LIMIT');
});
