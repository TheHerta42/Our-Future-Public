'use strict';

// The Windows notification icon talks to this one owner over its inherited pipes.
// Browser entry links stay in this process. No local control port or token file.
const { join, resolve } = require('node:path');
const { createInterface } = require('node:readline');
const { HubManager } = require('./hubManager.cjs');
const { prepareDesktop } = require('./publicData.cjs');
const { launchBrowser } = require('./rolesWeb.cjs');
const { origin, pages, inspectInstance, conflictText, libraryPid, healthy } = require('./mainInstance.cjs');

function loginPage(manager, page) {
  if (!Object.hasOwn(pages,page)) throw new Error('未知的工作台页面。');
  const url = new URL(manager.operatorUrl);
  if (url.origin !== manager.origin || url.pathname !== '/open') throw new Error('主库尚未就绪。');
  if (page !== 'home') url.searchParams.set('view',page);
  return url.href;
}

async function serviceRequest(manager, stop) {
  if (manager.status !== 'running' || !manager.operatorToken) throw new Error('主服务未就绪。');
  const headers = {Authorization:'Bearer '+manager.operatorToken};
  const options = {redirect:'error', headers, signal:AbortSignal.timeout(4000)};
  if (stop) {
    headers['Content-Type']='application/json';
    options.method='POST';
    options.body=JSON.stringify({onlyIdle:true});
  }
  const res = await fetch(manager.origin+'/api/v1/system/'+(stop?'shutdown':'workbench'),options);
  if (stop) {
    await res.body?.cancel();
    if (res.status===409) return false;
    if (res.status!==202) throw new Error('未确认正常退出。');
    return true;
  }
  if (!res.ok) throw new Error('无法取得服务状态。');
  const result = await res.json();
  if (!Number.isSafeInteger(result.active) || result.active < 0) throw new Error('在办状态不完整。');
  return result.active;
}

function waitClosed(closed, timeout=12000) {
  let timer;
  return Promise.race([closed.then(()=>true), new Promise(resolve=>{
    timer=setTimeout(()=>resolve(false),timeout);
  })]).finally(()=>clearTimeout(timer));
}

class WebTray {
  constructor({root, emit, ask, open=launchBrowser, inspect=inspectInstance, prepare=prepareDesktop,
    makeManager=opts=>new HubManager(opts), request=serviceRequest,
    stillAttached=async pid=>libraryPid(root)===pid && await healthy()}) {
    Object.assign(this,{root,emit,ask,open,inspect,prepare,makeManager,request,stillAttached});
    this.manager=null;
    this.attached=null;
    this.closing=false;
    this.mode='offline';
    this.active=null;
    this.serial=Promise.resolve();
  }

  report(mode,active=null) {
    this.mode=mode;
    this.active=active;
    this.emit({type:'state',mode,active,pid:this.attached ?? this.manager?.child?.pid ?? 0});
  }

  async refresh() {
    if (this.manager?.status==='running') {
      const current=this.manager;
      const n=await this.request(current,false).catch(()=>null);
      if (current===this.manager && current.status==='running') this.report('managed',n);
    } else if (this.attached) {
      if (await this.stillAttached(this.attached).catch(()=>false)) this.report('attached');
      else { this.attached=null; this.report('offline'); }
    } else this.report('offline');
  }

  async ready(start) {
    if (this.manager?.status==='running') return true;
    if (this.attached && await this.stillAttached(this.attached).catch(()=>false)) return true;
    this.attached=null;
    this.report('starting');
    if (process.env.OUR_FUTURE_DB) throw new Error('主工作台只使用自己的资料库，请移除自定义 OUR_FUTURE_DB 设置。');
    const instance=await this.inspect(this.root);
    if (instance.kind==='main') {
      this.attached=instance.pid;
      this.report('attached');
      return true;
    }
    if (instance.kind!=='free') throw new Error(conflictText(instance));
    if (!start) { this.report('offline'); return false; }
    const ok=await this.prepare(this.root,{showMessageBox:async details=>({
      response:await this.ask(details)?0:1,
    })});
    if (!ok) { this.report('offline'); return false; }
    const manager=this.makeManager({repoRoot:this.root, roleEdition:true, localWorkBuddy:true,
      port:'4318', logDir:require('./publicData.cjs').paths(this.root).logs});
    this.manager=manager;
    manager.on('status', info=>{
      if (manager!==this.manager || this.closing) return;
      if (info.status==='error' || info.status==='stopped') {
        this.manager=null;
        this.report('offline');
      }
    });
    await manager.start();
    await this.refresh();
    return manager===this.manager && manager.status==='running';
  }

  async stop(restart) {
    const owned=this.manager;
    if (this.attached || !owned || owned.status!=='running') {
      if (this.attached) throw new Error('请从「服务与升级」核对在办任务并停止原服务。');
      if (restart) return this.show('home');
      this.emit({type:'exit'});
      return;
    }
    const count=await this.request(owned,false);
    if (count) {
      this.report('managed',count);
      throw new Error('还有 '+count+' 项执行中，已保留服务。请等任务结束。');
    }
    const closed=owned.childClosed;
    if (!closed || owned!==this.manager) throw new Error('服务状态已变化，请重新核对。');
    this.closing=true;
    this.report('stopping');
    try {
      // The server repeats the idle check in its shutdown handler. Never use
      // the force-stop fallback here, even if a client is slow to disconnect.
      if (!await this.request(owned,true)) throw new Error('刚有新任务开始，已取消退出。');
      if (!await waitClosed(closed)) throw new Error('仍在等待原服务退出。未强行中断，请稍后查看。');
      this.manager=null;
      this.report('offline');
    } finally {
      this.closing=false;
    }
    if (restart) await this.show('home');
    else this.emit({type:'exit'});
  }

  async show(page) {
    if (!Object.hasOwn(pages,page)) throw new Error('请从托盘选择入口。');
    if (!await this.ready(true)) return;
    const url=this.manager ? loginPage(this.manager,page) : origin+pages[page];
    try { await this.open(url); }
    catch { throw new Error('主库仍在运行，请检查默认浏览器后再点托盘图标。'); }
    this.emit({type:'opened',page});
  }

  handle(action) {
    this.serial=this.serial.then(async ()=>{
      if (action==='dock') return this.ready(false);
      if (action==='refresh') return this.refresh();
      if (action==='stop' || action==='restart') return this.stop(action==='restart');
      if (action==='hide' && !this.manager) return this.emit({type:'exit'});
      return this.show(action);
    }).catch(async err=>{
      await this.refresh();
      // Never forward an exception with a nested URL, command line or launch link.
      const message=String(err?.message ?? '');
      const safe=/^[\u4e00-\u9fff「]/u.test(message) && !/https?:|token=|[\r\n]/i.test(message);
      this.emit({type:'notice',message:safe?message.slice(0,320):'暂时无法完成操作。请查看服务状态或工作台日志。'});
    });
    return this.serial;
  }
}

function main() {
  const lines=createInterface({input:process.stdin,terminal:false});
  let connected=true, decision;
  const emit=value=>{ if (connected) process.stdout.write(JSON.stringify(value)+'\n'); };
  const host=new WebTray({root:resolve(__dirname,'..'),emit,ask:box=>new Promise(answer=>{
    decision=answer;
    emit({type:'question',message:box.message+'\n\n'+box.detail+'\n\n是否'+box.buttons[0]+'？'});
  })});
  lines.on('line', action=>{
    if (decision && ['yes','no'].includes(action)) {
      const done=decision;
      decision=null;
      done(action==='yes');
    } else if (['dock','home','chat','service','stop','restart','refresh','hide'].includes(action)) {
      void host.handle(action);
    }
  });
  const disconnect=()=>{
    connected=false;
    decision?.(false);
    decision=null;
    // If the icon crashes, a running Hub is left intact. The next launch
    // verifies its lease, without touching drafts or interrupting work.
  };
  lines.on('close',disconnect);
  process.stdout.on('error',disconnect);
}
if (require.main===module) main();
module.exports={WebTray, loginPage, serviceRequest, waitClosed};
