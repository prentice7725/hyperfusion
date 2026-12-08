import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fixture} from './support.mjs';
import {run} from '../scripts/fusion-state.mjs';
import {read} from '../scripts/artifact.mjs';
import {brief as checkBrief} from '../scripts/contracts.mjs';
import {implementTimeout,validRoundTimeout,ROUND_TIMEOUT_MS,ROUND_TIMEOUT_LIMITS} from '../scripts/round-timeout.mjs';

const withConfig=(t,body,executor)=>{
 const f=fixture(t,{initialize:false});
 fs.writeFileSync(path.join(f.root,'hyperfusion.config.json'),JSON.stringify(body));
 run(f.root,'init',{...f.brief,executor});
 return f;
};
const launch=f=>read(path.join(f.control,'tasks',f.brief.task_id,`launch-${f.state().iteration}.json`));

test('the lead sets the round time limit, and the operator value stays a ceiling',()=>{
 assert.equal(implementTimeout(undefined,undefined),ROUND_TIMEOUT_MS.implement);
 assert.equal(implementTimeout(undefined,300000),300000);
 assert.equal(implementTimeout(600000,undefined),600000);
 assert.equal(implementTimeout(3600000,undefined),3600000,'a brief may go past the 40-minute default');
 assert.equal(implementTimeout(600000,300000),300000,'a brief cannot go past the operator value');
 assert.equal(implementTimeout(120000,300000),120000,'a brief may shorten it');
});

test('round_timeout_ms takes one minute to two hours and nothing else',t=>{
 assert.deepEqual(ROUND_TIMEOUT_LIMITS,{min:60000,max:7200000});
 const f=fixture(t,{initialize:false});
 for(const ok of [undefined,60000,600000,7200000]){assert.equal(validRoundTimeout(ok),true);assert.equal(checkBrief({...f.brief,round_timeout_ms:ok}).round_timeout_ms,ok);}
 for(const bad of [0,59999,7200001,-1,1.5,'600000',null,true,NaN])assert.throws(()=>checkBrief({...f.brief,round_timeout_ms:bad}),/Invalid round_timeout_ms \(60000 to 7200000\)/,String(bad));
});

test('the bridge runs the round under the limit the brief gives',async t=>{
 const f=fixture(t);
 f.begin({round_timeout_ms:600000});
 await f.bridge();
 assert.equal(launch(f).timeout_ms,600000);
 // 다음 라운드는 값을 주지 않았다: 앞 라운드의 값이 남지 않고 기본 40분이다.
 f.review('redo');f.begin();
 await f.bridge();
 assert.equal(launch(f).timeout_ms,ROUND_TIMEOUT_MS.implement);
});

test('the operator value caps the brief value, and the brief may shorten it',async t=>{
 const capped=withConfig(t,{executors:{grok:{timeout_ms:300000}}},'grok');
 capped.begin({round_timeout_ms:600000});
 await capped.bridge();
 assert.equal(launch(capped).timeout_ms,300000);
 const shorter=withConfig(t,{executors:{grok:{timeout_ms:300000}}},'grok');
 shorter.begin({round_timeout_ms:120000});
 await shorter.bridge();
 assert.equal(launch(shorter).timeout_ms,120000);
});

test('agy --print-timeout follows the same limit, thirty seconds short',t=>{
 const at=d=>d.cli.args[d.cli.args.indexOf('--print-timeout')+1];
 assert.equal(at(withConfig(t,{},'antigravity').begin({round_timeout_ms:600000})),'570s');
 assert.equal(at(withConfig(t,{},'antigravity').begin()),'2370s');
 assert.equal(at(withConfig(t,{executors:{antigravity:{timeout_ms:300000}}},'antigravity').begin({round_timeout_ms:600000})),'270s');
 assert.equal(at(withConfig(t,{executors:{antigravity:{timeout_ms:300000}}},'antigravity').begin({round_timeout_ms:120000})),'90s');
});

test('the bridge accepts an agy round whose brief sets the limit',async t=>{
 // 발송 검증은 같은 brief로 인자를 다시 만든다. --print-timeout이 달라지면 DISPATCH_TAMPERED로 멈춘다.
 const f=withConfig(t,{},'antigravity');
 f.begin({round_timeout_ms:600000});
 const out=await f.bridge();
 assert.equal(out.status,'RESULT_READY');
 assert.equal(launch(f).timeout_ms,600000);
});
