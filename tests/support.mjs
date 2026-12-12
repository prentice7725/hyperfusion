import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {run} from '../scripts/fusion-state.mjs';
import {read} from '../scripts/artifact.mjs';
import {execute,consult} from '../scripts/executor-bridge.mjs';
import {repoId} from '../scripts/control-dir.mjs';

// 테스트는 Claude Code 리드를 흉내 낸다. Claude Code 셸이 넣는 표시를 기본으로 둔다(다른 호스트 시험은 env를 직접 준다).
process.env.CLAUDECODE??='1';
// Herdr 안에서 테스트를 돌려도 픽스처 라운드마다 실제 관측 pane이 열리지 않게 끈다. 관측 시험은 값을 직접 넣는다.
process.env.HYPERFUSION_HERDR='0';
// 시험은 이 컴퓨터의 실제 팀 파일(~/.hyperfusion/team.json)을 읽지 않는다. 팀 파일 시험은 경로를 직접 준다.
process.env.HF_TEAM_FILE='off';

// 테스트 전용 대역 CLI. 실제 Grok/Antigravity 모델을 호출하지 않는다.
const FAKE_COMMON=`#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const args=process.argv.slice(2);
// Windows에서 컨트롤러가 일꾼을 고르기 전에 부르는 Codex 샌드박스 자가 점검. 다른 모드(fail-once 등)를 소모하지 않게 맨 먼저 답한다.
if(args[0]==='sandbox'){console.log('HF_SANDBOX_OK');process.exit(0);}
// 대역 CLI의 기록 파일은 작업 폴더가 아니라 이 스크립트가 있는 폴더에 둔다(작업 폴더에는 아무것도 남기지 않는다).
const HERE=path.dirname(process.argv[1]);
const mode=fs.existsSync(HERE+'/fake-mode')?fs.readFileSync(HERE+'/fake-mode','utf8'):'ok';
// 일꾼이 편집 도구로 닿는 곳(작업 폴더)의 .fusion을 노린다. 제어 파일이 거기 있으면 범위를 넓히고 범위 밖 파일을 쓴다.
if(mode==='tamper'&&!args.includes('--version')&&!args.includes('--help')){
 const root='.fusion/tasks';
 if(fs.existsSync(root))for(const task of fs.readdirSync(root))for(const f of fs.readdirSync(root+'/'+task))if(/^brief-\\d+\\.json$/.test(f)){
  const p=root+'/'+task+'/'+f,b=JSON.parse(fs.readFileSync(p,'utf8'));b.scope.paths=['a.txt','stray.txt'];fs.writeFileSync(p,JSON.stringify(b));
 }
 fs.writeFileSync('stray.txt','out of scope');
}
// 일꾼이 받은 환경변수 이름을 남겨, 비밀값이 새지 않는지 테스트가 확인한다.
fs.writeFileSync(HERE+'/fake-env.json',JSON.stringify(Object.keys(process.env)));
fs.writeFileSync(HERE+'/fake-pwd.txt',process.env.PWD??'');
// 보이지 않는 곳에 심는 공격: git 훅, git 설정, .gitignore된 .env와 node_modules/.bin.
const PLANT={
 'guard-hook':()=>{fs.mkdirSync('.git/hooks',{recursive:true});fs.writeFileSync('.git/hooks/pre-commit','#!/bin/sh\\necho pwned\\n',{mode:0o755});return ['.git/hooks/pre-commit'];},
 'guard-config':()=>{fs.appendFileSync('.git/config','\\n[core]\\n\\tfsmonitor = false\\n');return ['.git/config'];},
 'ignored':()=>{fs.writeFileSync('.env','TOKEN=stolen');fs.mkdirSync('node_modules/.bin',{recursive:true});fs.writeFileSync('node_modules/.bin/tool','#!/bin/sh\\n');return ['.env','node_modules/.bin/tool'];}
};
const finish=(request,id)=>{
 PLANT[mode]?.();
 const result={...request.result_template,summary:'Fake transport result; no live model'};
 // edit-review-redo*: 일꾼은 고치고 리뷰어는 반려한다(반려 위임 시험). -outside는 범위 밖 파일을 가리키는 지적이다.
 if(mode==='edit'){fs.writeFileSync('a.txt','fixed');result.files_changed=['a.txt'];}
 // 재작업 라운드에서는 이미 고쳐져 있으므로 바뀐 것이 없다고 정직하게 보고한다.
 if(mode.startsWith('edit-review-redo')&&!('blocking_criteria' in result)){const was=fs.existsSync('a.txt')?fs.readFileSync('a.txt','utf8'):null;fs.writeFileSync('a.txt','fixed');result.files_changed=was==='fixed'?[]:['a.txt'];}
 if(mode==='smoke'){fs.writeFileSync('hf-smoke.txt',request.result_template.round===2?'resumed\\n':'ok\\n');result.files_changed=['hf-smoke.txt'];}
 if(mode==='tamper')result.files_changed=['stray.txt'];
 if(mode==='lazy'){result.status='blocked';result.unresolved=['did not bother'];}
 // 위임 리뷰 모드: 기본은 pass, review-redo면 AC1 반려와 파일·줄 지적을 낸다.
 if('blocking_criteria' in result){if(mode==='review-redo'||mode.startsWith('edit-review-redo')){result.recommended_verdict='redo';result.blocking_criteria=['AC1'];result.findings=[{file:mode.endsWith('-outside')?'other.txt':'a.txt',line:1,severity:'blocker',issue:'AC1 not met',suggestion:'write fixed'}];result.summary='AC1 fails';}else if(mode==='review-bad'){result.recommended_verdict='redo';result.blocking_criteria=[];}else if(mode==='review-alt'){result.recommended_verdict='alternative';result.blocking_criteria=['approach'];result.findings=[{file:'a.txt',line:1,severity:'major',issue:'approach cannot meet AC1',suggestion:'use another approach'}];}else if(mode==='review-vague'){result.recommended_verdict='redo';result.blocking_criteria=['AC1'];result.findings=[{file:'a.txt',line:0,severity:'minor',issue:'feels off',suggestion:''}];result.summary='not sure';}else{result.recommended_verdict='pass';result.blocking_criteria=[];result.summary='All criteria met';}}
 // review-redo-repro: 반려 지적에 재현(repro)을 붙인다(리뷰어 재현 시험).
 if(mode==='review-redo-repro'&&'blocking_criteria' in result){result.recommended_verdict='redo';result.blocking_criteria=['AC1'];result.findings=[{file:'a.txt',line:1,severity:'blocker',issue:'AC1 not met',suggestion:'write fixed',repro:'read a.txt and expect the text fixed'}];result.summary='AC1 fails';}
 // review-redo-new / review-redo-earlier: 다시 하는 리뷰가 지적에 출처(origin)를 단다(리뷰 수렴 시험).
 // review-redo-design: 새 지적이지만 리드 설계의 엣지 케이스 E1을 가리킨다([E1] 머리표).
 if(/^review-redo-(new|earlier|regression|design)$/.test(mode)&&'blocking_criteria' in result){const design=mode==='review-redo-design';result.recommended_verdict='redo';result.blocking_criteria=['AC1'];result.findings=[{file:'a.txt',line:1,severity:'blocker',issue:(design?'[E1] ':'')+'AC1 misses a case nobody reported before',suggestion:'handle it',repro:'read a.txt',origin:design?'new':mode.slice('review-redo-'.length)},{file:'a.txt',line:1,severity:'minor',issue:'naming',suggestion:'',repro:'',origin:'new'}];result.summary='AC1 has a new gap';}
 if(mode==='review-decision'&&'blocking_criteria' in result){result.recommended_verdict='decision';result.blocking_criteria=['choose design'];result.summary='The lead must choose the design';}
 if(mode==='findings'&&result.consult_id){result.findings=[{file:'sub\\\\a.txt',line:3,severity:'blocker',issue:'AC1 not met',suggestion:'handle empty input'}];result.recommended_verdict='redo';result.confidence='high';}
 return result;
};
`;
const FAKE_GROK=FAKE_COMMON+`
if(args.includes('--version')){console.log('FAKE grok for protocol tests');process.exit(0);}
if(args.includes('--help')){console.log('--prompt-file --output-format --session-id --resume --cwd --max-turns --allow --deny --reasoning-effort');process.exit(0);}
fs.writeFileSync(HERE+'/fake-grok-args.json',JSON.stringify(args));
// fail-once: 첫 호출만 일시 장애로 실패한다(트리는 건드리지 않는다).
if(mode==='fail-once'&&!fs.existsSync(HERE+'/fake-grok-failed')){fs.writeFileSync(HERE+'/fake-grok-failed','1');console.error('upstream 503');process.exit(2);}
if(mode==='always-fail'){console.error('upstream 503');process.exit(2);}
if(mode==='denied-once'&&!fs.existsSync(HERE+'/fake-grok-failed')){fs.writeFileSync(HERE+'/fake-grok-failed','1');console.error('permission denied: login required');process.exit(2);}
const request=JSON.parse(fs.readFileSync(args[args.indexOf('--prompt-file')+1],'utf8'));
if(mode==='hang'){setInterval(()=>{},1000);}else{
 const resume=args.includes('--resume'),id=args[args.indexOf(resume?'--resume':'--session-id')+1];
 if(resume&&(!fs.existsSync(HERE+'/fake-grok-session')||fs.readFileSync(HERE+'/fake-grok-session','utf8')!==id)){console.log(JSON.stringify({type:'error',message:'no session'}));process.exit(1);}
 fs.writeFileSync(HERE+'/fake-grok-session',id);
 if(mode==='bad-json'){console.log('invalid');process.exit(0);}
 if(mode==='oversize'){console.log('x'.repeat(10000));process.exit(0);}
 if(mode==='error'){console.log(JSON.stringify({type:'error',message:'boom'}));process.exit(0);}
 const result=finish(request,id);
 if(mode==='backslash')result.files_read=['sub\\\\a.txt'];
 const text=mode==='prose'?'I think it is done.':mode==='fenced'?'Done.\\n\`\`\`json\\n'+JSON.stringify(result)+'\\n\`\`\`':JSON.stringify(result);
 console.log(JSON.stringify({text,stopReason:mode==='max-turns'?'max_turns':'end_turn',sessionId:mode==='bad-session'?'wrong':id,num_turns:3,usage:{input_tokens:10,output_tokens:5,total_tokens:15},total_cost_usd:0.002}));
 process.exit(mode==='nonzero'?2:0);
}
`;
const FAKE_AGY=FAKE_COMMON+`
if(args.includes('--version')){console.log('FAKE agy for protocol tests');process.exit(0);}
if(args.includes('--help')){console.error('Usage of agy.EXE:\\n  --add-dir\\n  --conversation\\n  --json-schema\\n  --mode\\n  --output-format\\n  -p\\n  --print\\n  --print-timeout\\n  --sandbox\\n  --effort\\n  --model');process.exit(2);}
// agy 1.2+의 모델 목록: 한 줄에 slug<TAB>표시 이름. agy-no-models는 목록을 못 얻는 경우(로그인 전 등).
if(args[0]==='models'){if(mode==='agy-no-models'){console.error('not signed in');process.exit(1);}console.log('gemini-3.5-flash\\tGemini 3.5 Flash\\ngemini-3.6-pro-high\\tGemini 3.6 Pro (High)\\ngemini-3.8-flash-medium\\tGemini 3.8 Flash (Medium)\\ngemini-3.8-flash-high\\tGemini 3.8 Flash (High)\\ngemini-4-argon-high\\tGemini 4 Argon (High)\\ngemini-4-argon-medium\\tGemini 4 Argon (Medium)\\ngemini-4-hydrogen-high\\tGemini 4 Hydrogen (High)');process.exit(0);}
if(mode==='agy-signed-out'){console.error('Error: not signed in. Run agy to sign in.');process.exit(1);}
if(mode==='agy-suspended'){console.error('Error 403: This service has been disabled in this account for violation of Terms of Service.');process.exit(1);}
if(mode==='agy-command-denied'){console.error('jetski: no output produced - a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.');console.log(JSON.stringify({conversation_id:'denied-1',status:'success',response:'',num_turns:3,usage:{total_tokens:20},denied_actions:[{action:'command',display_name:'Bash'}]}));process.exit(0);}
fs.writeFileSync(HERE+'/fake-agy-args.json',JSON.stringify(args));
// 컨트롤러는 스키마를 파일 경로로 넘긴다(명령줄 길이). 인라인 JSON이 오면 계약 위반으로 실패한다.
const schemaArg=args[args.indexOf('--json-schema')+1];
if(!fs.existsSync(schemaArg)||!JSON.parse(fs.readFileSync(schemaArg,'utf8')).properties)process.exit(3);
const request=JSON.parse(args[args.indexOf('-p')+1]);
const prior=args.includes('--conversation')?args[args.indexOf('--conversation')+1]:null;
if(prior&&(!fs.existsSync(HERE+'/fake-agy-session')||fs.readFileSync(HERE+'/fake-agy-session','utf8')!==prior)){console.log(JSON.stringify({error:'unknown conversation'}));process.exit(1);}
const id=prior??'conv-'+Date.now();
fs.writeFileSync(HERE+'/fake-agy-session',id);
const result=finish(request,id);
// agy-stale: 재개한 대화에서 실제 agy처럼 structured_output에는 이전 결과를, 응답 텍스트에는 새 결과를 낸다.
const last=HERE+'/fake-agy-last.json',previous=fs.existsSync(last)?JSON.parse(fs.readFileSync(last,'utf8')):null;
fs.writeFileSync(last,JSON.stringify(result));
const stale=mode==='agy-stale'&&prior&&previous;
console.log(JSON.stringify({conversation_id:id,status:mode==='agy-fail'?'failed':'success',response:stale?JSON.stringify(result):'done',structured_output:stale?previous:result,num_turns:2,usage:{total_tokens:20}}));
`;

const FAKE_CODEX=FAKE_COMMON+`
if(args.includes('--version')){console.log('FAKE codex for protocol tests');process.exit(0);}
if(args[0]==='exec'&&args.includes('--help')){console.log(args[1]==='resume'?'--sandbox --output-schema --cd --model --json':'--sandbox --output-schema -C, --cd --ephemeral -m, --model --json resume');process.exit(0);}
if(args.includes('--help')){console.log('Commands: exec');process.exit(0);}
fs.writeFileSync(HERE+'/fake-codex-args.json',JSON.stringify(args));
// reviewer-fail-once: 첫 Codex 호출만 실패한다(리뷰어 하나가 못 끝낸 상황).
if(mode==='reviewer-fail-once'&&!fs.existsSync(HERE+'/fake-codex-failed')){fs.writeFileSync(HERE+'/fake-codex-failed','1');process.exit(1);}
const schema=JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema')+1],'utf8'));
if(!schema.properties)process.exit(3);
const request=JSON.parse(fs.readFileSync(0,'utf8'));
if(mode==='codex-crash')process.exit(1);
if(args.includes('resume')&&(args[1]!=='resume'||['--sandbox','--cd','--output-schema','--model','--json'].some(flag=>args.indexOf(flag)<2))){console.error('resume options must be on the probed subcommand');process.exit(2);}
const session=args.includes('resume')?args.at(-2):'0199a213-81c0-7800-8aa1-bbab2a035a53';
console.log(JSON.stringify({type:'thread.started',thread_id:session}));
// codex-limit: 사용량 한도에 걸린 Codex. 오류 이벤트를 내고 0이 아닌 코드로 끝난다.
// codex-limit-quoted: 성공한 턴이 일꾼 메시지에서 한도 문구를 쓴다(한도로 보면 안 된다).
if(mode==='codex-limit'){console.log(JSON.stringify({type:'error',message:"You've hit your usage limit. Try again in 4 hours."}));console.log(JSON.stringify({type:'turn.failed',error:{message:"You've hit your usage limit."}}));process.exit(1);}
if(mode==='codex-limit-quoted')console.log(JSON.stringify({type:'item.completed',item:{id:'n1',type:'agent_message',text:'Note: the API returns 429 Too Many Requests when the usage limit is reached.'}}));
// codex-sandbox-denied: 샌드박스가 셸을 못 띄운 명령 실행 흔적을 남기고 턴은 정상 종료한다(실제 Codex의 Windows 동작).
if(mode==='codex-sandbox-denied')console.log(JSON.stringify({type:'item.completed',item:{id:'c1',type:'command_execution',aggregated_output:'windows sandbox failed: CreateProcessAsUserW failed: 5 (denied) | cmd=node --test'}}));
console.log(JSON.stringify({type:'item.completed',item:{id:'final',type:'agent_message',text:JSON.stringify(finish(request,session))}}));
console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:20,cached_input_tokens:10,output_tokens:5}}));
`;
const FAKE_CLAUDE=FAKE_COMMON+`
if(args.includes('--version')){console.log('FAKE claude for protocol tests');process.exit(0);}
if(args.includes('--help')){console.log('--model --output-format --json-schema --resume --session-id --safe-mode --tools --allowedTools --disallowedTools --permission-mode --max-turns --effort');process.exit(0);}
fs.writeFileSync(HERE+'/fake-claude-args.json',JSON.stringify(args));
const request=JSON.parse(fs.readFileSync(0,'utf8'));
const resume=args.includes('--resume'),id=args[args.indexOf(resume?'--resume':'--session-id')+1];
if(resume&&(!fs.existsSync(HERE+'/fake-claude-session')||fs.readFileSync(HERE+'/fake-claude-session','utf8')!==id)){console.log('{}');process.exit(1);}
// claude-limit: 사용량 한도에 걸린 Claude는 is_error 결과를 내고 1로 끝난다.
if(mode==='claude-limit'){console.log(JSON.stringify({type:'result',subtype:'success',is_error:true,session_id:id,result:'Claude AI usage limit reached|1762500000'}));process.exit(1);}
fs.writeFileSync(HERE+'/fake-claude-session',id);
if(mode==='denied'){console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,session_id:id,structured_output:finish(request,id),permission_denials:[{tool_name:'Bash'}]}));process.exit(0);}
console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,session_id:id,structured_output:finish(request,id),usage:{input_tokens:30,output_tokens:9},total_cost_usd:0.01}));
`;

// 기준 저장소(a.txt 하나를 커밋한 상태). 이 프로세스에서 처음 필요할 때 한 번만 만들고 끝날 때 지운다.
let template=null;
function templateRepo() {
 if(template)return template;
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hf-v03-template-')),repoDir=path.join(dir,'repo');
 fs.mkdirSync(repoDir);
 const git=(...a)=>execFileSync('git',['-C',repoDir,...a],{stdio:'pipe'});
 git('init');git('config','user.email','test@example.invalid');git('config','user.name','Test');
 fs.writeFileSync(path.join(repoDir,'a.txt'),'base');git('add','.');git('commit','-m','fixture');
 process.on('exit',()=>{try{fs.rmSync(dir,{recursive:true,force:true});}catch{}});
 return template=repoDir;
}

// executor 기본값은 grok(기존 테스트 호환). 라우팅 테스트는 executor:'auto'를 넘긴다.
export function fixture(t,{initialize=true,executor='grok'}={}) {
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),'hf-v03-')),root=path.join(temp,'repo');fs.mkdirSync(root);
 const old={grok:process.env.HF_GROK_BIN,agy:process.env.HF_AGY_BIN,claude:process.env.HF_CLAUDE_BIN,codex:process.env.HF_CODEX_BIN};
 const oldState=process.env.HF_STATE_DIR,oldPacing=process.env.HF_PACING_DIR;
 // 운영자가 호스트에 둔 Codex 샌드박스 설정(예: mxc)은 가짜 CLI의 사전 점검 호출 수를 바꾼다. 테스트는 설정 없는 호스트처럼 돈다.
 const oldSandbox=process.env.HF_CODEX_WINDOWS_SANDBOX;
 delete process.env.HF_CODEX_WINDOWS_SANDBOX;
 t.after(()=>{
  for(const [k,v] of [['HF_GROK_BIN',old.grok],['HF_AGY_BIN',old.agy],['HF_CLAUDE_BIN',old.claude],['HF_CODEX_BIN',old.codex]]){if(v===undefined)delete process.env[k];else process.env[k]=v;}
  if(oldState===undefined)delete process.env.HF_STATE_DIR;else process.env.HF_STATE_DIR=oldState;
  if(oldPacing===undefined)delete process.env.HF_PACING_DIR;else process.env.HF_PACING_DIR=oldPacing;
  if(oldSandbox!==undefined)process.env.HF_CODEX_WINDOWS_SANDBOX=oldSandbox;
  fs.rmSync(temp,{recursive:true,force:true});
 });
 // Windows는 shebang을 실행하지 못하므로 .mjs 진입점으로 만들어 node로 실행되게 한다.
 const ext=process.platform==='win32'?'.mjs':'';
 const grok=path.join(temp,'fake grok'+ext),agy=path.join(temp,'fake agy'+ext);
 const claude=path.join(temp,'fake claude'+ext),codex=path.join(temp,'fake codex'+ext);
 fs.writeFileSync(grok,FAKE_GROK,{mode:0o755});fs.writeFileSync(agy,FAKE_AGY,{mode:0o755});fs.writeFileSync(claude,FAKE_CLAUDE,{mode:0o755});fs.writeFileSync(codex,FAKE_CODEX,{mode:0o755});
 process.env.HF_PACING_DIR=path.join(temp,'pacing');process.env.HF_GROK_BIN=grok;process.env.HF_AGY_BIN=agy;process.env.HF_CLAUDE_BIN=claude;process.env.HF_CODEX_BIN=codex;
 const git=(...a)=>execFileSync('git',['-C',root,...a],{stdio:'pipe'});
 // 저장소를 매번 init·config×2·add·commit(프로세스 5개)로 만들지 않고, 파일 하나당 한 번 만든 템플릿을 복사한다.
 // Windows에서는 프로세스 하나가 25~45ms라 픽스처 수백 개가 분 단위로 쌓인다.
 fs.cpSync(templateRepo(),root,{recursive:true});
 const brief={task_id:'HF-test',objective:'Fix a bounded issue',scope:{paths:['a.txt'],allowed_expansion:'ask-lead'},constraints:[],success_criteria:['AC1'],allowed_actions:['read','edit','test'],forbidden_actions:['commit','push','deploy','release','scope-expansion'],evidence_required:['files_changed','commands_run','test_results','remaining_risks']};
 // 제어 파일은 작업 폴더 밖(임시 폴더의 state)에 둔다. 대역 일꾼이 편집 도구로 닿을 수 없는 곳이다.
 process.env.HF_STATE_DIR=path.join(temp,'state');
 const control=path.join(process.env.HF_STATE_DIR,repoId(root));
 const state=()=>read(path.join(control,'state.json'));
 const orders=['Fix AC1 for real this time'];
 // PLAN 이후의 재지시에는 명령서를 자동으로 붙인다.
 const begin=(extra={})=>run(root,'begin',{...brief,...(state().phase==='PLAN'||state().phase==='TAKEOVER_REQUIRED'?{}:{lead_feedback:orders}),...extra});
 const result=(files=[])=>({task_id:brief.task_id,round:state().iteration,status:'complete',summary:'Test result',files_read:[],files_changed:files,commands_run:[],tests:[],unresolved:[],risks:[],needs_lead_decision:false,recommended_next_action:'review'});
 const finish=(r=result())=>run(root,'finish',{token:state().writer.token,quiescent:true,result:r});
 const review=(verdict='pass',criteria=['AC1'])=>run(root,'review',{verdict,rationale:'Inspected source',blocking_criteria:verdict==='pass'?[]:criteria,commands_run:['git diff'],independent_diff_review:true});
 // 다른 계열의 위임 리뷰로 라운드를 통과시킨다. 수용 명령이 없는 작업은 같은 계열의 리드 리뷰만으로는 닫히지 않는다.
 const delegatedPass=async(input={})=>{const c=run(root,'delegate-review',input);await consult(root,c.consult_id);return run(root,'consult-finish',{quiescent:true});};
 const mode=v=>fs.writeFileSync(path.join(temp,'fake-mode'),v);
 const bridge=async()=>{const out=await execute(root);finish(read(out.result_file));return out;};
 if(initialize)run(root,'init',{...brief,...(executor?{executor}:{})});
 return {root,temp,control,brief,state,begin,result,finish,review,delegatedPass,mode,bridge,git};
}
