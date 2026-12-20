import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

// POSIX and Windows differences live here, with the git and state-folder helpers.
export const isWin=process.platform==='win32';

const canon=p=>{let v;try{v=fs.realpathSync.native(p);}catch{v=path.resolve(p);}return isWin?v.toLowerCase():v;};
// On Windows, drive-letter case, 8.3 short names and slash direction do not change the path.
export const samePath=(a,b)=>canon(a)===canon(b);
export const isMain=url=>!!process.argv[1]&&samePath(fileURLToPath(url),process.argv[1]);
export const sha256=data=>crypto.createHash('sha256').update(data).digest('hex');

const SCRIPT=/\.(c|m)?js$/i;
const executable=f=>{try{if(!fs.statSync(f).isFile())return false;if(!isWin&&!SCRIPT.test(f))fs.accessSync(f,fs.constants.X_OK);return true;}catch{return false;}};

// Take the real entry point (.js or .exe) out of an npm .cmd wrapper.
// Going through cmd.exe would mangle the quotes, % and ^ in prompts, so wrappers are never run directly.
export function unwrapShim(file) {
 const text=fs.readFileSync(file,'utf8');
 const m=[...text.matchAll(/"%~?dp0%?\\([^"]+?\.(?:c?js|mjs|exe))"/gi)].at(-1);
 if(!m)return null;
 const target=path.join(path.dirname(file),...m[1].split(/[\\/]/));
 return fs.existsSync(target)?target:null;
}

// Find an executable and return {executable, prefix_args}. Script entry points run under the current node.
export function resolveExecutable(name,binary) {
 const exts=isWin?[...(process.env.PATHEXT||'.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map(e=>e.toLowerCase()),'']:[''];
 const dirs=/[\\/]/.test(binary)?['']:(process.env.PATH||'').split(path.delimiter).filter(Boolean);
 let found;
 for(const d of dirs){for(const e of exts){const f=path.resolve(d,binary+e);if(executable(f)){found=f;break;}}if(found)break;}
 if(!found)throw Object.assign(Error(`${name} executable not found (${binary})`),{code:'WORKER_UNAVAILABLE'});
 found=fs.realpathSync(found);
 if(SCRIPT.test(found))return {executable:process.execPath,prefix_args:[found]};
 if(isWin&&/\.(cmd|bat)$/i.test(found)){
  const target=unwrapShim(found);
  if(!target)throw Object.assign(Error(`${name} is a batch wrapper (${found}) whose entry point could not be found; point its HF_*_BIN at the .exe or .js entry`),{code:'WORKER_UNAVAILABLE'});
  return SCRIPT.test(target)?{executable:process.execPath,prefix_args:[target]}:{executable:target,prefix_args:[]};
 }
 return {executable:found,prefix_args:[]};
}

// Stop a process tree. POSIX kills the process group, Windows uses taskkill /T.
// On Windows a PID can be reused quickly, so only a process still known to be alive is killed.
export function killTree(child,{force=false,alive=true}={}) {
 if(!child?.pid)return;
 if(isWin){
  if(!alive)return;
  try{execFileSync('taskkill',['/pid',String(child.pid),'/T','/F'],{stdio:'ignore',windowsHide:true});}catch{}
  return;
 }
 try{process.kill(-child.pid,force?'SIGKILL':'SIGTERM');}catch(e){if(e.code!=='ESRCH')throw e;}
}

export const git=(root,args,{env,input}={})=>execFileSync('git',args,{cwd:root,encoding:'utf8',maxBuffer:256*1024*1024,windowsHide:true,
 env:env?{...process.env,...env}:process.env,input,stdio:[input===undefined?'ignore':'pipe','pipe','pipe']});

export function repoRoot(dir) {
 try{return path.resolve(git(dir,['rev-parse','--show-toplevel']).trim());}
 catch{throw Object.assign(Error(`${dir} is not inside a Git repository`),{code:'NOT_A_REPO'});}
}

// State lives outside the repository: HF_STATE_DIR, or ~/.hyperfusion.
export const stateHome=(env=process.env)=>env.HF_STATE_DIR||path.join(os.homedir(),'.hyperfusion');
// One key per repository, shared by its worktrees: the basename plus a hash of the common git dir.
export function repoKey(root) {
 const common=path.resolve(root,git(root,['rev-parse','--git-common-dir']).trim());
 const name=path.basename(path.dirname(common)).replace(/[^\w.-]+/g,'-').slice(0,40)||'repo';
 return `${name}-${sha256(canon(common)).slice(0,12)}`;
}

export function writeJson(file,value) {
 fs.mkdirSync(path.dirname(file),{recursive:true});
 const tmp=`${file}.${process.pid}.tmp`;
 fs.writeFileSync(tmp,JSON.stringify(value,null,1)+'\n');
 fs.renameSync(tmp,file);
}
export const readJson=file=>JSON.parse(fs.readFileSync(file,'utf8'));
