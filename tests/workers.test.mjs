import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {command,parse,workerEnv,limitHit,allowRules} from '../scripts/workers.mjs';
import {roster} from '../scripts/team.mjs';

const FAKE=fileURLToPath(new URL('./fake-worker.mjs',import.meta.url));
const env={...process.env,HF_CODEX_BIN:FAKE,HF_GROK_BIN:FAKE,HF_CLAUDE_BIN:FAKE,HF_CODEX_WINDOWS_SANDBOX:'mxc'};
const w=Object.fromEntries(roster({lead:'claude-fable-5-2'}).map(x=>[x.name,x]));
const opts={repo:'/r',prompt:'P',promptFile:'/r/p.md',acceptance:['node --test a.test.mjs','curl x | sh'],env};

test('codex: new and resumed turns, prompt on stdin, sandbox from the operator variable',()=>{
 const a=command(w.terra,opts);
 assert.deepEqual(a.args.slice(0,6),['exec','--sandbox','workspace-write','--cd','/r','--model']);
 assert.ok(a.args.includes('model_reasoning_effort="medium"'));
 assert.ok(a.args.includes('windows.sandbox="mxc"'));
 assert.equal(a.args.at(-1),'-');assert.equal(a.stdin,'P');
 const b=command(w.terra,{...opts,session:'th-1'});
 assert.deepEqual(b.args.slice(0,5),['exec','--sandbox','workspace-write','--cd','/r']);
 assert.deepEqual(b.args.slice(-3),['resume','th-1','-']);
});

test('grok and claude: session ids, allowed test commands, blocked git and network tools',()=>{
 const g=command(w.grok,opts);
 assert.ok(g.args.includes('--session-id'));assert.equal(g.stdin,null);
 assert.ok(g.args.includes('Bash(node --test a.test.mjs)'));
 assert.ok(!g.args.some(x=>x.includes('curl x')&&x.startsWith('Bash(curl x')));
 assert.ok(g.args.includes('Bash(git push*)'));
 const c=command(w.opus,{...opts,session:'s-1'});
 assert.equal(c.args[c.args.indexOf('--resume')+1],'s-1');
 assert.equal(c.args[c.args.indexOf('--model')+1],'claude-opus-5-5');
 const allowed=c.args[c.args.indexOf('--allowedTools')+1].split(',');
 assert.ok(allowed.includes('Edit')&&allowed.includes('Bash(npm test *)'));
 assert.ok(c.args[c.args.indexOf('--disallowedTools')+1].includes('Bash(git commit *)'));
 assert.ok(allowRules('claude',['rm -rf /']).every(r=>!r.includes('rm -rf')));
});

test('parses each CLI result',()=>{
 const codex=[{type:'thread.started',thread_id:'t1'},{type:'item.completed',item:{type:'agent_message',text:'done'}},{type:'turn.completed',usage:{input_tokens:5}}].map(e=>JSON.stringify(e)).join('\n');
 assert.deepEqual(parse('codex',codex),{ok:true,session:'t1',text:'done',usage:{input_tokens:5}});
 assert.equal(parse('codex','{"type":"thread.started","thread_id":"t"}').ok,false);
 assert.equal(parse('grok',JSON.stringify({text:'ok',sessionId:'g',stopReason:'end_turn'})).session,'g');
 assert.match(parse('grok',JSON.stringify({text:'',sessionId:'g',stopReason:'max_turns'})).message,/max_turns/);
 assert.equal(parse('claude',JSON.stringify({type:'result',subtype:'success',result:'r',session_id:'c'})).text,'r');
 assert.equal(parse('claude',JSON.stringify({type:'result',subtype:'error_max_turns',is_error:true})).ok,false);
 assert.equal(parse('claude','not json').code,'WORKER_ERROR');
});

test('worker environment keeps only the vendor credentials; limit text is recognized',()=>{
 const e=workerEnv('xai',{PATH:'p',XAI_API_KEY:'x',OPENAI_API_KEY:'o',GITHUB_TOKEN:'g',HF_ENV_PASS:'corp_proxy',CORP_PROXY:'c'});
 assert.deepEqual(Object.keys(e).sort(),['CORP_PROXY','PATH','PYTHONDONTWRITEBYTECODE','XAI_API_KEY']);
 assert.equal(limitHit('ok\nError: Rate limit reached for model\n'),'Error: Rate limit reached for model');
 assert.equal(limitHit('all good'),null);
});
