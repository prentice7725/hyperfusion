// 회귀 검사(regression_tests). VERIFY 직전에 컨트롤러가 바뀐 파일에 닿는 기존 시험을 돌린다.
// 2026-12-10 large L02: #153 뒤로 일꾼은 전체 스위트를 돌리지 않고(나머지는 CI 몫), 벤치마크에는 CI가 없어
// tests/autopilot.test.mjs와 tests/preserve.test.mjs가 깨진 채로 CLOSE됐다. 이 검사는 리드 토큰 없이 그 구멍을 막는다.
//
// 명령은 리드가 쓴 brief에서만 온다(수용 명령과 같은 규칙). 파일 경로는 git이 아는 저장소 안 경로 중 셸 메타문자가 없는 것만 넣는다.
// 실행 순서: 영향받는 시험 파일을 병렬로 돌리고 → 실패한 파일만 하나씩 다시 돌리고 → 그래도 실패하면 HEAD의 추적 파일 사본에서 돌려
// 시작할 때도 실패하던 시험을 가린다. 시작 때 통과하던 시험이 지금 실패할 때만 회귀다.
// 병렬 실행은 프로세스 트리를 검사하는 시험끼리 서로 오염시킬 수 있다(run-tests.mjs). 그래서 병렬 실패는 증거로 쓰지 않고 순차 재실행만 쓴다.
// 이 러너 전체는 수용 실행기(acceptance-runner.mjs) 아래 한 명령으로 돌아, 종료 증명과 트리 불변 검사를 수용 명령과 똑같이 받는다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn,execFileSync} from 'node:child_process';
import {isMain,isWin,killTree} from './platform.mjs';
import {failureExcerpt} from './output-excerpt.mjs';
import {globRegex} from './acceptance.mjs';
import {treeFiles} from './benchmark-fixtures.mjs';

export const REGRESSION_TIMEOUT_MS=45*60*1000;
export const REGRESSION_FILE_TIMEOUT_MS=5*60*1000;
// 첫 실행에서 새 파일을 시작하는 시간 예산. 넘기면 남은 파일은 돌리지 않고(not_run) 돌린 만큼의 결과를 낸다.
// 2026-12-11 large L01(main 3b6ef2e): fusion-state.mjs가 바뀌면 import 그래프가 시험 63개 중 57개에 닿아, 리뷰 전 검사 네 번이
// 모두 45분 전체 시한에 걸려 결과 없이 끝났고(3시간 중 약 2시간 30분), 강제 종료가 남긴 프로세스가 두 라운드를 RECOVERY로 보냈다.
export const REGRESSION_BUDGET_MS=10*60*1000;
export const REGRESSION_MAX_FILES=300;
const SAFE_FILE=/^[A-Za-z0-9_][A-Za-z0-9_.\/-]*$/;
const JS=/\.[cm]?js$/;
const IMPORT=/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"](\.{1,2}\/[^'"]+)['"]/g;
const FAILED=/^(?: {4})?not ok \d+ - (.+)$/gm,PASSED=/^(?: {4})?ok \d+ - (.+)$/gm;

export const defaultConcurrency=()=>Math.max(1,Math.min(4,os.availableParallelism()-1));

const TEST_FILE=f=>/^tests\/[^/]+\.test\.mjs$/.test(f);
// 정적 ES import를 거꾸로 따라간, 바뀐 파일에서 각 파일까지의 거리(0은 바뀐 파일 자신). files는 경로→내용(Buffer 또는 문자열) Map이다.
export function importDistances(files,changed) {
 const users=new Map();
 const resolve=(from,spec)=>path.posix.normalize(path.posix.join(path.posix.dirname(from),spec));
 for(const [file,body] of files)if(JS.test(file))for(const m of body.toString('utf8').matchAll(IMPORT)){
  const dep=resolve(file,m[1]);
  if(!users.has(dep))users.set(dep,[]);
  users.get(dep).push(file);
 }
 const dist=new Map(changed.map(f=>[f,0])),queue=[...changed];
 for(let i=0;i<queue.length;i++)for(const user of users.get(queue[i])??[])if(!dist.has(user)){dist.set(user,dist.get(queue[i])+1);queue.push(user);}
 return dist;
}
// 정적 ES import 그래프에서 바뀐 파일에 닿는 시험(이름순).
export function affectedTests(files,changed,isTest=TEST_FILE) {
 const dist=importDistances(files,changed);
 return [...files.keys()].filter(f=>isTest(f)&&dist.has(f)).sort();
}
// 같은 시험을 가까운 것부터: 바뀐 모듈과 이름이 같은 시험(scripts/x.mjs ↔ tests/x.test.mjs), 그다음 import 거리, 그다음 이름순.
// 시간 예산 안에서 바뀐 코드를 직접 다루는 시험이 먼저 돌게 한다.
const stem=f=>path.posix.basename(f).replace(/(?:\.test)?\.[cm]?js$/,'');
export function rankAffectedTests(files,changed,isTest=TEST_FILE) {
 const dist=importDistances(files,changed),named=new Set(changed.filter(f=>JS.test(f)).map(stem));
 const rank=f=>named.has(stem(f))?0:1;
 return [...files.keys()].filter(f=>isTest(f)&&dist.has(f)).sort((a,b)=>rank(a)-rank(b)||dist.get(a)-dist.get(b)||(a<b?-1:a>b?1:0));
}

// brief.regression_tests: {files:[glob…], command:"… {file} …", concurrency?, file_timeout_ms?, budget_ms?, timeout_ms?}
export function checkRegressionTests(v) {
 if(v===undefined)return true;
 if(!v||typeof v!=='object'||Array.isArray(v))return false;
 if(!Object.keys(v).every(k=>['files','command','concurrency','file_timeout_ms','budget_ms','timeout_ms'].includes(k)))return false;
 const globs=v.files;
 if(!Array.isArray(globs)||!globs.length||globs.length>5||!globs.every(g=>typeof g==='string'&&g.trim()&&g.length<=200&&!g.startsWith('/')&&!g.includes('\\')&&!g.split('/').includes('..')))return false;
 if(typeof v.command!=='string'||v.command.length>500||/[\r\n\0]/.test(v.command)||v.command.split('{file}').length!==2)return false;
 const int=(x,lo,hi)=>x===undefined||(Number.isSafeInteger(x)&&x>=lo&&x<=hi);
 return int(v.concurrency,1,8)&&int(v.file_timeout_ms,1000,600000)&&int(v.budget_ms,60000,3600000)&&int(v.timeout_ms,60000,3600000);
}

const gitLines=(root,args)=>execFileSync('git',['-c','core.quotepath=false','-C',root,...args],{encoding:'utf8',maxBuffer:64*1024*1024,stdio:['ignore','pipe','pipe']}).split('\0').filter(Boolean);

// 돌릴 시험 파일을 돌릴 순서대로. 수용 명령에 이름이 나온 파일은 이미 돌았으니 뺀다. JS 시험은 바뀐 파일에 닿을 때만 가까운 것부터,
// 그 밖의 시험은 모두 그 뒤에 넣는다.
export function selectRegressionTests(root,spec,{changed,acceptanceCommands=[]}) {
 const tracked=gitLines(root,['ls-files','-z','--cached','--others','--exclude-standard']).filter(f=>fs.existsSync(path.join(root,...f.split('/'))));
 const match=spec.files.map(globRegex);
 const excluded=f=>acceptanceCommands.some(cmd=>cmd.includes(f));
 const candidates=tracked.filter(f=>match.some(re=>re.test(f))&&!excluded(f));
 const unsafe=candidates.filter(f=>!SAFE_FILE.test(f));
 const safe=candidates.filter(f=>SAFE_FILE.test(f));
 const js=safe.filter(f=>JS.test(f)),other=safe.filter(f=>!JS.test(f));
 let selected=[...other].sort();
 if(js.length){
  const files=new Map(tracked.filter(f=>JS.test(f)).map(f=>[f,fs.readFileSync(path.join(root,...f.split('/')))]));
  const jsSet=new Set(js);
  selected=[...rankAffectedTests(files,changed,f=>jsSet.has(f)),...selected];
 }
 selected=[...new Set(selected)];
 return {files:selected.slice(0,REGRESSION_MAX_FILES),candidates:candidates.length,unsafe,truncated:Math.max(0,selected.length-REGRESSION_MAX_FILES)};
}

function runFile(cwd,command,file,timeout) {
 const {NODE_TEST_CONTEXT,...env}=process.env;
 const started=Date.now();
 return new Promise(resolve=>{
  const child=spawn(command.replace('{file}',file),{cwd,env,shell:true,windowsHide:true,detached:!isWin,stdio:['ignore','pipe','pipe']});
  let out='',alive=true,timed_out=false;
  const add=d=>{if(out.length<4*1024*1024)out+=d;};
  child.stdout.on('data',add);child.stderr.on('data',add);
  const timer=setTimeout(()=>{timed_out=true;killTree(child,{force:true,alive});},timeout);
  const done=(exit_code)=>{
   alive=false;clearTimeout(timer);
   child.stdout.destroy();child.stderr.destroy();
   const failed=[...out.matchAll(FAILED)].map(m=>m[1].trim());
   const passed=[...out.matchAll(PASSED)].map(m=>m[1].trim().replace(/ # SKIP.*$/,''));
   const ok=exit_code===0&&!timed_out;
   resolve({file,ok,exit_code,timed_out,duration_ms:Date.now()-started,failed,passed,
    ...(ok?{}:{excerpt:failureExcerpt(out,1500)?.text??out.slice(-1500)})});
  };
  child.once('error',()=>done(null));
  child.once('exit',code=>done(code));
 });
}
// deadline이 지나면 새 항목을 시작하지 않는다(시작 못 한 자리는 undefined). 일꾼마다 첫 항목은 시한과 상관없이 돌린다.
async function pool(items,limit,fn,deadline=Infinity) {
 const out=[];let next=0;
 await Promise.all(Array.from({length:Math.min(limit,items.length)},async()=>{let first=true;while(next<items.length&&(first||Date.now()<deadline)){first=false;const i=next++;out[i]=await fn(items[i]);}}));
 return out;
}
const serial=(items,fn,deadline)=>pool(items,1,fn,deadline);

// 실패를 회귀·원래 실패·흔들림으로 나눈다. 시험 이름이 보이면 이름으로, 안 보이면 파일 단위로 비교한다.
export function classify(final,base) {
 if(!base)return {regression:true,newly_failing:final.failed.slice(0,20),baseline:'unavailable'};
 if(base.ok)return {regression:true,newly_failing:final.failed.slice(0,20),baseline:'pass'};
 const before=new Set(base.passed);
 const newly=final.failed.filter(name=>before.has(name));
 return {regression:newly.length>0,newly_failing:newly.slice(0,20),baseline:'fail'};
}

// budget_ms: 첫 실행에서 새 파일을 시작하는 시한. 실패 재실행과 HEAD 비교는 그 두 배까지만 시작한다. 시한 때문에 못 돌린 파일은
// not_run, 확인하지 못한 실패는 unconfirmed로 남기고 회귀로 세지 않는다(나머지는 CI 몫). 둘 중 하나라도 있으면 coverage는 partial이다.
// 2026-12-14 large L02(82ea82c): 예산 10분에 검사는 29분 걸렸다. 시한은 새 실행의 시작만 막았고, 하나씩 도는 단계의 첫 항목은 시한 뒤에도
// 5분 제한을 다 썼다. 또 시험 20개에 5분이 넘는 adaptive-review.test.mjs가 첫 실행·재실행·HEAD 비교에서 모두 시간 초과로 끝나
// 약 15분을 쓰고도 실패한 시험 이름 없이 "원래 실패"로만 남았다. 그래서:
// - 재실행과 HEAD 비교는 하드 끝(시작 + 2×budget_ms + file_timeout_ms)에서 끊고, 끊긴 실행은 확인하지 못한 것(unconfirmed)으로 센다.
//   첫 실패 하나는 시한 뒤에도 확인하는 보장(pool의 첫 항목)은 남긴다. 그래야 무거운 첫 실행 뒤에도 회귀가 하나는 잡힌다.
// - 재실행도 실패한 시험 이름 없이 시간 초과로 끝난 파일은 HEAD 비교를 하지 않고 timed_out·unconfirmed로 남긴다.
// - 실행마다 단계·시간·시간 초과를 runs에 남긴다. 느린 파일을 기록에서 알아볼 수 있게 한다.
export async function runRegression({root,files,command,concurrency=defaultConcurrency(),file_timeout_ms=REGRESSION_FILE_TIMEOUT_MS,budget_ms=REGRESSION_BUDGET_MS,base_rev='HEAD'}) {
 const started=Date.now(),confirmBy=started+2*budget_ms,hardEnd=confirmBy+file_timeout_ms;
 const runs=[];
 const note=(stage,r,cut=false)=>{runs.push({file:r.file,stage,ok:r.ok,timed_out:r.timed_out,...(cut?{cut:true}:{}),duration_ms:r.duration_ms,passed:r.passed.length,failed:r.failed.length});return r;};
 // 확인 단계의 실행: 하드 끝까지 남은 시간만 준다. 남은 시간이 없거나 그 시간에 끊기면 undefined(시작하지 못한 것과 같다).
 const confirm=async(stage,dir,f)=>{
  const left=hardEnd-Date.now();
  if(left<=0)return undefined;
  const capped=left<file_timeout_ms,r=await runFile(dir,command,f,capped?left:file_timeout_ms);
  const cut=capped&&r.timed_out;
  note(stage,r,cut);
  return cut?undefined:r;
 };
 const first=await pool(files,concurrency,async f=>note('first',await runFile(root,command,f,file_timeout_ms)),started+budget_ms);
 const not_run=files.filter((f,i)=>!first[i]);
 const ran=first.filter(Boolean);
 const failedFirst=ran.filter(r=>!r.ok).map(r=>r.file);
 const retriedAll=await serial(failedFirst,f=>confirm('retry',root,f),confirmBy);
 const unconfirmed=failedFirst.filter((f,i)=>!retriedAll[i]);
 const retried=retriedAll.filter(Boolean);
 const failedAgain=retried.filter(r=>!r.ok);
 const flaky=retried.filter(r=>r.ok).map(r=>r.file);
 // 이름 없는 시간 초과는 HEAD와 견줄 것이 없다(classify가 회귀로 셀 시험 이름이 없다). 그 비교에 제한 시간 하나를 더 쓰지 않는다.
 const timed_out=failedAgain.filter(r=>r.timed_out&&!r.failed.length).map(r=>r.file);
 unconfirmed.push(...timed_out);
 const still=failedAgain.filter(r=>!timed_out.includes(r.file));
 let baseRuns=new Map(),base_error=null,compared=still;
 if(still.length){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hf-regression-base-'));
  try{
   for(const [file,body] of treeFiles(root,base_rev)){const out=path.join(dir,...file.split('/'));fs.mkdirSync(path.dirname(out),{recursive:true});fs.writeFileSync(out,body);}
   const baseAll=await serial(still.map(r=>r.file),f=>fs.existsSync(path.join(dir,...f.split('/')))?confirm('base',dir,f):Promise.resolve(null),confirmBy);
   baseAll.forEach((r,i)=>{if(r)baseRuns.set(still[i].file,r);});
   compared=still.filter((r,i)=>baseAll[i]!==undefined);
   unconfirmed.push(...still.filter((r,i)=>baseAll[i]===undefined).map(r=>r.file));
  }catch(e){base_error=String(e.message??e).slice(0,300);}
  finally{try{fs.rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:500});}catch{}}
 }
 const failures=compared.map(r=>{
  const base=baseRuns.get(r.file)??null;
  return {file:r.file,exit_code:r.exit_code,timed_out:r.timed_out,failed:r.failed.slice(0,20),excerpt:r.excerpt,...classify(r,base)};
 });
 const regressions=failures.filter(f=>f.regression);
 return {status:regressions.length?'fail':'pass',files:files.length,concurrency,budget_ms,duration_ms:Date.now()-started,
  hard_limit_ms:hardEnd-started,
  coverage:not_run.length||unconfirmed.length?'partial':'full',ran:ran.length,not_run_count:not_run.length,not_run:not_run.slice(0,200),unconfirmed,timed_out,
  passed_first:ran.filter(r=>r.ok).length,flaky,pre_existing:failures.filter(f=>!f.regression).map(f=>({file:f.file,failed:f.failed})),
  regressions,base_rev,runs,...(base_error?{base_error}:{})};
}

// 컨트롤러가 일꾼에게 돌려보낼 기계 피드백과 막힌 기준.
export function regressionFeedback(record) {
 return (record.regressions??[]).slice(0,8).map(r=>`Regression: ${r.file} passed before this task and fails now${r.newly_failing?.length?` (${r.newly_failing.slice(0,5).join('; ')})`:''}. Run it with: ${record.command.replace('{file}',r.file)}. Output: ${(r.excerpt??'').slice(0,900)}. Fix the implementation; do not edit the test unless the brief changes the behavior it checks, and say so in summary if it does.`);
}
export const regressionCriteria=record=>(record.regressions??[]).map(r=>`Regression: ${r.file}`);

if(isMain(import.meta.url)){
 try{
  const input=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
  const record=await runRegression(input);
  fs.writeFileSync(input.out,JSON.stringify(record));
 }catch(e){console.error(e.message);process.exitCode=1;}
}
