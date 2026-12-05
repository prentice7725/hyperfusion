import fs from 'node:fs';
import path from 'node:path';
import {config,selectExecutor,EXECUTORS,CAP,automaticImplementer} from './executor-config.mjs';
import {adapter} from './adapters/index.mjs';
import {repo,git,read,atomic,riskyGitConfig,agentCustomizations} from './artifact.mjs';
import {controlRoot,controlPath,isLegacy,ensureControl} from './control-dir.mjs';
import {workspaceOf} from './memory-policy.mjs';
import {stats as memoryStats,bindingStatus} from './memory-store.mjs';
import {repoId} from './control-dir.mjs';
import {status as projectStatus} from './project.mjs';
import {errorRecord} from './cli.mjs';
import {SCHEMA_VERSION} from './versions.mjs';
import {smoke} from './smoke.mjs';
import {installationRoster,recommendPreset} from './installation.mjs';
import {hookObservation} from './hook-observation.mjs';
import {teamFilePath,loadTeam,draftTeam,writeTeam,teamDrift,teamExpiry} from './team-file.mjs';
import {pacingDir,lastRun,suspension,clearSuspension} from './worker-pacing.mjs';
import {MEMBERS} from './member-registry.mjs';

// 실행 전 점검. 일꾼 CLI는 모두 프로브해서 교체 가능한 인력을 미리 파악한다.
const checks=[];
const probeEvidence={};
const probeMember=name=>{
 if(probeEvidence[name]){
  if(probeEvidence[name].error)throw Error(probeEvidence[name].error);
  return probeEvidence[name];
 }
 // 실행 전 점검(Codex의 Windows 샌드박스 등)도 같이 본다. 실패하면 이 일꾼은 사용 불가로 보고된다.
 try{const p=adapter(name).probe((c??base)?.executors?.[name]??{});const sandbox=adapter(name).preflight?.({root:process.argv[2]??process.cwd()});if(sandbox)p.sandbox=sandbox;probeEvidence[name]={...p,help:p.help};return p;}
 catch(e){probeEvidence[name]={error:e.message,...e.probe};throw e;}
};
const check=(name,fn)=>{try{checks.push({name,ok:true,detail:fn()});}catch(e){checks.push({name,ok:false,detail:e.message,error:errorRecord(e)});}};
check('node',()=>{if(Number(process.versions.node.split('.')[0])<24)throw Error('Node 24+ required');return process.version;});
// 옵션: --executor NAME, --smoke[=NAME,NAME] (설치된 일꾼에게 작은 작업을 실제로 시킨다. 비용이 든다)
//       --write-team [--force] (설치된 CLI로 이 컴퓨터의 팀 파일 초안을 쓴다. 이미 있으면 --force가 있어야 바꾼다)
//       --clear-suspension CLI (계정 정지 기록을 지운다. 계정이 복구된 것을 확인한 운영자만 쓴다. 예: agy)
const argv=process.argv.slice(3),flags=[];let smokeWanted=null,writeTeamWanted=false,force=false,clearWanted=null;
for(let i=0;i<argv.length;i++){const a=argv[i];if(a==='--smoke')smokeWanted='installed';else if(a.startsWith('--smoke='))smokeWanted=a.slice(8).split(',').filter(Boolean);else if(a==='--write-team')writeTeamWanted=true;else if(a==='--force')force=true;else if(a==='--clear-suspension')clearWanted=argv[++i]??'';else flags.push(a);}
const CLIS=[...new Set(Object.values(MEMBERS).map(m=>m.binary).filter(Boolean))];
// 정지 기록을 지우는 것은 다른 점검보다 먼저 한다. 지운 뒤의 probe가 그 CLI를 다시 본다.
if(clearWanted!==null)check('clear-suspension',()=>{
 if(!CLIS.includes(clearWanted))throw Error(`--clear-suspension takes a CLI name: ${CLIS.join(', ')}`);
 return clearSuspension(clearWanted)?`${clearWanted} suspension record cleared; it can be launched again`:`no suspension record for ${clearWanted}`;
});
let selected,c,base;
// 팀 파일을 뺀 설정. 팀 파일이 잘못돼도 초안을 다시 쓸 수 있고, 초안이 모든 일꾼을 보게 한다.
try{base=config(process.argv[2]??process.cwd(),{teamFile:null});}catch{}
check('executor',()=>{c=config(process.argv[2]??process.cwd());if(flags.length&&(flags.length!==2||flags[0]!=='--executor'))throw Error('Use --executor NAME');selected=selectExecutor(c,flags[1]);return selected==='auto'?'auto (router picks per task)':selected;});
const bench=[];
for(const name of c?.external.available??[]){
 const entry=()=>probeMember(name);
 if(name===selected)check(name+'-cli',entry);
 else{try{bench.push({name,ok:true,detail:entry()});}catch(e){bench.push({name,ok:false,detail:e.message,error:errorRecord(e)});}}
}
// auto면 한 명이라도 설치돼 있으면 통과. 명시 지정이면 그 일꾼이 반드시 있어야 한다.
if(selected==='auto')check('workers',()=>{const ok=bench.filter(b=>b.ok&&automaticImplementer(c,b.name)).map(b=>b.name);if(!ok.length)throw Error('ADAPTER_UNAVAILABLE: no eligible automatic worker CLI installed');return ok.join(', ');});
const warnings=[];
let root;
check('repository',()=>{root=repo(process.argv[2]??process.cwd());git(root,['rev-parse','HEAD']);return root;});
if(root){
 check('worktree',()=>{if(git(root,['ls-files','--stage']).split('\n').some(x=>x.startsWith('160000')))throw Error('Submodules are not supported');return 'ordinary git worktree';});
 // 제어 파일은 작업 폴더 밖에 둔다(일꾼의 편집 도구가 닿지 않게). 예전 .fusion이 남아 있으면 이전하라고 알린다.
 check('control-dir',()=>{
  const d=controlRoot(root);
  if(fs.existsSync(d)&&fs.lstatSync(d).isSymbolicLink())throw Error('control directory is a symlink: '+d);
  if(isLegacy(root))throw Error(`LEGACY_CONTROL_DIR: records are inside the workspace (${d}), where workers can edit them. Run: node fusion-state.mjs migrate ${root}`);
  return d+' (outside the workspace; cooperative locking only)';
 });
 // 저장소 설정에 실행 가능한 항목(훅, fsmonitor, filter, 외부 diff)이 있으면 알린다. 막지는 않는다(husky 같은 정상 사용이 있다).
 try{const risky=riskyGitConfig(root);if(risky.length)warnings.push('git config can run commands (verify they are yours): '+risky.join('; '));}catch(e){warnings.push('git config scan failed: '+e.message);}
 // agy는 저장소의 .agents/hooks.json과 skills를 라운드마다 읽어 실행한다. 막지는 않는다(스냅샷이 라운드 중 변경을 잡는다).
 try{const agents=agentCustomizations(root);if(agents.length)warnings.push('Antigravity (agy) runs these repository hooks/skills during its rounds (verify they are yours): '+agents.join(', '));}catch{}
 // 중단 흔적이 있으면 무엇이 남았는지와 다음 명령까지 보여 준다. 잠금은 절대 자동으로 지우지 않는다.
 check('recovery',()=>{
  const lock=f=>controlPath(root,'locks',f),sf=controlPath(root,'state.json');
  const s=fs.existsSync(sf)?read(sf):null,problems=[];
  if(fs.existsSync(lock('control.lock')))problems.push('control.lock (controller crashed mid-command)');
  if(fs.existsSync(lock('writer.json'))){const w=read(lock('writer.json'));problems.push(`writer.json owner=${w.owner} task=${w.task_id} round=${w.round} since=${w.created_at}`);}
  if(s&&['EXECUTING','RECOVERY_REQUIRED'].includes(s.phase))problems.push('phase '+s.phase);
  if(!problems.length)return 'no interrupted mutation';
  const legacy=s&&s.schema_version!==SCHEMA_VERSION;
  throw Error('RECOVERY_REQUIRED: '+problems.join('; ')+(s?` | state task=${s.task_id} schema=${s.schema_version} phase=${s.phase}`:' | no state.json')
   +' | next: confirm no worker/controller process is running, then '+(legacy?'archive (state from another branch/version)':'recover')+' with the writer token; see references/recovery-protocol.md');
 });
}
// 리뷰 위임이 켜져 있으면 리뷰어(구현 일꾼이 아닌 Codex 포함)도 점검한다. 최소 한 명은 있어야 한다.
let reviewers=null;
if(c?.review.by==='delegate'){
 reviewers=c.review.reviewers.map(name=>{const b=bench.find(x=>x.name===name);if(b)return {name,ok:b.ok,detail:b.detail};if(name===selected)return {name,ok:true};try{return {name,ok:true,detail:adapter(name).probe(c.executors[name]??{})};}catch(e){return {name,ok:false,detail:e.message};}});
 check('reviewers',()=>{const ok=reviewers.filter(r=>r.ok).map(r=>r.name);if(!ok.length)throw Error('review.by is delegate but no reviewer CLI is installed');return ok.join(', ');});
}
// 기억 계층은 선택 사항이라 실패해도 전체 점검을 막지 않는다.
const hook_observation=root?hookObservation(root):null;
if(hook_observation?.warning)warnings.push(hook_observation.warning);
let memory=null;
try{const w=c?workspaceOf(c):null;if(w){memory={...memoryStats(w),binding:root?bindingStatus(w,repoId(root)):'unknown'};if(memory.binding==='foreign'||memory.binding==='unclaimed')warnings.push(`memory workspace "${w}" is ${memory.binding==='foreign'?'bound to other repositories':'not bound to any repository'}; memory commands will refuse until the user approves: node memory.mjs bind REPO`);}}catch(e){memory={error:e.message};}
let project=null;
try{if(root)project=projectStatus(root);}catch(e){project={error:e.message};}
const installation=base?installationRoster(base,probeMember):[];
const recommended_preset=base?recommendPreset(installation):null;
// 팀 파일: 있으면 실제 설치와 비교하고, --write-team이면 설치된 CLI로 초안을 쓴다.
const teamFile=teamFilePath();
let team={file:teamFile,exists:!!teamFile&&fs.existsSync(teamFile),applied:c?.team??null};
if(team.exists){
 try{const t=loadTeam(teamFile);team.drift=teamDrift(t,installation);
  // 기한(until)이 지났거나 곧 지나는 일꾼. 지난 일꾼은 이미 꺼진 것처럼 다뤄진다. 구성은 team.mjs로 다시 정한다.
  const expiry=teamExpiry(t);team.expired=expiry.expired;team.expiring=expiry.expiring;
  if(expiry.expired.length)warnings.push(`team file members past their until date are no longer used: ${expiry.expired.map(e=>`${e.member} (${e.until})`).join(', ')}; rerun the team interview (team.mjs detect)`);
  if(expiry.expiring.length)warnings.push(`team file members reach their until date within a week: ${expiry.expiring.map(e=>`${e.member} (${e.until})`).join(', ')}`);
  if(team.drift.enabled_not_installed.length)warnings.push(`team file enables workers that are not installed or failed their probe: ${team.drift.enabled_not_installed.join(', ')}; edit ${teamFile} or install them`);
  // 약관 정지 보고가 있는 agy는 간격을 두기를 권한다(references/worker-pacing.md). 실패로 치지는 않는다.
  if(t.members.antigravity?.enabled&&t.members.antigravity.min_interval_s===undefined)warnings.push(`antigravity is enabled without min_interval_s in ${teamFile}; Google has suspended accounts after scripted agy use, consider "seats": ["implement"] and "min_interval_s": 300 (references/worker-pacing.md)`);
 }catch(e){team.error=e.message;}
}
// 호출 조절 기록: CLI별 마지막 실행과 계정 정지 기록. 정지 기록이 있으면 항상 경고한다.
const pacing={dir:pacingDir(),clis:Object.fromEntries(CLIS.map(cli=>[cli,{last_run:lastRun(cli),suspended:suspension(cli)}]))};
for(const [cli,p] of Object.entries(pacing.clis))if(p.suspended)warnings.push(`${cli} is blocked on this machine: an account suspension was reported at ${p.suspended.at} ("${p.suspended.line}"). After the account is restored, run setup-doctor --clear-suspension ${cli}`);
if(writeTeamWanted)check('team-file',()=>{
 if(!base)throw Error('cannot draft a team file: the repository configuration is invalid');
 const draft=draftTeam(installation,base);
 writeTeam(teamFile,draft,{force});
 team={...team,exists:true,written:true,draft};
 return teamFile+' written ('+Object.keys(draft.members).filter(n=>draft.members[n].enabled).join(', ')+' enabled); edit it, then rerun setup-doctor';
});
let probe_file=null;
if(root&&!isLegacy(root)){
 try{ensureControl(root);probe_file=controlPath(root,'doctor',`probes-${Date.now()}-${process.pid}.json`);atomic(probe_file,{at:new Date().toISOString(),probes:probeEvidence});}
 catch(e){warnings.push('probe evidence not saved: '+e.message);}
}
// 어댑터 계약 스모크. 아침에 한 번 돌리면 밤사이 CLI 업데이트로 누가 고장 났는지 바로 나온다.
let smoke_results=null;
if(smokeWanted&&c){
 const installed=[...bench.filter(b=>b.ok).map(b=>b.name),...checks.filter(x=>x.ok&&x.name.endsWith('-cli')).map(x=>x.name.slice(0,-4))];
 const names=smokeWanted==='installed'?installed:smokeWanted;
 check('smoke-targets',()=>{const bad=names.filter(n=>!EXECUTORS.includes(n));if(bad.length)throw Error('Unknown or non-implementing workers: '+bad.join(', '));if(!names.length)throw Error('No installed worker to smoke');return names.join(', ');});
 if(names.every(n=>EXECUTORS.includes(n))&&names.length){
  smoke_results=await smoke(names);
  check('smoke',()=>{const broken=smoke_results.filter(r=>!r.ok);if(broken.length)throw Error('Contract broken: '+broken.map(r=>`${r.executor} at ${r.stage}: ${r.error}`).join(' | '));return smoke_results.map(r=>`${r.executor} ok ${Math.round(r.ms/1000)}s`).join(', ');});
 }
}
console.log(JSON.stringify({ok:checks.every(x=>x.ok),checks,warnings,team,pacing,hook_observation,smoke:smoke_results,bench,reviewers,memory,project,probe_file,review:c?.review??null,
 installation,recommended_preset,roster:{lead:`${c?.lead_model??'Claude Opus'} (host)`,workers:EXECUTORS,caps:CAP,selected,routing_rules:c?.routing.rules??null}},null,2));
if(checks.some(x=>!x.ok))process.exitCode=1;
