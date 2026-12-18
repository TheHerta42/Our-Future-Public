// Offline DOM fixtures. No account, browser connection or external calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { inspectPage, SELECTORS } from './gemini-web-driver.mjs';
const { JSDOM } = createRequire(new URL('../../frontend/package.json', import.meta.url))('jsdom');

const route = label => JSON.stringify(['Gemini Tasks', label]);
function page(t, controls) {
  const dom = new JSDOM('<button aria-pressed="true">Tasks</button><textarea></textarea>' + controls);
  const { document, HTMLElement } = dom.window;
  Object.defineProperty(HTMLElement.prototype, 'innerText', { get() { return this.textContent; } });
  HTMLElement.prototype.getClientRects = function() { return this.closest('[hidden]') ? [] : [1]; };
  const old = globalThis.document;
  globalThis.document = document;
  t.after(() => { dom.window.close(); if (old) globalThis.document=old; else delete globalThis.document; });
  return document;
}

test('大段正文使用本页的一次纯文本粘贴，保留尖括号和多行，发送仍须另行核实',t=>{
  const doc=page(t,'<div role="textbox" contenteditable="true"></div><button aria-label="发送任务"></button>');
  doc.querySelector('textarea').remove();
  const editor=doc.querySelector('[role="textbox"]'), win=doc.defaultView;
  class ClipboardEvent extends win.Event {
    constructor(type,opts){super(type,opts);this.clipboardData=opts.clipboardData;}
  }
  class DataTransfer {
    setData(mime,content){assert.equal(mime,'text/plain');this.value=content;}
  }
  for(const [k,v] of Object.entries({window:win,HTMLTextAreaElement:win.HTMLTextAreaElement,ClipboardEvent,DataTransfer})){
    const prior=globalThis[k];globalThis[k]=v;
    t.after(()=>{if(prior===undefined) delete globalThis[k];else globalThis[k]=prior;});
  }
  const prompt='图文核对\n\n'+'<svg>中文🦊</svg>'.repeat(4200);
  let pastes=0,clicks=0;
  editor.addEventListener('paste',e=>{
    pastes++;e.preventDefault();
    const lines=e.clipboardData.value.split('\n').map(l=>{
      const p=doc.createElement('p');
      if(l) p.textContent=l;else p.append(doc.createElement('br'));
      return p;
    });
    editor.replaceChildren(...lines);
  });
  doc.addEventListener('click',()=>clicks++);
  doc.execCommand=()=>assert.fail('不得重复输入');
  assert.equal(inspectPage(SELECTORS,'fill',prompt),'pasted');
  assert.equal(inspectPage(SELECTORS,'insertLong',prompt),false);
  assert.equal(pastes,1);
  assert.equal(clicks,0);
  assert.equal(editor.querySelector('svg'),null);
  assert.equal(inspectPage(SELECTORS,'ready',prompt),true);
  assert.equal(inspectPage(SELECTORS,'send',prompt),true);
  assert.equal(clicks,1);
});

test('长正文按编辑器文本核验。网页排版空格可识别，少一字或发送按钮不可用均不点击',t=>{
  const doc=page(t,'<div role="textbox" contenteditable="true"></div><button aria-label="发送任务"></button>');
  doc.querySelector('textarea').remove();
  const editor=doc.querySelector('[role="textbox"]'),send=doc.querySelector('[aria-label="发送任务"]');
  Object.defineProperty(editor,'isContentEditable',{value:true});
  const first='测试  双空格'.repeat(9000), second='末尾🦊';
  editor.innerHTML='<p></p><p><br></p><p></p>';
  editor.firstChild.textContent=first.replaceAll('  ','\u00a0 ');
  editor.lastChild.textContent=second;
  const prompt=first+'\r\n\r\n'+second;
  let clicks=0;send.onclick=()=>clicks++;
  assert.equal(inspectPage(SELECTORS,'ready',prompt),true);
  send.disabled=true;
  assert.equal(inspectPage(SELECTORS,'verification',prompt).problem,'disabled');
  assert.equal(inspectPage(SELECTORS,'send',prompt),false);
  send.disabled=false;
  editor.lastChild.textContent='末尾';
  assert.equal(inspectPage(SELECTORS,'verification',prompt).problem,'content');
  assert.equal(inspectPage(SELECTORS,'send',prompt),false);
  assert.equal(clicks,0);
  editor.lastChild.textContent=second;
  assert.equal(inspectPage(SELECTORS,'send',prompt),true);
  assert.equal(clicks,1);
});

test('Gemini识别新版按钮和本地化菜单，忽略锁定、不可用、升级项及消息内元素', t => {
  const doc = page(t, `
    <model-response><button data-test-id="model-selector-button">Fast</button></model-response>
    <button data-test-id="model-selector-button" aria-controls="choices" aria-expanded="true">当前模型：Gemini 3.1 Pro</button>
    <section id="choices" role="listbox">
      <button role="option"><span class="model-title">Gemini 3.1 Pro</span>详细介绍</button>
      <button role="option">快速模式</button>
      <button data-test-id="model-selector-option-3">思考模式</button>
      <button role="option">Deep Think (High)</button>
      <button role="option" aria-disabled="true">Neon</button>
      <button role="option" aria-label="升级方案">Ultra</button>
      <button role="option" data-locked="true">Pro</button>
      <button role="option">个人资料</button>
    </section>`);
  let clicks = 0;
  doc.addEventListener('click', () => clicks++);
  assert.deepEqual(inspectPage(SELECTORS, 'modelList'), { current: route('Gemini 3.1 Pro'),
    candidates: ['Gemini 3.1 Pro','快速模式','思考模式','Deep Think (High)'].map(route) });
  assert.equal(clicks, 0);
});

test('缺少展开属性时只打开一次，不把账号选单或正文里的模型名当成可选模型', t => {
  const doc=page(t, `
    <button data-test-id="bard-mode-menu-button">Flash</button>
    <div role="menu"><button role="menuitem">Pro</button></div>
    <article class="markdown"><div data-test-id="model-picker-menu"><button role="option">Fast</button></div></article>
    <div data-test-id="model-selector-menu" hidden><button role="option">Hydrogen</button></div>`);
  let clicks=0;
  doc.addEventListener('click', () => clicks++);
  assert.deepEqual(inspectPage(SELECTORS, 'modelList'), {opening:true});
  assert.equal(inspectPage(SELECTORS, 'modelList',null,null,null,false),null);
  doc.querySelector('[hidden]').hidden=false;
  assert.deepEqual(inspectPage(SELECTORS, 'modelList',null,null,null,false),
    {current:route('Flash'),candidates:[route('Hydrogen')]});
  assert.equal(clicks,1);
});

test('多个模型选择器、非任务页或无编辑框时不点击、不猜测模型', t => {
  const doc=page(t, '<button data-test-id="model-selector-button">Pro</button><button data-test-id="model-picker-button">Fast</button>');
  let clicks=0;
  doc.addEventListener('click', () => clicks++);
  assert.equal(inspectPage(SELECTORS, 'modelList'),null);
  doc.querySelector('[data-test-id="model-picker-button"]').remove();
  doc.querySelector('[aria-pressed]').setAttribute('aria-pressed','false');
  assert.equal(inspectPage(SELECTORS, 'modelList'),null);
  doc.querySelector('[aria-pressed]').setAttribute('aria-pressed','true');
  doc.querySelector('textarea').remove();
  assert.equal(inspectPage(SELECTORS, 'modelList'),null);
  assert.equal(clicks,0);
});

test('任务输入框右侧只有 Neon 和箭头，能读到当前项并识别浮层里的真实选择',t=>{
  const doc=page(t,`
    <nav><button>Flash</button></nav><div class="composer">
    <button id="pick"><span>Neon</span><span aria-hidden="true">keyboard_arrow_down</span></button>
    <button aria-label="麦克风"></button></div>
    <div class="cdk-overlay-pane" hidden><button><span>Neon</span> 日常工作</button>
    <button role="menuitemcheckbox"><span>Argon</span> 深入分析</button>
    <button aria-disabled="true">Pro</button><button>设置</button></div>`);
  const picker=doc.querySelector('#pick');
  picker.before(doc.querySelector('textarea'));
  picker.onclick=()=>{doc.querySelector('.cdk-overlay-pane').hidden=false};
  assert.equal(inspectPage(SELECTORS,'currentModel').current,route('Neon'));
  assert.deepEqual(inspectPage(SELECTORS,'modelList'),{opening:true});
  assert.deepEqual(inspectPage(SELECTORS,'modelList',null,null,null,false),{current:route('Neon'),candidates:[route('Neon'),route('Argon')]});
  doc.querySelector('[role="menuitemcheckbox"]').onclick=()=>{
    picker.textContent='Argon';doc.querySelector('.cdk-overlay-pane').hidden=true;
  };
  inspectPage(SELECTORS,'selectModel',null,null,route('Argon'));
  assert.equal(inspectPage(SELECTORS,'selectModel',null,null,route('Argon')),true);
});
test('模型列表不可读时仍报告当前项，不从旁边的会员卡补全候选',t=>{
  const doc=page(t,'<div class="composer"><button>Neon</button></div><aside><button>Pro</button></aside>');
  doc.querySelector('.composer').prepend(doc.querySelector('textarea'));
  assert.deepEqual(inspectPage(SELECTORS,'currentModel'),{current:route('Neon'),note:'gemini_tasks_current_only'});
  assert.equal(inspectPage(SELECTORS,'modelList',null,null,null,false),null);
});

test('只有对话和任务两颗普通按钮时，按唯一的任务提示识别富文本输入区和 Neon', t=>{
  const doc=page(t,`
    <aside><textarea></textarea><button>任务</button></aside>
    <section class="composer"><div role="textbox" contenteditable="plaintext-only" aria-placeholder="描述任务"></div>
      <button><span>Neon</span><svg aria-hidden="true"></svg></button><button aria-label="语音输入"></button>
    </section><div class="mode"><button>对话</button><button>任务</button></div>
    <model-response><button>对话</button><button>任务</button><button>Flash</button></model-response>`);
  doc.querySelector('[aria-pressed]').remove();
  let clicks=0;
  doc.addEventListener('click',()=>clicks++);
  assert.equal(inspectPage(SELECTORS,'mode'),'selected');
  assert.equal(inspectPage(SELECTORS,'currentModel').current,route('Neon'));
  assert.equal(clicks,0);
  doc.querySelector('.mode button:last-child').setAttribute('aria-pressed','false');
  assert.equal(inspectPage(SELECTORS,'currentModel').current,null);
  assert.equal(inspectPage(SELECTORS,'modelList'),null);
  assert.equal(clicks,0);
});
