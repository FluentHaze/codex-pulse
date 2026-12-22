const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const { createServer } = require('node:http');
const { join, basename } = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');

const exec = promisify(execFile);
const { createHash } = require('node:crypto');
const version = '0.1.42';
const oldVersion = '0.1.41';
const title = 'Upgrade QA Project';
const sidebarWidth = '284';

async function until(label, action, timeout = 45000) {
  const end = Date.now() + timeout;
  let lastError;
  while (Date.now() < end) {
    try {
      const result = await action();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await delay(500);
  }
  throw new Error(`${label} timed out`, { cause: lastError });
}

async function ps(script, params = {}, timeout = 15000) {
  const { stdout } = await exec('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { env: { ...process.env, ...params }, timeout, windowsHide: true });
  return stdout.trim();
}

async function openRenderer(exe) {
  // The CI VM has no user installation. Leave the automatic restart's default
  // profile unchanged, and enable CDP only on the two test-controlled launches.
  const socket = createServer();
  await new Promise((ok, fail) => socket.once('error', fail).listen(0, '127.0.0.1', ok));
  const port = socket.address().port;
  await new Promise((ok) => socket.close(ok));
  const app = spawn(exe, ['--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${port}`],
    { stdio: 'ignore' });
  try {
    await until('initial Electron window', async () => {
      const list=await (await fetch('http://127.0.0.1:'+port+'/json/list',{signal:AbortSignal.timeout(1500)})).json();
      return list.some(x=>x.type==='page'&&x.url.includes('view=float'));
    });
    spawn(exe, [], {stdio:'ignore'});
    const debuggerUrl = await until('Electron renderer', async () => {
      if (app.exitCode !== null) throw new Error(`App exit ${app.exitCode}`);
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(1500),
      })).json();
      return list.find((x) => x.type === 'page' && x.url.startsWith('file:') &&
        x.url.includes('view=details'))?.webSocketDebuggerUrl;
    });
    const ws = new WebSocket(debuggerUrl);
    await new Promise((ok, fail) => {
      const timer = setTimeout(() => fail(new Error('CDP connect timeout')), 5000);
      ws.addEventListener('open', () => { clearTimeout(timer); ok(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); fail(new Error('CDP unavailable')); }, { once: true });
    });
    let seq = 0;
    const pending = new Map();
    ws.addEventListener('message', ({ data }) => {
      const m = JSON.parse(data);
      pending.get(m.id)?.(m);
    });
    const evaluate = (expression) => new Promise((ok, fail) => {
      const id = ++seq;
      const timer = setTimeout(() => { pending.delete(id); fail(new Error('CDP evaluation timeout')); }, 10000);
      pending.set(id, ({ error, result }) => {
        clearTimeout(timer);
        pending.delete(id);
        if (error || result?.exceptionDetails)
          fail(new Error(JSON.stringify(error || result.exceptionDetails)));
        else ok(result?.result?.value);
      });
      ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: {
        expression, returnByValue: true, awaitPromise: true,
      } }));
    });
    return { app, evaluate, close: () => ws.close() };
  } catch (error) {
    app.kill();
    throw error;
  }
}


async function main(){
  assert.equal(process.platform,'darwin'); assert.equal(process.arch,'arm64');
  assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted'); assert.equal(process.env.GITHUB_ACTIONS,'true');
  const {QA_APP, QA_PROFILE, QA_ALT_PROFILE, QA_ASSETS, QA_EXPECT_ASAR, RUNNER_TEMP}=process.env;
  const exe=join(QA_APP,'Contents','MacOS','Codex Pulse');
  const update=join(QA_PROFILE,'mac-update'), dm='Codex-Pulse-0.1.42-mac-arm64.dmg';
  const manifest=await fs.readFile(join(QA_ASSETS,'latest-mac.yml'),'utf8');
  const entry=[...manifest.matchAll(/^\s*-\s*url:\s*(.*?)\s*\r?\n\s*sha512:\s*(\S+)\s*\r?\n\s*size:\s*(\d+)/gm)].map(([,url,sha512,size])=>({url:decodeURIComponent(url.replace(/^['"]|['"]$/g,'')),sha512,size:Number(size)})).find(x=>x.url===dm);
  assert(entry);
  const sessions=join(RUNNER_TEMP,'pulse-fixture-sessions');
  await fs.mkdir(sessions,{recursive:true});
  for(const profile of [QA_PROFILE,QA_ALT_PROFILE]){
    const cache=join(profile,'mac-update');
    await fs.mkdir(profile);
    await fs.mkdir(cache);
    await fs.copyFile(join(QA_ASSETS,dm),join(cache,'update.dmg'));
    await fs.writeFile(join(cache,'ready.json'),JSON.stringify({version,tag:'v'+version,files:[entry]}));
    await fs.writeFile(join(profile,'pulse.json'),JSON.stringify({settings:{language:'en',sessionPath:sessions}}));
  }
  const started=[];
  let reopened;
  try {
    const old=await openRenderer(exe);started.push(old);
    assert.equal(await old.evaluate('window.pulse.getUpdate().then(s=>s.currentVersion)'),oldVersion);
    await until('restored verified update visible',()=>old.evaluate('(async()=>{const s=await window.pulse.getUpdate();return s.status==="downloaded"&&s.version==="0.1.42"&&[...document.querySelectorAll(".sidebar-update-notice button")].some(b=>/restart.*install|重启并安装/i.test(b.textContent.trim())&&!b.disabled)})()'),60000);
    assert.equal(await old.evaluate('window.pulse.getState().then(s=>s.settings.sessionPath)'),sessions);
    assert.equal(await old.evaluate('(()=>{const b=[...document.querySelectorAll(".sidebar-update-notice button")].find(b=>/restart.*install|重启并安装/i.test(b.textContent.trim())&&!b.disabled);if(!b)return false;setTimeout(()=>b.click(),50);return true})()'),true);
    await until('old application quits',()=>old.app.exitCode!==null,60000);
    reopened=await until('helper swaps bundle and reopens process',async()=>{
      const asar=join(QA_APP,'Contents','Resources','app.asar');
      const real=createHash('sha256').update(await fs.readFile(asar)).digest('hex');
      if(real!==QA_EXPECT_ASAR)return false;
      const {stdout}=await exec('/bin/ps',['-axww','-o','pid=,command=']);
      for(const line of stdout.split('\n')){
        const m=line.trim().match(/^(\d+)\s+(.+)$/);
        if(m&&(m[2]===exe||m[2].startsWith(exe+' '))&&Number(m[1])!==old.app.pid)return Number(m[1]);
      }
      return false;
    },120000);
    process.kill(reopened);
    await until('reopened app quits',()=>{try{process.kill(reopened,0);return false}catch(e){if(e.code==='ESRCH')return true;throw e}},20000);
    reopened=undefined;
    const upgraded=await openRenderer(exe);started.push(upgraded);
    assert.equal(await upgraded.evaluate('window.pulse.getUpdate().then(s=>s.currentVersion)'),version);
    const settings=await upgraded.evaluate('window.pulse.getState().then(s=>s.settings)');
    assert.equal(settings.language,'en');assert.equal(settings.sessionPath,sessions);
    console.log('PASS: official old packaged Mac updater restored exact staged bytes, clicked real renderer control, native helper swapped/reopened exact candidate, and settings survived.');
  } finally {for(const app of started){app.close();if(app.app.exitCode===null)app.app.kill()} if(reopened)try{process.kill(reopened)}catch{}}
}
main().catch(error=>{console.error(error);process.exitCode=1});
