import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {remember,recall,forget,list} from '../scripts/memory.mjs';

function repo() {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'hf-mem-'));
 execFileSync('git',['init','-q'],{cwd:root});
 return {root,env:{...process.env,HF_STATE_DIR:fs.mkdtempSync(path.join(os.tmpdir(),'hf-mem-state-'))}};
}

test('remembers, recalls by overlap, merges near duplicates and forgets',()=>{
 const {root,env}=repo();
 const now=Date.parse('2026-12-20T00:00:00Z');
 const a=remember(root,{type:'lesson',text:'Windows acceptance runs need the process table; keep tests serial on Windows',files:['scripts/run.mjs']},{env,now});
 remember(root,{type:'decision',text:'Use Terra first for refactors'},{env,now});
 const dup=remember(root,{type:'lesson',text:'Windows acceptance runs need the process table; keep tests serial on Windows!'},{env,now});
 assert.equal(dup.id,a.id);assert.equal(dup.updated,true);
 assert.equal(list(root,{env}).length,2);
 const hits=recall(root,'why are Windows tests serial',{env,now});
 assert.equal(hits[0].id,a.id);
 assert.equal(recall(root,'unrelated banana',{env,now}).length,0);
 forget(root,a.id,{env});
 assert.equal(list(root,{env}).length,1);
 assert.throws(()=>forget(root,'nope',{env}),/no memory/);
});

test('masks personal data and secrets before storing, and rejects bad input',()=>{
 const {root,env}=repo();
 const r=remember(root,{type:'error',text:'Login failed for alice@example.com with OPENAI_API_KEY=super-secret-value'},{env});
 const stored=list(root,{env})[0].text;
 assert.ok(r.masked>=2);
 assert.ok(!stored.includes('alice@example.com')&&!stored.includes('super-secret-value'));
 assert.throws(()=>remember(root,{type:'gossip',text:'x'},{env}),/type must be/);
 assert.throws(()=>remember(root,{type:'lesson',text:' '},{env}),/text is required/);
});

test('older memories rank lower',()=>{
 const {root,env}=repo();
 remember(root,{type:'lesson',text:'cache the grok model list'},{env,now:Date.parse('2026-01-01T00:00:00Z')});
 remember(root,{type:'decision',text:'cache the grok model list daily'},{env,now:Date.parse('2026-12-19T00:00:00Z')});
 const hits=recall(root,'grok model list cache',{env,now:Date.parse('2026-12-20T00:00:00Z')});
 assert.equal(hits[0].type,'decision');
});
