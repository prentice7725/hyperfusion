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
export const REGRESSION_MAX_FILES=300;
const SAFE_FILE=/^[A-Za-z0-9_][A-Za-z0-9_.\/-]*$/;
const JS=/\.[cm]?js$/;
const IMPORT=/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"](\.{1,2}\/[^'"]+)['"]/g;
const FAILED=/^(?: {4})?not ok \d+ - (.+)$/gm,PASSED=/^(?: {4})?ok \d+ - (.+)$/gm;

export const defaultConcurrency=()=>Math.max(1,Math.min(4,os.availableParallelism()-1));

// 정적 ES import 그래프에서 바뀐 파일에 닿는 시험. files는 경로→내용(Buffer 또는 문자열) Map이다.
export function affectedTests(files,changed,isTest=f=>/^tests\/[^/]+\.test\.mjs$/.test(f)) {
 const deps=new Map();
 const resolve=(from,spec)=>path.posix.normalize(path.posix.join(path.posix.dirname(from),spec));
 for(const [file,body] of files)if(JS.test(file))deps.set(file,[...body.toString('utf8').matchAll(IMPORT)].map(m=>resolve(file,m[1])));
 const hit=new Set(changed),memo=new Map();
 const reaches=(file,seen=new Set())=>{
  if(memo.has(file))return memo.get(file);
  if(hit.has(file))return true;
  if(seen.has(file))return false;
  seen.add(file);
  const r=(deps.get(file)??[]).some(d=>reaches(d,seen));
  memo.set(file,r);return r;
 };
 return [...files.keys()].filter(f=>isTest(f)&&reaches(f)).sort();
}

// brief.regression_tests: {files:[glob…], command:"… {file} …", concurrency?, file_timeout_ms?, timeout_ms?}
export function checkRegressionTests(v) {
 if(v===undefined)return true;
 if(!v||typeof v!=='object'||Array.isArray(v))return false;
 if(!Object.keys(v).every(k=>['files','command','concurrency','file_timeout_ms','timeout_ms'].includes(k)))return false;
 const globs=v.files;
 if(!Array.isArray(globs)||!globs.length||globs.length>5||!globs.every(g=>typeof g==='string'&&g.trim()&&g.length<=200&&!g.startsWith('/')&&!g.includes('\\')&&!g.split('/').includes('..')))return false;
 if(typeof v.command!=='string'||v.command.length>500||/[\r\n\0]/.test(v.command)||v.command.split('{file}').length!==2)return false;
 const int=(x,lo,hi)=>x===undefined||(Number.isSafeInteger(x)&&x>=lo&&x<=hi);
 return int(v.concurrency,1,8)&&int(v.file_timeout_ms,1000,600000)&&int(v.timeout_ms,60000,3600000);
}

const gitLines=(root,args)=>execFileSync('git',['-c','core.quotepath=false','-C',root,...args],{encoding:'utf8',maxBuffer:64*1024*1024,stdio:['ignore','pipe','pipe']}).split('\0').filter(Boolean);

// 돌릴 시험 파일. 수용 명령에 이름이 나온 파일은 이미 돌았으니 뺀다. JS 시험은 바뀐 파일에 닿을 때만, 그 밖의 시험은 모두 넣는다.
export function selectRegressionTests(root,spec,{changed,acceptanceCommands=[]}) {
 const tracked=gitLines(root,['ls-files','-z','--cached','--others','--exclude-standard']).filter(f=>fs.existsSync(path.join(root,...f.split('/'))));
 const match=spec.files.map(globRegex);
 const excluded=f=>acceptanceCommands.some(cmd=>cmd.includes(f));
 const candidates=tracked.filter(f=>match.some(re=>re.test(f))&&!excluded(f));
 const unsafe=candidates.filter(f=>!SAFE_FILE.test(f));
 const safe=candidates.filter(f=>SAFE_FILE.test(f));
 const js=safe.filter(f=>JS.test(f)),other=safe.filter(f=>!JS.test(f));
 let selected=other;
 if(js.length){
  const files=new Map(tracked.filter(f=>JS.test(f)).map(f=>[f,fs.readFileSync(path.join(root,...f.split('/')))]));
  const jsSet=new Set(js);
  selected=[...affectedTests(files,changed,f=>jsSet.has(f)),...other];
 }
 selected=[...new Set(selected)].sort();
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
async function pool(items,limit,fn) {
 const out=[];let next=0;
 await Promise.all(Array.from({length:Math.min(limit,items.length)},async()=>{while(next<items.length){const i=next++;out[i]=await fn(items[i]);}}));
 return out;
}
const serial=(items,fn)=>pool(items,1,fn);

// 실패를 회귀·원래 실패·흔들림으로 나눈다. 시험 이름이 보이면 이름으로, 안 보이면 파일 단위로 비교한다.
export function classify(final,base) {
 if(!base)return {regression:true,newly_failing:final.failed.slice(0,20),baseline:'unavailable'};
 if(base.ok)return {regression:true,newly_failing:final.failed.slice(0,20),baseline:'pass'};
 const before=new Set(base.passed);
 const newly=final.failed.filter(name=>before.has(name));
 return {regression:newly.length>0,newly_failing:newly.slice(0,20),baseline:'fail'};
}

export async function runRegression({root,files,command,concurrency=defaultConcurrency(),file_timeout_ms=REGRESSION_FILE_TIMEOUT_MS,base_rev='HEAD'}) {
 const started=Date.now();
 const first=await pool(files,concurrency,f=>runFile(root,command,f,file_timeout_ms));
 const failedFirst=first.filter(r=>!r.ok).map(r=>r.file);
 const retried=await serial(failedFirst,f=>runFile(root,command,f,file_timeout_ms));
 const still=retried.filter(r=>!r.ok);
 const flaky=retried.filter(r=>r.ok).map(r=>r.file);
 let baseRuns=new Map(),base_error=null;
 if(still.length){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hf-regression-base-'));
  try{
   for(const [file,body] of treeFiles(root,base_rev)){const out=path.join(dir,...file.split('/'));fs.mkdirSync(path.dirname(out),{recursive:true});fs.writeFileSync(out,body);}
   const runs=await serial(still.map(r=>r.file),f=>fs.existsSync(path.join(dir,...f.split('/')))?runFile(dir,command,f,file_timeout_ms):Promise.resolve(null));
   runs.forEach((r,i)=>{if(r)baseRuns.set(still[i].file,r);});
  }catch(e){base_error=String(e.message??e).slice(0,300);}
  finally{try{fs.rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:500});}catch{}}
 }
 const failures=still.map(r=>{
  const base=baseRuns.get(r.file)??null;
  return {file:r.file,exit_code:r.exit_code,timed_out:r.timed_out,failed:r.failed.slice(0,20),excerpt:r.excerpt,...classify(r,base)};
 });
 const regressions=failures.filter(f=>f.regression);
 return {status:regressions.length?'fail':'pass',files:files.length,concurrency,duration_ms:Date.now()-started,
  passed_first:first.filter(r=>r.ok).length,flaky,pre_existing:failures.filter(f=>!f.regression).map(f=>({file:f.file,failed:f.failed})),
  regressions,base_rev,...(base_error?{base_error}:{})};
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
