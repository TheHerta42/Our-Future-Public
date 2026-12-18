import { createHash, randomUUID } from 'node:crypto';
import { constants, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { copyFile, lstat, mkdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { HubError } from '../store.mjs';
import { isModelId } from '../model-id.mjs';
import { installCloudProgress,readableBody } from '../cloud-progress.mjs';
import { openGeminiPage, until } from './gemini-cdp.mjs';
import { readPrefix, peerDigest } from './gemini-read-prefix.mjs';
import { filePrompt, fileSelection, projectReply } from './gemini-project-files.mjs';

export const SELECTORS = Object.freeze({
  mode: 'gem-segmented-button button,gem-segmented-button [role="button"],[role="tab"],[role="radio"],button[aria-pressed],button[aria-selected],button[aria-checked],mat-button-toggle button,[role="tablist"] button',
  editor: '[role="textbox"][contenteditable="true"],rich-textarea [contenteditable="true"],[contenteditable="plaintext-only"],[contenteditable="true"][data-placeholder],textarea,div.ql-editor[contenteditable="true"],[contenteditable="true"][aria-placeholder]',
  buttons: 'button,[role="button"]',
  answer: 'model-response message-content,model-response .markdown,.model-response-text .markdown,[data-message-author-role="model"]',
  state: 'button.remy-plan-pill,[data-task-status],task-progress-chip,[data-test-id*="progress-chip"]',
  attachment: 'a[download],button[aria-label*="Download"],button[aria-label*="下载"]',
  card: 'generated-file',
  exportButton: '[fonticonname="file_export"] button',
  menuItem: '[role="menuitem"]',
  modelTrigger: ':is(button,[role="button"],[role="combobox"],[tabindex="0"]):is([aria-haspopup],[data-test-id*="model-switch"],[data-test-id*="mode-switch"],[data-test-id="bard-mode-menu-button"],[data-test-id="model-picker-button"],[data-test-id="model-selector-button"])',
  modelMenu: '[role="menu"],[role="listbox"],[data-test-id="model-picker-menu"],[data-test-id="model-selector-menu"],[data-test-id="bard-mode-menu"]',
  explicitModelMenu: '[data-test-id="model-picker-menu"],[data-test-id="model-selector-menu"],[data-test-id="bard-mode-menu"]',
  modelPanel: '.cdk-overlay-pane,.mat-mdc-menu-panel,[role="dialog"],[popover],gem-menu,[data-radix-popper-content-wrapper],.mat-menu-panel,gem-model-picker-menu,mat-select-panel,mat-menu-content,[data-test-id*="mode-menu"],[data-test-id*="model-menu"]',
  modelChoice: 'mat-option,mat-radio-button,button,[role="button"],[role="radio"],[role="menuitemcheckbox"],.mat-mdc-menu-item,[role="menuitem"],[role="menuitemradio"],[role="option"],button[data-test-id^="model-option-"],button[data-test-id^="bard-mode-option-"],button[data-test-id^="model-selector-option-"],button[data-test-id^="mode-option-"]',
});
const ports = Object.freeze({ edge: 9222, chrome: 9223 });
const fail = (code, message) => new HubError(409, code, message);

// Runs in the owned tab. Select controls by role and accessible name on both UI locales.
export function inspectPage(sel, action, prompt, conversation, requestedModel, mayOpen = true) {
  if (conversation && location.pathname !== conversation) return null;
  const visible = selector => [...document.querySelectorAll(selector)].filter(e => e.getClientRects().length);
  const label = e => (e?.getAttribute('aria-label') || e?.innerText || '').trim();
  const buttons = visible(sel.buttons);
  const outsideChat=e=>!e.closest('user-query,model-response,[data-message-author-role],message-content,.markdown,[hidden],[aria-hidden="true"],[inert]');
  const isMode=(e,rx)=>[e.getAttribute('aria-label'),e.innerText,e.getAttribute('title')]
    .some(value=>rx.test((value||'').trim()));
  const taskName=e=>isMode(e,/^(?:(?:切换到|切換至|进入)?任[务務](?:模式)?|tasks?(?: mode)?)$/i);
  const hasChatPeer=e=>{
    let parent=e.parentElement;
    for(let n=0;n<3 && parent && parent!==document.body;n++,parent=parent.parentElement){
      if(parent.querySelector(sel.editor)) break;
      if([...parent.querySelectorAll(sel.buttons)].some(p=>p!==e && outsideChat(p) && p.getClientRects().length &&
        isMode(p,/^(对话|對話|聊天|Chat)(?:模式| mode)?$/iu))) return true;
    }
    return false;
  };
  const composerMode=e=>outsideChat(e) && taskName(e) &&
    !e.closest('nav,header,aside,[role="dialog"],[role="menu"],[role="navigation"]');
  const modes=visible(sel.mode).filter(composerMode);
  const plain=buttons.filter(e=>composerMode(e) && hasChatPeer(e));
  const mode=modes.length===1?modes[0]:!modes.length && plain.length===1?plain[0]:null;
  const hintOf=e=>['placeholder','aria-placeholder','aria-label','data-placeholder'].some(k=>
    /^(?:描述(?:一下)?(?:你的|您的)?任[务務]|Describe (?:a |your )?task)[.。…]*$/i.test(e.getAttribute(k)?.trim() ?? ''));
  const hintFor=e=>hintOf(e) || [...e.querySelectorAll('[aria-placeholder],[data-placeholder]')].some(hintOf);
  const editors=visible(sel.editor).filter(e=>outsideChat(e) && !e.disabled && !e.readOnly && !e.closest('nav,aside,header,[role="search"]'));
  const hinted=editors.filter(hintFor);
  const editor=hinted.length===1?hinted[0]:editors.length===1?editors[0]:null;
  const taskHint=editor && hintFor(editor);
  const off='[aria-pressed=false],[aria-selected=false],[aria-checked=false],[data-selected=false],[data-state=inactive]';
  const selected=Boolean(mode && !mode.matches(off) && (mode.matches('[aria-pressed=true],[aria-selected=true],[aria-checked=true]') ||
    mode.closest('.gem-segmented-button-selected,.mat-button-toggle-checked,[data-selected="true"],[data-state="active"],[data-state="checked"]') ||
    /(?:^|\s)(?:selected|active|(?:[\w-]+[-_])selected)(?:\s|$)/.test(mode.className||'') || taskHint));
  const sendCandidates = buttons.filter(e => outsideChat(e) && !e.closest('nav,header,aside,[role="dialog"],[role="menu"]') &&
    /^(发送(消息|提示|提示词|任务)?|傳送(訊息|任務)?|提交(任务)?|Send( message| prompt| task)?|Submit( task)?)(\s*[\(\（].*)?$/i.test(label(e)));
  const send=sendCandidates.length===1?sendCandidates[0]:null;
  const stop = buttons.find(e => /^(停止(回复|回答|生成|任务)?|Stop( response| generating| task)?)(\s*[\(\（].*)?$/i.test(label(e)));
  const answer = visible(sel.answer).at(-1);
  const states = visible(sel.state).filter(e=>outsideChat(e) || e.closest('model-response') &&
    e.closest('model-response')===answer?.closest('model-response') && !e.closest('message-content,.markdown'))
    .map(e => (e.getAttribute('data-task-status') || label(e)).trim());
  const hint = states.join(' ').slice(0,180);
  const login = buttons.some(e => /^(Sign in|登录|登入)$/i.test(label(e)));
  const canUse = e => !e.disabled && !e.closest('[hidden],[aria-hidden="true"],[aria-disabled="true"],fieldset[disabled]');
  // Read only the model picker for the active Tasks composer. Chat text, account
  // menus and subscription cards can contain the same words as a model.
  const withinMessage = e => e.closest('user-query,model-response,.markdown,[data-message-author-role],message-content');
  function modelId(element) {
    if (!element) return null;
    const title = element.querySelector('[data-test-id="model-name"],[data-test-id="mode-name"],.model-title,.mode-title,.model-name,.mode-name,.menu-item-name,[data-model-name]');
    let bareModel = null;
    const parts = [...element.querySelectorAll('span,div,strong,b,[class*="label"],[class*="title"]')].filter(e =>
      e.getClientRects().length && !e.closest('[aria-hidden="true"],[hidden],mat-icon,svg')).slice(0,14);
    for (const text of [title?.innerText, element.innerText, element.getAttribute('aria-label'), element.getAttribute('title'),
      ...parts.map(e=>e.innerText)]) {
      const name = text?.trim().split(/\r?\n/, 1)[0].trim()
        .replace(/^(?:(?:selected |current |choose |switch )?(?:model|mode)(?: picker| selector)?|当前模型|目前模型|模型选择器|选择模型|模型|模式)\s*[:：]\s*/i, '')
        .replace(/^(?:(?:切换|选择)(?:模型|模式)[，,。 ]*)?(?:当前|目前)(?:模型|模式|所选模型)?(?:是|为|為|[：:])?\s*/i,'')
        .replace(/(?:\s*(?:keyboard_arrow_down|arrow_drop_down|expand_more|check_circle|arrow_downward|⌄|▾|✓|✔|▼))+$/i,'')
        .replace(/\s+(?:[·•–—|]\s*)?(?:已选中|已选择|使用中|当前模型|selected|current model)$/i,'')
        .replace(/\s+/g,' ').trim();
      if (!name || name.length > 72) continue;
      const match = name.match(/^(?:(Gemini)(?:[- ](\d+(?:\.\d+)*))?[- ])?(Hydrogen|Neon|Argon|Carbon|Flash[ \u2010\u2011-]?Lite|Flash|Pro|Ultra|Fast|Thinking|Deep Think|Auto|(?:快速|思考|思维|推理|深度思考|自[动動]|專業|专业)(?:模式|版)?)(\s*[(（](?:low|medium|high|max|低|中|高)[)）])?$/i);
      if (match) {
        const [, brand, version, tier, level = ''] = match;
        const kind = /^flash[ \u2010\u2011-]?lite$/i.test(tier) ? 'Flash-Lite' :
          tier.toLowerCase().replace(/(^| )\w/g, c => c.toUpperCase());
        if (brand) return JSON.stringify(['Gemini Tasks', ['Gemini', version, kind + level].filter(Boolean).join(' ')]);
        bareModel ??= JSON.stringify(['Gemini Tasks', kind + level]);
      } else if (/^gemini[- ]\d+(?:\.\d+){0,3}(?:[- ][\p{L}\d][\p{L}\d.-]{0,20}){0,5}$/iu.test(name) &&
        !/\b(?:upgrade|locked|requires|plan)\b|升级|已锁定|需订阅/i.test(name)) {
        return JSON.stringify(['Gemini Tasks', name]);
      }
    }
    return bareModel;
  }
  function modelPicker() {
    const usable = e => !withinMessage(e) && canUse(e) &&
      !e.closest('nav,aside,header,[role="menu"],[role="listbox"],[role="navigation"],.cdk-overlay-pane,[role="dialog"]') &&
      !/(?:account|upgrade|google apps|profile|attach|订阅|升级|账号|帐户|账户|附件)/i.test(label(e));
    const controls = visible(sel.modelTrigger).filter(usable);
    const explicit = controls.filter(e =>
      /^(?:model-picker-button|bard-mode-menu-button|model-selector-button|(?:model|mode)-switch(?:er)?(?:-button)?)$/.test(e.getAttribute('data-test-id')||''));
    const triggers = explicit.length ? explicit : controls.filter(e =>
      /^(?:(?:open|change|choose|select|switch)(?: the)? (?:model|mode)(?: picker| menu| selector)?|model (?:picker|selector)|模型选择(?:器)?|打开模型(?:菜单|选择器)?|(?:选择|切换)(?:模型|模式))(?:[\s:：，,]|$)/i.test(label(e)) || modelId(e));
    if (triggers.length) return triggers.length===1 ? triggers[0] : null;
    // Some Tasks versions show only “Neon ⌄” between the editor and microphone.
    // Require the same composer or both geometric proximity and a model label.
    const box=editor?.getBoundingClientRect();
    const nearComposer=e=>{
      const hit=e.getBoundingClientRect();
      const shared=e.closest('form,input-area,rich-textarea,chat-input,task-input,[class*="input-area"],[class*="composer"],[data-test-id*="input-container"]');
      if(shared?.contains(editor)) return true;
      if (box?.width && hit.width && Math.abs(hit.top+hit.height/2-box.top-box.height/2)<135 &&
          hit.left>box.left-25 && hit.left<box.right+325) return true;
      return e.parentElement===editor?.parentElement && e.parentElement!==document.body;
    };
    const possible=visible('button,[role="button"],[role="combobox"],[tabindex="0"],[aria-haspopup="menu"],[aria-haspopup="listbox"],mat-select').filter(e =>
      usable(e) && nearComposer(e) && modelId(e) && !e.matches('[role="tab"],[type="submit"]'));
    const unique=possible.filter(e=>!possible.some(inner=>inner!==e && e.contains(inner)));
    return unique.length===1 ? unique[0] : null;
  }
  function modelChoices(picker) {
    const id = picker.getAttribute('aria-controls') || picker.getAttribute('aria-owns');
    const popup = id ? document.getElementById(id) : null;
    const choices = root => {
      const candidates=[...root.querySelectorAll(sel.modelChoice)].filter(e =>
        e!==picker && e.getClientRects().length && !withinMessage(e) && !e.contains(picker) && modelId(e));
      return candidates.filter(e=>!candidates.some(inner=>inner!==e && e.contains(inner)));
    };
    if (popup?.getClientRects().length) return choices(popup);
    const expanded = picker.getAttribute('aria-expanded');
    if (expanded === 'false') return null;
    const menus = visible(sel.modelMenu).filter(root => !withinMessage(root) &&
      (expanded === 'true' || root.matches(sel.explicitModelMenu) || root.getAttribute('aria-labelledby') === picker.id && !!picker.id))
      .map(choices).filter(items => items.length);
    if (menus.length) return menus.length === 1 ? menus[0] : null;
    if (mayOpen && expanded!=='true' && action!=='selectModel') return null;
    // An unlabelled portal belongs to the picker only when the current choice is
    // present next to another distinct model and there is one unambiguous panel.
    const current=modelId(picker);
    const panels=visible(sel.modelPanel+','+sel.modelMenu).filter(root=>!withinMessage(root) && !root.contains(picker))
      .map(choices).filter(list=>current && list.some(e=>modelId(e)===current) && list.some(e=>modelId(e)!==current));
    const groups=panels.filter((list,i)=>!panels.slice(0,i).some(other=>other.length===list.length && other.every(e=>list.includes(e))));
    if (groups.length) return groups.length===1 ? groups[0] : null;
    // Some menus omit the active item. Only trust such a list if the picker
    // reports an expanded state and a single model-specific panel is visible.
    if (expanded!=='true') return null;
    const specific=visible('[data-test-id*="model-menu"],[data-test-id*="mode-menu"],gem-model-picker-menu')
      .filter(root=>!withinMessage(root) && !root.contains(picker)).map(choices).filter(items=>items.length);
    return specific.length===1 ? specific[0] : null;
  }
  if (action === 'submissionModel') {
    const picker = selected && editor ? modelPicker() : null;
    const current = picker && modelId(picker);
    // Only an explicit effort value on this same picker is meaningful.
    const level = current && [picker.innerText,picker.getAttribute('aria-label'),picker.getAttribute('title')]
      .map(t=>t?.trim().match(/(?:\s|[·,，(（:：])(?:思考强度[：: ]*)?(低|中|高|low|medium|high|max)[）)]?$/i)?.[1]).find(Boolean);
    return {current, effort: level && ({低:'low',中:'medium',高:'high'}[level] ?? level.toLowerCase())};
  }
  if (action === 'currentModel') {
    const picker = selected && editor ? modelPicker() : null;
    return {current:picker ? modelId(picker) : null, note:!selected || !editor ? 'gemini_tasks_composer_pending' :
      !picker ? 'gemini_tasks_model_picker_unavailable' : 'gemini_tasks_current_only'};
  }
  if (action === 'modelList' || action === 'selectModel') {
    if (!selected || !editor) return null;
    const picker = modelPicker();
    if (!picker) return null;
    const current = modelId(picker);
    const choices = modelChoices(picker);
    if (!choices?.length) {
      if (action === 'selectModel' && current === requestedModel && picker.getAttribute('aria-expanded') !== 'true') return true;
      if (action === 'modelList' && mayOpen && picker.getAttribute('aria-expanded') !== 'true') {
        picker.click();
        return { opening: true };
      }
      return null;
    }
    const available = choices.filter(e => canUse(e) &&
      !e.closest('[data-locked="true"],[inert]') && !e.querySelector('[fonticon="lock"],[fonticonname="lock"],[data-locked="true"]') &&
      !/\b(?:upgrade|locked|requires.+plan)\b|升级|已锁定|需订阅|升級|已鎖定|需訂閱/i.test([e.innerText, label(e), e.title].join(' ')));
    if (action === 'modelList') return { current, candidates: [...new Set(available.map(modelId))] };
    const matches = available.filter(e => modelId(e) === requestedModel);
    if (matches.length !== 1) return null;
    if (current === requestedModel) picker.click();
    else matches[0].click();
    return null;
  }
  if (action === 'mode') {
    if (login) return 'login';
    if (!mode || (!editor && !mode.matches('[aria-pressed=true],[aria-selected=true],[aria-checked=true]') && !hasChatPeer(mode))) return false;
    if (selected) return 'selected';
    if (!mayOpen || !canUse(mode)) return false;
    mode.click();
    return 'clicked';
  }
  if (action === 'fill' || action === 'insertLong') {
    if (!editor || !selected) return false;
    if(action==='insertLong' && ((editor.value ?? editor.textContent ?? '').trim() ||
       visible('file-attachment,uploaded-file,[data-test-id="attachment-preview"],[data-test-id="file-preview"]').length)) return false;
    editor.focus();
    if (editor instanceof HTMLTextAreaElement) {
      editor.value = prompt;
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      // Gemini can restore an unsent draft into the newly owned tab.
      const range = document.createRange();
      range.selectNodeContents(editor);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      // A large multibyte insertText can block Chromium's editing thread
      // while it lays out every line separately. Offer the editor one plain
      // text paste. This event has no system clipboard or files attached.
      if(action==='fill' && prompt.length>32000 && typeof DataTransfer==='function' && typeof ClipboardEvent==='function') {
        let event;
        try {
          const data=new DataTransfer();
          data.setData('text/plain',prompt);
          event=new ClipboardEvent('paste',{bubbles:true,cancelable:true,composed:true,clipboardData:data});
        } catch {}
        if(event) {
          editor.dispatchEvent(event);
          if(event.defaultPrevented || editor.textContent===prompt) return 'pasted';
          // No handler claimed the paste. Restore the selection before the
          // single ordinary text insertion. Neither branch clicks Send.
          range.selectNodeContents(editor);
          selection.removeAllRanges();
          selection.addRange(range);
        }
      }
      if (!document.execCommand('insertText', false, prompt)) return false;
    }
    return true;
  }
  if (action === 'ready' || action === 'send' || action === 'verification') {
    // Quill's innerText can collapse runs of spaces or insert extra paragraph
    // breaks. Read the actual text nodes of plain paragraphs first. Reject
    // extra text, missing lines and any change beyond browser layout spaces.
    const blocks = [...(editor?.children ?? [])];
    const blockText = p => {
      if(p.innerHTML.toLowerCase()==='<br>') return '';
      return p.childElementCount===0 ? p.textContent : p.innerText;
    };
    const text=blocks.length && blocks.every(p=>p.tagName==='P' || p.tagName==='DIV') &&
      [...editor.childNodes].every(n=>n.nodeType===1)
      ? blocks.map(blockText).join('\n') : editor?.value ?? editor?.innerText ?? '';
    const normalize=s=>s.replaceAll('\r\n','\n').trim();
    const expected=normalize(prompt), actual=normalize(text);
    const equal=actual===expected || (editor?.isContentEditable && !expected.includes('\u00a0') &&
      actual.replaceAll('\u00a0',' ')===expected);
    const problem=!selected?'mode':!editor?'editor':!equal?'content':!send?'button':
      !canUse(send)?'disabled':requestedModel && modelId(modelPicker())!==requestedModel?'model':null;
    if(action==='verification') return {problem,expected:expected.length,actual:actual.length};
    if(problem) return false;
    if (action === 'send') send.click();
    return true;
  }
  if (action === 'stop') { if (stop) stop.click(); return !!stop; }
  let text = answer?.innerText?.trim() || '';
  // A single fenced JSON response keeps math, SVG and backslashes out of
  // the page's rich-text renderer. Ignore only the code block's own chrome.
  // Do not promote a snippet inside an explanation into a tool request.
  const blocks=answer?.querySelectorAll?.('pre') ?? [];
  if(blocks.length===1) {
    const raw=(blocks[0].innerText ?? '').trim();
    const offset=raw && text.indexOf(raw);
    if(offset>=0 && raw.startsWith('{') && raw.endsWith('}') &&
        /^(?:json|copy(?: code)?|复制(?:代码)?|複製(?:程式碼)?|\s)*$/i.test(text.slice(0,offset)) &&
        !text.slice(offset+raw.length).trim()) text=raw;
  }
  const busy = !!stop || states.some(s => /^(working|running|in progress|进行中|正在执行)$/i.test(s));
  const terminal = states.find(s => /^(failed|cancelled|canceled|stopped|已取消|已停止|失败|执行失败)$/i.test(s));
  const finished = !busy && !terminal && states.some(s => /^(?:(?:任务|任務)\s*)?(?:done|(?:task )?completed|complete|已完成|完成)(?:\s*[·•]\s*\d+\s*(?:秒|分钟|s|min))?$/i.test(s));
  const complete = finished && !!text;
  const container = answer?.closest('model-response') ?? answer;
  const cards = [...(container?.querySelectorAll(sel.card) ?? [])];
  if (action === 'cards') return cards.length;
  if (action === 'export') {
    const card = cards[prompt];
    const direct = card?.querySelector(sel.attachment);
    const menu = card?.querySelector(sel.exportButton);
    if (direct) { direct.click(); return 'direct'; }
    if (!menu) return false;
    if (menu.getAttribute('aria-expanded') !== 'true') menu.click();
    return 'menu';
  }
  if (action === 'downloadMenu') {
    const menu = cards[prompt]?.querySelector(sel.exportButton);
    const popup = document.getElementById(menu?.getAttribute('aria-controls'));
    const option = [...(popup?.querySelectorAll(sel.menuItem) ?? [])].find(e => /^(下载|下載|Download)( file)?$/i.test(label(e)));
    if (option) (option.querySelector('.label') ?? option).click();
    return !!option;
  }
  if (action === 'download') {
    const links = [...(container?.querySelectorAll(sel.attachment) ?? [])].filter(e =>
      !e.closest(sel.card) && e.getClientRects().length && (e.matches('a[download]') || /^(下载|Download)( file| attachment|文件|附件)?$/i.test(label(e))));
    for (const link of links) link.click();
    return links.length;
  }
  return { status: terminal ? (/cancel|stop|取消|停止/i.test(terminal) ? 'cancelled' : 'failed') : complete ? 'done' : 'running',
    busy, hasText:!!text, progressHint: hint || (busy ? 'Gemini 正在处理任务' : ''), finished, conversation: location.pathname, ...(complete && { text }),
    ...(!complete && !terminal && text && text.length<=262144 && text.includes('"body"') && {candidate:text}) };
}

export async function attachGeminiTask({ slot, downloadDir, targetId, conversation, probeOnly = false }) {
  let page;
  try { page = await openGeminiPage(ports[slot], targetId, conversation); }
  catch (error) {
    if (!targetId || !conversation || !/target.*(not found|given id)|No target/i.test(error.message)) throw error;
    page = await openGeminiPage(ports[slot], undefined, conversation);
  }
  const inspect = (action, prompt, model, mayOpen = true) => page.evaluate(inspectPage, SELECTORS, action, prompt, conversation, model, mayOpen)
    .catch(error => { throw new Error('Gemini 网页 ' + action + '：' + error.message, { cause: error }); });
  // An animated popup may take several frames to mount. Opening it repeatedly
  // closes it again on clients without aria-expanded.
  async function enterTasks(signal, timeoutMs) {
    let mayClick = true;
    return until(async () => {
      const mode = await inspect('mode', null, null, mayClick);
      if (mode === 'clicked') { mayClick = false; return false; }
      return mode;
    }, signal, timeoutMs);
  }
  async function readyFor(action, signal, code, payload, model) {
    try { return await until(() => inspect(action, payload, model), signal, payload?.length>32000 ? 30000 : 15000); }
    catch (error) {
      if (error.message !== 'Gemini 网页控件未在时限内就绪。') throw error;
      if(action==='ready') {
        const result=await inspect('verification',payload,model);
        if(result && !result.problem) return true;
        const detail=result?.problem==='content' ? '正文未对齐（网页 '+result.actual+' 字符，应为 '+result.expected+' 字符）' :
          ({editor:'找不到输入框',mode:'任务模式未就绪',model:'所选模型无法确认',button:'发送按钮不明确',disabled:'发送按钮尚不可用'})[result?.problem];
        const issue=fail(code,'Gemini '+(detail ?? '任务页未就绪')+'，未发送。');
        issue.preflight=result?.problem;
        throw issue;
      }
      throw fail(code, 'Gemini 任务页尚未准备好，未提交。');
    }
  }
  function readMenu(signal) {
    let mayOpen = true;
    return until(async () => {
      const result = await inspect('modelList', null, null, mayOpen);
      if (!result?.opening) return result;
      mayOpen = false;
      return null;
    }, signal, 6500);
  }
  if (probeOnly) {
    return {
      async modelCapabilities(signal) {
        const mode = await enterTasks(signal, 18000).catch(error => {
          signal?.throwIfAborted();
          if (error.message !== 'Gemini 网页控件未在时限内就绪。') throw error;
          return null;
        });
        if (!mode) return { authStatus: 'unknown', note: 'gemini_tasks_page_unavailable', candidates: [] };
        if (mode === 'login') return { authStatus: 'login_required', current: null, candidates: [] };
        const options = await readMenu(signal).catch(error => {
          signal?.throwIfAborted();
          if (error.message !== 'Gemini 网页控件未在时限内就绪。') throw error;
          return null;
        });
        const actual = options?.candidates?.length ? options : { candidates:[], ...await inspect('currentModel') };
        return { authStatus: 'authenticated', ...actual };
      },
      close: page.close,
    };
  }
  const downloads = new Map();
  const frames = new Set();
  let reloaded = false;
  try {
    const { frameTree } = await page.pageCall('Page.getFrameTree');
    function track(tree) {
      frames.add(tree.frame.id);
      for (const child of tree.childFrames ?? []) track(child);
    }
    track(frameTree);
    page.events.add(event => {
      const p = event.params;
      if (event.method === 'Target.targetCreated' && (p.targetInfo.openerId === page.targetId || frames.has(p.targetInfo.openerFrameId))) {
        frames.add(p.targetInfo.targetId);
      }
      if (event.sessionId === page.sessionId && event.method === 'Page.frameAttached' && frames.has(p.parentFrameId)) frames.add(p.frameId);
      if (event.method === 'Browser.downloadWillBegin' && frames.has(p.frameId) && /^[\da-f-]{36}$/i.test(p.guid)) {
        downloads.set(p.guid, { guid: p.guid, name: p.suggestedFilename, state: 'inProgress' });
      }
      if (event.method === 'Browser.downloadProgress' && downloads.has(p.guid)) downloads.get(p.guid).state = p.state;
    });
    await page.pageCall('Page.enable');
    await mkdir(downloadDir, { recursive: true });
    await page.setDownloads('allowAndName', downloadDir);
    return {
      targetId: page.targetId,
      async submit(prompt, signal, beforeSend, requestedModel) {
        await page.pageCall('Page.bringToFront');
        const mode = await enterTasks(signal, 30000).catch(error => {
          if (error.message !== 'Gemini 网页控件未在时限内就绪。') throw error;
          throw fail('GEMINI_TASKS_LOAD_TIMEOUT', '等待任务页超时，未提交。');
        });
        if (mode === 'login') throw fail('GEMINI_LOGIN_REQUIRED', '请先在专用浏览器登录 Gemini。');
        if (requestedModel) {
          try {
            const current = await inspect('currentModel');
            if (current?.current !== requestedModel) {
              const offered = await readMenu(signal);
              if (!offered.candidates.includes(requestedModel)) throw Error('Gemini 网页未提供所选模型。');
              await until(() => inspect('selectModel', null, requestedModel), signal, 4500);
            }
          }
          catch {
            signal?.throwIfAborted();
            throw fail('GEMINI_MODEL_UNAVAILABLE', '选定的 Gemini Tasks 模型在当前账号不可用或未能确认。');
          }
        }
        try {
          const filled=await readyFor('fill', signal, 'GEMINI_TASKS_EDITOR_TIMEOUT', prompt);
          if(filled==='pasted') {
            // A cancelled paste with no content is not a send. Some editors
            // handle it asynchronously. Only use ordinary insertion on a
            // still-empty composer in the selected Tasks mode.
            const present=await until(async()=>{
              const v=await inspect('verification',prompt,requestedModel);
              return v && (v.problem!=='content' || v.actual>0);
            },signal,4000).catch(error=>{
              if(error.message!=='Gemini 网页控件未在时限内就绪。') throw error;
              return false;
            });
            if(!present) {
              const v=await inspect('verification',prompt,requestedModel);
              if(v?.problem==='content' && v.actual===0) await readyFor('insertLong',signal,'GEMINI_TASKS_EDITOR_TIMEOUT',prompt);
            }
          }
        } catch(error) {
          if(/CDP 超时 Runtime.evaluate/.test(error.message)) throw fail('GEMINI_TASKS_EDITOR_TIMEOUT','等待输入框写入长文超时，未发送。');
          throw error;
        }
        await readyFor('ready', signal, 'GEMINI_TASKS_SEND_TIMEOUT', prompt, requestedModel);
        signal.throwIfAborted();
        const selection=await inspect('submissionModel').catch(()=>null);
        signal.throwIfAborted();
        beforeSend();
        if (!await inspect('send', prompt, requestedModel)) throw fail('GEMINI_DOM_CHANGED', '发送前任务模式、模型、正文或提交控件已变化。');
        return selection;
      },
      async read() {
        const state = await inspect('state');
        if (!conversation && /^\/app\/[a-f0-9]+$/i.test(state?.conversation ?? '')) conversation = state.conversation;
        // A background tab can retain animation placeholders after the task has
        // finished. Reopen the saved response once to hydrate its generated files.
        if (state?.finished && !reloaded && conversation && !state.text) {
          reloaded = true;
          await page.pageCall('Page.reload');
          return { status: 'running', finished:true, progressHint: '正在读取已完成的任务', conversation };
        }
        return state;
      },
      async collect(signal) {
        const existing = downloads.size;
        let expected = await inspect('download');
        if (expected === null) throw fail('GEMINI_DOM_CHANGED', '下载时已离开 Gemini 页面。');
        const cards = await inspect('cards');
        if (cards) await page.pageCall('Page.bringToFront');
        for (let i = 0; i < cards; i++) {
          const kind = await until(() => inspect('export',i),signal,15000);
          if (kind === 'menu') await until(() => inspect('downloadMenu',i),signal);
          expected++;
          await until(() => downloads.size >= existing + expected,signal,20000);
        }
        if (expected || existing) await until(() => {
          if ([...downloads.values()].some(d => d.state === 'canceled')) throw Error('Gemini 附件下载被取消。');
          return downloads.size >= existing + expected && [...downloads.values()].every(d => d.state === 'completed');
        }, signal, 90_000);
        return [...downloads.values()].map(({ guid, name }) => ({ guid, name }));
      },
      async cancel() {
        const state = await until(() => inspect('state'),undefined,4000).catch(() => null);
        if (state && (state.status !== 'running' || state.finished)) return true;
        if (!await inspect('stop')) return false;
        return !!await until(async () => {
          const state = await inspect('state');
          return state && (state.status !== 'running' || state.finished);
        }, undefined, 4000).catch(() => false);
      },
      async close() {
        try { await page.setDownloads('default'); } finally { await page.close(); }
      },
      disconnect: page.disconnect,
    };
  } catch (error) {
    await page.close().catch(() => {});
    throw error;
  }
}

const sensitivePatterns = [
  [/(?:\bsk-[\w-]{4,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}|-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|AIza)[\w-]{10,})/i, '密钥'],
  [/(?:api[_-]?key|access[_-]?token|password|authorization)["']?\s*[:=]\s*\S+|\bBearer\s+[\w.-]+/i, '凭证'],
  [/(?:^|[\\/])(?:\.ssh|\.aws|\.codex|\.gnupg|\.gemini|AppData|\.env(?:\.[\w.-]+)?|id_rsa|id_ed25519)(?=$|[\\/\s"'，。])|[\\/]backend[\\/]data[\\/]|[\\/]etc[\\/](?:shadow|passwd)\b|\.directory-grants\.json\b/i, '敏感路径'],
];

export const containsSensitiveContent = input => sensitivePatterns.some(([pattern]) => pattern.test(input));

export function createGeminiDriver({ store, execution, approvals, permissions, filename, runRoot, browser = attachGeminiTask, downloadDir }) {
  const db = store.db;
  const configPath = filename === ':memory:' ? null : filename + '.gemini-web.json';
  let config = { activeSlot: 'edge', slots: ports, downloadDir: downloadDir ?? resolve(import.meta.dirname, '../../workspace/gemini-downloads'),
    maxTasksPerWorkflowTask: 3, pollIntervalMs: 3000 };
  function saveConfig(next) {
    if (configPath) {
      const tmp = configPath + '.' + randomUUID() + '.tmp';
      writeFileSync(tmp, JSON.stringify(next, null, 2), { flag: 'wx' });
      renameSync(tmp, configPath);
    }
    config = next;
  }
  if (configPath && existsSync(configPath)) {
    const saved = JSON.parse(readFileSync(configPath, 'utf8'));
    if (!Object.hasOwn(ports, saved.activeSlot) || !isAbsolute(saved.downloadDir) ||
        Object.keys(ports).some(key => saved.slots?.[key] !== ports[key]) ||
        saved.maxTasksPerWorkflowTask !== 3 || saved.pollIntervalMs !== 3000) throw Error('Gemini 槽位配置无效。');
    config = { ...config, activeSlot: saved.activeSlot, downloadDir: saved.downloadDir };
  } else if (configPath) saveConfig(config);
  db.exec(`CREATE TABLE IF NOT EXISTS gemini_web_tasks (
    id TEXT PRIMARY KEY, project TEXT NOT NULL, task TEXT NOT NULL, handoff TEXT NOT NULL,
    claim TEXT NOT NULL, run TEXT NOT NULL, request TEXT NOT NULL, digest TEXT NOT NULL,
    slot TEXT NOT NULL, submitted TEXT NOT NULL, state TEXT NOT NULL, target TEXT,
    counted INTEGER NOT NULL DEFAULT 0, response TEXT, files TEXT, UNIQUE(project,handoff,claim,request))`);
  db.exec('CREATE INDEX IF NOT EXISTS gemini_tasks_by_run ON gemini_web_tasks(run)');
  const update = db.prepare('UPDATE gemini_web_tasks SET state=? WHERE id=?');
  const jobs = new Map();
  if (!db.prepare("PRAGMA table_info('gemini_web_tasks')").all().some(column => column.name === 'conversation')) {
    db.exec('ALTER TABLE gemini_web_tasks ADD COLUMN conversation TEXT');
  }
  if (!db.prepare("PRAGMA table_info('gemini_web_tasks')").all().some(column => column.name === 'assistant')) {
    db.exec('ALTER TABLE gemini_web_tasks ADD COLUMN assistant TEXT');
  }
  if (!db.prepare("PRAGMA table_info('gemini_web_tasks')").all().some(column => column.name === 'peer')) {
    db.exec('ALTER TABLE gemini_web_tasks ADD COLUMN peer INTEGER NOT NULL DEFAULT 0');
  }
  // Sibling Hub databases share the same two physical browser profiles.
  const legacyLock = join(downloadDir ?? resolve(import.meta.dirname,'../../workspace/gemini-downloads'), '.hub-active');
  const slotLock = key => legacyLock + '-' + key;
  function lockBrowser(id, key) {
    const lockPath = slotLock(key);
    mkdirSync(dirname(lockPath),{recursive:true});
    if (existsSync(legacyLock)) throw fail('BUSY','另一个控制台仍在使用专用浏览器。');
    try { writeFileSync(lockPath,id,{flag:'wx'}); }
    catch (error) {
      if (error.code === 'EEXIST') throw fail('BUSY','专用浏览器已被另一项 Gemini 任务占用。');
      throw error;
    }
  }
  function unlockBrowser(id, lockPath) {
    try { if (readFileSync(lockPath,'utf8') === id) unlinkSync(lockPath); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const active = new Map();
  let closing = false;
  const observe=installCloudProgress(store);
  const modelProbes = new Map();
  const modelProbeController = new AbortController();
  function eligible(identity) {
    const r = identity.run;
    if (!r || identity.member === 'gemini' || r.purpose !== 'workflow' || r.step !== 'draft' || identity.signal?.aborted) return false;
    const item = execution.getHandoff(r.projectId, r.handoffId);
    const workflow = execution.workflow(r.projectId, r.taskId);
    const run = execution.getRun(r.runId);
    return item.purpose === 'workflow' && item.step === 'draft' && item.task_id === r.taskId &&
      item.recipient === identity.member && item.input_version === r.inputVersion && ['claimed','queued'].includes(item.status) &&
      run.handoff_id === item.handoff_id && !run.ended_at && workflow?.step === 'draft' && workflow.status === 'active';
  }
  function check(identity, args) {
    if (!eligible(identity)) throw fail('TOOL_FORBIDDEN', 'Gemini 仅供有效初拟运行使用。');
    const item = execution.getHandoff(args.projectId, args.handoffId);
    const claim = execution.validClaim(item, identity.member, { ...args, runId: identity.run.runId });
    const task = store.requireTask(args.projectId, item.task_id, identity.member, { active: true });
    if (claim.state !== 'active' || item.status !== 'claimed' || task.input_version !== item.input_version ||
        ['paused','pause_requested','cancelled','completed'].includes(task.status)) throw fail('CLAIM_CLOSED', '初拟领取已结束。');
    return item;
  }
  function busyRow(key) {
    return db.prepare("SELECT id,slot,state FROM gemini_web_tasks WHERE slot=? AND state IN ('preparing','running','uncertain') LIMIT 1").get(key);
  }
  function occupied(key) {
    return active.has(key) || !!busyRow(key) || existsSync(slotLock(key)) || existsSync(legacyLock);
  }
  function slot() {
    const busySlots={edge:occupied('edge'),chrome:occupied('chrome')};
    const pendingChecks={edge:busyRow('edge')?.state==='uncertain',chrome:busyRow('chrome')?.state==='uncertain'};
    return { ...config, busy:busySlots.edge || busySlots.chrome, busySlots,pendingChecks };
  }
  const lastCloudRun=db.prepare(`SELECT r.run_id,r.handoff_id,r.state,r.created_at,r.ended_at,
      json_extract(r.metadata,'$.effectiveModel') AS effective
    FROM handoffs h JOIN execution_runs r ON h.handoff_id=r.handoff_id
    WHERE h.project_id=? AND h.task_id=? AND h.recipient='gemini' AND h.input_version=?
    ORDER BY r.created_at DESC,r.rowid DESC LIMIT 1`);
  store.cloudHeld=key=>busyRow(key)?.state==='uncertain';
  store.cloudSlots=()=>({active:config.activeSlot,held:['edge','chrome'].filter(store.cloudHeld)});
  store.cloudRoute=task=>{
    const slot=task.gemini_slot ?? config.activeSlot;
    const last=lastCloudRun.get(task.project_id,task.task_id,task.input_version);
    const previous=last && store.cloudProgress(task.project_id,task.task_id,last.handoff_id,last.run_id,last.ended_at);
    const held=busyRow(slot);
    return {slot, busy:!!held || active.has(slot), pendingCheck:held?.state==='uncertain',
      ...(previous && {last:{...previous,handoffId:last.handoff_id,at:last.created_at,
        effectiveModel:isModelId(last.effective)?last.effective:null,runState:last.state}})};
  };
  function modelUnavailable(note) {
    return { probed: false, authStatus: 'unknown', defaultModel: null, candidates: [],
      switchSupported: false, managed: true, note };
  }
  async function modelCapabilities(requestedSlot, { refresh = false } = {}) {
    const targetSlot = requestedSlot ?? config.activeSlot;
    if (!Object.hasOwn(ports, targetSlot)) throw new HubError(400, 'INVALID_SLOT', '槽位须为 edge 或 chrome。');
    const existing = modelProbes.get(targetSlot);
    if (existing?.pending) return existing.pending;
    if (!refresh && existing && Date.now() - existing.at < (existing.result?.probed ? 180_000 : 20_000)) return existing.result;
    if (closing || occupied(targetSlot)) return modelUnavailable('gemini_tasks_busy');
    const pending = Promise.resolve().then(async () => {
      let page;
      let result = modelUnavailable('gemini_tasks_model_probe_failed');
      try {
        page = await browser({ slot: targetSlot, probeOnly: true });
        const signal = AbortSignal.any([modelProbeController.signal, AbortSignal.timeout(27000)]);
        const info = await page.modelCapabilities?.(signal);
        if (info?.note === 'gemini_tasks_page_unavailable') result = modelUnavailable(info.note);
        else if (info) {
          const candidates = info.authStatus !== 'login_required' && Array.isArray(info.candidates) ? [...new Set(info.candidates.filter(isModelId))] : [];
          const login = info.authStatus === 'login_required';
          result = { managed: true, probed: !login && candidates.length > 0, authStatus: login ? 'login_required' : 'authenticated',
            candidates, defaultModel: isModelId(info.current) ? info.current : null,
            switchSupported: !login && candidates.length > 0,
            note: candidates.length ? null : isModelId(info.current) ? 'gemini_tasks_current_only' :
              info.note==='gemini_tasks_composer_pending' ? info.note : 'gemini_tasks_model_picker_unavailable' };
        }
      } catch { /* Model discovery never sends a task. A missing picker leaves default mode available. */ }
      finally {
        await page?.close().catch(() => {});
        if (!closing) modelProbes.set(targetSlot, { result, at: Date.now() });
        else modelProbes.delete(targetSlot);
      }
      return result;
    });
    modelProbes.set(targetSlot, { pending });
    return pending;
  }
  function switchSlot(value) {
    if (!Object.hasOwn(ports, value)) throw fail('INVALID_SLOT', '槽位须为 edge 或 chrome。');
    // An unresolved Edge task must not be cancelled to select an idle Chrome
    // account. Never repoint live jobs or take over another installation's lock.
    if (slot().busy && (occupied(value) || active.size || !Object.keys(ports).some(key=>busyRow(key)?.state==='uncertain')))
      throw fail('BUSY', '已有 Gemini 任务占用槽位。');
    saveConfig({ ...config, activeSlot: value });
    return slot();
  }
  function confirmStopped(project,task,handoff,input) {
    // No HTTP, page automation, claim changes or retries. A human can release
    // exactly one lost browser lease after checking that exact page themselves.
    if(input?.confirmedStopped!==true || typeof input.runId!=='string' ||
        !Object.hasOwn(ports,input.slot) || Object.keys(input).some(k=>!['confirmedStopped','runId','slot'].includes(k)))
      throw fail('WEB_STOP_NOT_CONFIRMED','请先到对应账号核对原网页确实已经停止。');
    const current=store.requireTask(project,task,'user',{active:true});
    const row=db.prepare(`SELECT g.id,g.slot,g.state FROM gemini_web_tasks g
      JOIN handoffs h ON h.handoff_id=g.handoff AND h.project_id=g.project AND h.task_id=g.task AND h.claim_id=g.claim
      JOIN execution_runs r ON r.run_id=g.run AND r.handoff_id=h.handoff_id
      JOIN outbox o ON o.handoff_id=h.handoff_id AND o.run_id=g.run
      WHERE g.project=? AND g.task=? AND g.handoff=? AND h.input_version=? AND g.run=? AND g.slot=?
      AND h.status='reconciling' AND h.recipient='gemini' AND o.state='reconciling' AND r.state='reconciling'
      AND h.purpose='daily' AND g.peer=1 AND g.assistant IS NULL AND g.counted=1 AND g.response IS NULL
      ORDER BY g.rowid DESC LIMIT 1`).get(project,task,handoff,current.input_version,input.runId,input.slot);
    if(!row || active.has(input.slot) || !['uncertain','confirmed_stopped'].includes(row.state))
      throw fail('WEB_TASK_CHANGED','原单状态已变化，未释放其他账号或交办。');
    if(row.state==='uncertain') {
      if(busyRow(input.slot)?.id!==row.id) throw fail('WEB_TASK_CHANGED','浏览器占用已变化，请刷新。');
      store.transaction(()=>{
        update.run('confirmed_stopped',row.id);
        execution.publishActivity(execution.getHandoff(project,handoff),'waiting','gemini_stop_verified','已人工核对网页停止','仅解除账号占用，原交办仍待核对，未重派。');
        store.bumpTask(project,task);
      });
    }
    unlockBrowser(row.id,slotLock(row.slot));
    unlockBrowser(row.id,legacyLock);
    return {released:true,runId:input.runId};
  }
  const staging = id => join(config.downloadDir, id);
  const archive = row => join(runRoot, row.run, 'gemini-artifacts', row.id);
  const submitted = row => ({ geminiTaskId: row.id, slot: row.slot, status: 'running', submittedAt: row.submitted });
  function setState(job, state) {
    update.run(state, job.row.id);
    job.row.state = state;
    job.changed?.();
  }
  function release(job) {
    job.unsubscribe?.();
    if (job.assistant || (job.peerSlot && job.row.state !== 'done')) jobs.delete(job.row.id);
    if (active.get(job.row.slot) === job) active.delete(job.row.slot);
  }
  function valid(job) {
    if (closing || job.controller.signal.aborted) throw fail('GEMINI_CANCELLED', 'Gemini 任务已中断。');
    if (job.directory) permissions.checkDirectory(job.row.project, job.directory);
    if (job.peerSlot) return peerClaim(job.identity, job.args);
    if (job.assistant) return checkAssistant(job.row.project, job.row.task, job.assistant);
    return check(job.identity, job.args);
  }
  function checkAssistant(project, taskId, assignment) {
    const task = store.requireTask(project, taskId, 'user', { active: true });
    if (task.mode !== 'daily' || task.input_version !== assignment.expectedVersion ||
        ['paused','pause_requested','cancelled','needs_review','awaiting_decisions'].includes(task.status)) {
      throw fail('GEMINI_ASSIGNMENT_CLOSED', '请在当前版本的可用项目对话中交办文件。');
    }
    if (assignment.writeFiles.length && permissions.config(project, taskId)?.executor_restricted) {
      throw fail('EXECUTOR_REQUIRED', '此事项已将写入权限限定给指定执行者。');
    }
    return task;
  }
  async function end(job, state, stop = false) {
    if (stop && job.row.counted && job.page) {
      const stopped = await job.page.cancel().catch(() => false);
      if (!stopped) state = 'uncertain';
    }
    if (state === 'uncertain') {
      if(job.peerSlot && job.row.conversation && job.preview) {
        db.prepare('INSERT OR IGNORE INTO gemini_web_previews VALUES (?,?,?)')
          .run(job.row.id,job.preview.text,job.preview.at);
      }
      job.page?.disconnect?.();
    }
    else await job.page?.close().catch(() => {});
    setState(job, state);
    if (state !== 'uncertain') unlockBrowser(job.row.id,slotLock(job.row.slot));
    release(job);
  }
  async function monitor(job) {
    try {
      while (true) {
        valid(job);
        const observation = await job.page.read();
        if (!observation) throw Error('任务标签已离开 Gemini。');
        if (!job.row.conversation && /^\/app\/[a-f0-9]+$/i.test(observation.conversation ?? '')) {
          db.prepare('UPDATE gemini_web_tasks SET conversation=? WHERE id=?').run(observation.conversation,job.row.id);
          job.row.conversation = observation.conversation;
        }
        // Keep one bounded, structured, non-sensitive draft in memory. Only a
        // failed monitor can archive it. Do not read another tab or re-submit.
        if(job.peerSlot && job.row.conversation && observation.conversation===job.row.conversation &&
           observation.status==='running' && observation.candidate && observation.candidate!==job.candidate) {
          job.candidate=observation.candidate;
          const text=readableBody(observation.candidate);
          job.preview=text && !containsSensitiveContent(text)?{text,at:new Date().toISOString()}:undefined;
        }
        job.hint = observation.progressHint;
        const phase=observation.status==='done' ? 'answered' : observation.status!=='running' ? observation.status :
          observation.finished?'finishing':observation.hasText?'responding':observation.busy?'working':
          job.row.conversation?'linked':'unlinked';
        observe(job,phase);
        if (job.peerSlot && observation.status==='running') {
          // Refresh the open task on a milestone, never on a repeated poll.
          job.announced ??= new Set();
          const title={linked:'已识别网页会话',working:'正在网页处理',responding:'正在读取网页答复',finishing:'等待网页返回正文',
            unlinked:'尚未识别网页会话'}[phase];
          if(title && !job.announced.has(phase) && (phase!=='unlinked' || Date.now()-Date.parse(job.row.submitted)>90000)) {
            job.announced.add(phase);
            execution.publishActivity(job.item,'working','gemini_'+phase,title,
              phase==='unlinked'?'请在对应专用窗口确认任务状态，无需重发。':'等待本次提交的正式回执。');
          }
        }
        if (observation.status !== 'running') {
          if (observation.status === 'done' && job.assistant) {
            valid(job);
            const { summary, changes } = projectReply(observation.text, job.assistant.writeFiles, job.snapshots);
            if (changes.length) {
              const files = changes.map(change => ({ path: change.path,
                sha256: createHash('sha256').update(change.content).digest('hex'), base: change.baseSha256 }))
                .filter(file => file.sha256 !== file.base).map(({ path, sha256 }) => ({path, sha256}));
              db.prepare("UPDATE gemini_web_tasks SET state='applying',response=? WHERE id=?")
                .run(JSON.stringify({ directory: job.directory, summary, files }), job.row.id);
            }
            const files = changes.length ? permissions.projectOperations.applyPatch(job.directory,
              { changes, authorize: () => { valid(job); return true; } }).files : [];
            db.prepare("UPDATE gemini_web_tasks SET state='done',response=? WHERE id=?")
              .run(JSON.stringify({ summary, files }), job.row.id);
          } else if (observation.status === 'done') {
            const files = await job.page.collect(job.controller.signal);
            valid(job);
            db.prepare('UPDATE gemini_web_tasks SET response=? WHERE id=?')
              .run(JSON.stringify({ text: observation.text, files }), job.row.id);
          }
          await end(job, observation.status);
          return;
        }
        await delay(config.pollIntervalMs, undefined, { signal: job.controller.signal });
      }
    } catch (error) {
      job.hint = String(error.message);
      if (job.assistant) saveAssistantError(job, error);
      if (job.peerSlot && job.row.counted && (!job.controller.signal.aborted || closing ||
          job.identity.signal?.reason?.name==='TimeoutError'))
        await end(job,'uncertain');
      else await end(job, job.controller.signal.aborted ? 'cancelled' : 'failed', true);
    }
  }
  function startWatching(job) {
    job.unsubscribe = store.subscribeTimeline(job.row.project, job.row.task, () => {
      if (active.get(job.row.slot) !== job) return;
      try { valid(job); } catch { job.controller.abort(); }
    });
  }
  async function dispatch(job, prompt, title, signal, view) {
    try {
      let snapshots = [];
      if (job.readFiles.length) {
        if (!job.directory) throw fail('PROJECT_DIRECTORY_REQUIRED', '请先为此项目绑定工作目录。');
        valid(job);
        snapshots = job.readFiles.map(path => permissions.projectOperations.readProjectFile(job.directory, { path }));
        prompt = filePrompt(prompt, snapshots, job.assistant?.writeFiles);
        if (job.assistant) job.snapshots = snapshots.map(({path,sha256}) => ({path,sha256}));
      }
      const displayed=job.peerSlot && view ? view.text : prompt;
      const page=job.peerSlot && view?.pages?.find(p=>p.latest);
      if(page) execution.publishActivity(job.item,'working','gemini_project_excerpt',
        '已准备项目原文节选，按需补读', '本轮提供 '+page.shown+' 行节选，原文件 '+page.total+' 行。可指定行号继续读取。');
      const reasons = sensitivePatterns.filter(([rx]) => rx.test(prompt) || rx.test(displayed) || rx.test(title ?? '') ||
        snapshots.some(file => rx.test(file.path) || rx.test(file.text))).map(([,label]) => label);
      if (reasons.length && !await approvals.request(job.identity.run, { name: 'gemini_task_submit', title: '向 Gemini 发送本次提示词',
        reason: '检测到' + reasons.join('、') + '。允许将本次内容发送至 Gemini？', signal })) {
        throw fail('APPROVAL_DENIED', 'Gemini 外发审批被拒绝、取消或超时。');
      }
      valid(job);
      signal.throwIfAborted();
      job.page = await browser({ slot: job.row.slot, downloadDir: staging(job.row.id) });
      const pageModel = await job.page.submit(displayed, signal, () => {
        valid(job);
        signal.throwIfAborted();
        db.prepare("UPDATE gemini_web_tasks SET target=?,counted=1,state='running' WHERE id=?").run(job.page.targetId, job.row.id);
        Object.assign(job.row, { target: job.page.targetId, counted: 1, state: 'running' });
      }, job.requestedModel);
      observe(job,'sent',pageModel?.current,pageModel?.effort);
      valid(job);
      if (!job.assistant) execution.publishActivity(job.item, 'working', 'gemini_submitted',
        job.peerSlot ? '正在使用' + (job.peerSlot === 'edge' ? '账号一 · Edge' : '账号二 · Chrome') : '已提交 Gemini 初拟任务', job.row.id);
      job.monitor = monitor(job);
      return submitted(job.row);
    } catch (error) {
      job.hint = error.message;
      if (job.assistant) saveAssistantError(job, error);
      if(job.peerSlot && !job.row.counted && error.code==='GEMINI_TASKS_SEND_TIMEOUT' && error.preflight) {
        execution.publishActivity(job.item,'waiting','gemini_preflight','发送前核对未通过',error.message);
      }
      if (job.peerSlot && job.row.counted && (!job.controller.signal.aborted || closing ||
          job.identity.signal?.reason?.name==='TimeoutError'))
        await end(job,'uncertain');
      else await end(job, job.controller.signal.aborted ? 'cancelled' : 'failed', true);
      throw error instanceof HubError ? error : fail('GEMINI_SUBMIT_FAILED', 'Gemini 提交失败。' + error.message);
    }
  }
  function submit(identity, args) {
    const item = check(identity, args);
    const readFiles = fileSelection(args.projectFiles ?? []);
    return reserve(identity, item, args, readFiles);
  }
  function reserve(identity, item, args, readFiles, assistant = null, peerSlot = null) {
    const key = [args.prompt, args.title ?? null];
    if (readFiles.length || assistant) key.push(readFiles, assistant);
    if (args.requestedModel) key.push(args.requestedModel);
    const digest = peerSlot ? peerDigest(args.prompt,args.requestedModel) :
      createHash('sha256').update(JSON.stringify(key)).digest('hex');
    const prior = db.prepare('SELECT * FROM gemini_web_tasks WHERE project=? AND handoff=? AND claim=? AND request=?')
      .get(args.projectId, args.handoffId, args.claimId, args.requestId);
    if (prior) {
      if (prior.digest !== digest) throw fail('REQUEST_ID_CONFLICT', '此 requestId 已用于其他提示词。');
      if (assistant) return { geminiTaskId: prior.id };
      if (jobs.has(prior.id)) return jobs.get(prior.id).submission;
      if (prior.counted) return submitted(prior);
      throw fail('GEMINI_SUBMIT_FAILED', '先前的提交已结束。');
    }
    if(!peerSlot) store.requireDispatchAllowed(args.projectId,'gemini');
    const targetSlot=peerSlot ?? assistant?.slot ?? config.activeSlot;
    if (!Object.hasOwn(ports,targetSlot)) throw fail('INVALID_SLOT','请选择 Edge 或 Chrome。');
    if (peerSlot && store.cloudHeld(targetSlot)) throw fail('GEMINI_SLOT_HELD','该账号有未核对的上次提交，未发送本轮任务。');
    if (occupied(targetSlot)) throw fail('BUSY', '所选云端账号正忙，另一账号可以独立接单。');
    // The direct file-write interface owns the project until its pending patches are resolved.
    const conflicts = db.prepare("SELECT assistant FROM gemini_web_tasks WHERE project=? AND state IN ('preparing','running','applying','uncertain')")
      .all(args.projectId).some(row => assistant?.writeFiles?.length || row.assistant && JSON.parse(row.assistant).writeFiles?.length);
    if (conflicts) throw fail('BUSY','该项目有待核对的云端写入，完成后再试。');
    if (!peerSlot && db.prepare('SELECT count(*) AS n FROM gemini_web_tasks WHERE project=? AND task=? AND counted=1 AND peer=0')
      .get(args.projectId, item.task_id).n >= config.maxTasksPerWorkflowTask) throw fail('QUOTA_LIMIT', '本事项已提交三次 Gemini 任务。');
    const row = { id: randomUUID(), project: args.projectId, task: item.task_id, handoff: args.handoffId, claim: args.claimId,
      run: identity.run.runId, request: args.requestId, digest, slot: targetSlot, submitted: new Date().toISOString(), state: 'preparing' };
    db.prepare('INSERT INTO gemini_web_tasks(id,project,task,handoff,claim,run,request,digest,slot,submitted,state,assistant,peer) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(row.id,row.project,row.task,row.handoff,row.claim,row.run,row.request,row.digest,row.slot,row.submitted,row.state,
        assistant ? JSON.stringify(assistant) : null, peerSlot ? 1 : 0);
    try { lockBrowser(row.id,row.slot); } catch (error) {
      db.prepare('DELETE FROM gemini_web_tasks WHERE id=?').run(row.id);
      throw error;
    }
    const controller = new AbortController();
    // An ordinary HTTP disconnect after submit must never cancel a cloud job.
    const job = { row, item, args: { projectId: row.project, handoffId: row.handoff, claimId: row.claim }, requestedModel: args.requestedModel,
      identity: { member: identity.member, run: identity.run, ...(peerSlot && { signal: identity.signal }) }, controller, hint: '', assistant, peerSlot, readFiles, snapshots: [],
      directory: readFiles.length ? permissions?.directory(row.project) : null };
    active.set(row.slot,job);
    jobs.set(row.id, job);
    startWatching(job);
    const signal = identity.signal ? AbortSignal.any([identity.signal, controller.signal]) : controller.signal;
    job.submission = dispatch(job, args.prompt, args.title, signal, peerSlot ? args.view : undefined);
    if (assistant) {
      job.submission.catch(() => {}); // Operator reads the durable outcome, including pre-send failures.
      return { geminiTaskId: row.id };
    }
    // A synchronous read failure can release this slot before the await in
    // peerTurn resumes. Keep the actual job reference, including its status.
    return peerSlot ? job.submission.then(()=>job) : job.submission;
  }
  function saveAssistantError(job, error) {
    db.prepare('UPDATE gemini_web_tasks SET response=? WHERE id=?').run(JSON.stringify({ error: String(error.message).slice(0,1000) }), job.row.id);
  }
  function peerClaim(identity, args) {
    identity.signal?.throwIfAborted();
    const { run } = identity;
    if (identity.member !== 'gemini' || args.projectId !== run.projectId || args.handoffId !== run.handoffId) {
      throw fail('RUN_SCOPE', '此运行无法访问其他交办。');
    }
    return permissions.claim(run.projectId, 'gemini', { ...args, runId: run.runId }).item;
  }
  async function peerTurn(run, claimId, prompt, slot, signal, view) {
    const identity = { member: 'gemini', run, signal };
    const args = { projectId: run.projectId, handoffId: run.handoffId, claimId, requestId: randomUUID(), prompt, view,
      requestedModel: run.requestedModel };
    const item = peerClaim(identity, args);
    const job = await reserve(identity, item, args, [], null, slot);
    const geminiTaskId=job.row.id;
    const cancel = () => job.controller.abort();
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    try {
      await job.monitor;
      peerClaim(identity, args);
      if (job.row.state==='uncertain') throw fail('GEMINI_WEB_UNCONFIRMED','已记录提交，网页状态无法确认。已保留原单。');
      if (job.row.state !== 'done') throw fail('GEMINI_PEER_FAILED', job.hint || '网页任务未完成。');
      const row = db.prepare('SELECT * FROM gemini_web_tasks WHERE id=?').get(geminiTaskId);
      return await archiveResult(row, job, () => peerClaim(identity, args));
    } finally {
      signal.removeEventListener('abort', cancel);
      jobs.delete(geminiTaskId);
    }
  }
  function resumableReads(run,claimId,slot,signal) {
    const item=peerClaim({member:'gemini',run,signal},{...run,claimId});
    if(item.purpose!=='daily' || item.claim_id!==claimId) return;
    const prior=db.prepare(`SELECT run_id FROM execution_runs WHERE handoff_id=? AND
      rowid < (SELECT rowid FROM execution_runs WHERE run_id=?) ORDER BY rowid DESC LIMIT 1`).get(run.handoffId,run.runId);
    if(!prior) return;
    return readPrefix(db,runRoot,run.handoffId,prior.run_id,{verify:true,slot});
  }
  function readsRestored(run,claimId,slot,signal,prefix) {
    const current=peerClaim({member:'gemini',run,signal},{...run,claimId});
    execution.publishActivity(current,'working','gemini_reads_restored',
      '已核对 '+prefix.reads.length+' 次读取，继续未发送的这一轮',prefix.unsentId);
  }
  function previousReplies(run, claimId, slot, signal) {
    const item = peerClaim({ member: 'gemini', run, signal }, { ...run, claimId });
    // Gemini opens a fresh tab for every turn. Only the verified handoff's
    // session may supply its history, even if another role used this account.
    return db.prepare(`SELECT substr(h.body,1,1500) AS assignment,substr(json_extract(r.body,'$.body'),1,2500) AS reply
      FROM handoffs h JOIN execution_receipt_history r USING(handoff_id)
      JOIN project_connections p ON p.project_id=h.project_id
      WHERE h.project_id=? AND h.task_id=? AND h.input_version=? AND h.recipient='gemini' AND h.rowid>p.after_handoff
        AND h.session_scope=? AND (h.visible=1 OR (?=0 AND h.sender=?)) AND r.accepted=1 AND h.handoff_id<>?
        AND EXISTS(SELECT 1 FROM gemini_web_tasks g WHERE g.handoff=h.handoff_id AND g.peer=1 AND g.slot=? AND g.state='fetched')
      ORDER BY r.rowid DESC LIMIT 6`).all(item.project_id, item.task_id, item.input_version, item.session_scope,
        item.visible, item.sender, item.handoff_id, slot).reverse();
  }
  function assign(projectId, taskId, body) {
    if (!body || typeof body !== 'object' || Object.keys(body).some(k =>
      !['requestId','slot','prompt','projectFiles','writeFiles','expectedVersion','expectedDirectory'].includes(k)) ||
      !Object.hasOwn(ports, body.slot) || typeof body.prompt !== 'string' || !body.prompt.trim() ||
      body.prompt.length > 32000 || typeof body.requestId !== 'string' || !/^[\w-]{1,120}$/.test(body.requestId)) {
      throw new HubError(400, 'INVALID_ASSIGNMENT', '请提供有效的账号、交办内容和请求编号。');
    }
    const writeFiles = fileSelection(body.writeFiles ?? []);
    const readFiles = fileSelection([...new Set([...fileSelection(body.projectFiles ?? []), ...writeFiles])]);
    if (body.expectedDirectory !== undefined) {
      if (typeof body.expectedDirectory !== 'string' || !body.expectedDirectory.trim()) {
        throw new HubError(400,'INVALID_ASSIGNMENT','请核对项目目录。');
      }
      permissions.checkDirectory(projectId,body.expectedDirectory);
    }
    const assignment = { slot: body.slot, expectedVersion: body.expectedVersion, writeFiles,
      ...(body.expectedDirectory && {expectedDirectory:body.expectedDirectory}) };
    const item = checkAssistant(projectId, taskId, assignment);
    const run = { projectId, taskId, recipient: 'gemini-' + body.slot, runId: randomUUID() };
    return reserve({ member: run.recipient, run }, item, { projectId, handoffId: 'assistant:' + taskId,
      claimId: 'operator', requestId: body.requestId, prompt: body.prompt }, readFiles, assignment);
  }
  function assistantHistory(project, task) {
    store.requireTask(project, task);
    return db.prepare('SELECT id,slot,state,submitted,response FROM gemini_web_tasks WHERE project=? AND task=? AND assistant IS NOT NULL ORDER BY rowid DESC LIMIT 25')
      .all(project, task).map(row => ({ geminiTaskId: row.id, slot: row.slot, status: row.state, submittedAt: row.submitted,
        ...JSON.parse(row.response ?? '{}') }));
  }
  function lookup(identity, args) {
    check(identity, args);
    const row = db.prepare('SELECT * FROM gemini_web_tasks WHERE id=? AND project=? AND handoff=? AND claim=? AND run=?')
      .get(args.geminiTaskId,args.projectId,args.handoffId,args.claimId,identity.run.runId);
    if (!row) throw fail('GEMINI_TASK_NOT_FOUND', '此领取下没有这个 Gemini 任务。');
    return row;
  }
  async function status(identity, args) {
    const row = lookup(identity, args);
    const job = jobs.get(row.id);
    const wait = args.waitSec ?? 15;
    if (job && row.state === 'running' && wait > 0) {
      const timeout = AbortSignal.timeout(Math.ceil(wait * 1000));
      const signals = [timeout,job.controller.signal,identity.signal].filter(Boolean);
      const signal = AbortSignal.any(signals);
      await new Promise(done => {
        const finish = () => { signal.removeEventListener('abort', finish); job.waiters.delete(finish); done(); };
        job.waiters ??= new Set();
        job.changed = () => { for (const wake of job.waiters) wake(); };
        job.waiters.add(finish);
        if (signal.aborted) finish();
        else signal.addEventListener('abort', finish, { once: true });
      });
    }
    const current = job?.row.state ?? row.state;
    return { geminiTaskId: row.id, status: job?.controller.signal.aborted ? 'cancelled' :
      ({ fetched:'done', uncertain:'failed', preparing:'running' }[current] ?? current),
      elapsedSec: Math.floor((Date.now() - Date.parse(row.submitted)) / 1000),
      progressHint: current === 'uncertain' ? '云端停止未确认，槽位仍被锁定。' : job?.hint || '' };
  }
  async function fetchResult(identity, args) {
    const row = lookup(identity, args);
    return archiveResult(row, jobs.get(row.id), () => check(identity, args));
  }
  async function archiveResult(row, job, verify) {
    if (!['done','fetched'].includes(row.state)) throw fail('GEMINI_NOT_DONE', '当前任务没有可领取的完成产物。');
    if (job?.fetching) return job.fetching;
    async function publish() {
      const { files: attachments, text } = JSON.parse(row.response);
      const dir = archive(row);
      const resultMarkdownPath = join(dir, 'result.md');
      const files = [];
      const names = new Set(['result.md']);
      if (row.state !== 'fetched') {
        await mkdir(dirname(dir), { recursive: true });
        const tmp = dir + '.' + randomUUID() + '.tmp';
        await mkdir(tmp);
        try {
          await writeFile(join(tmp, 'result.md'), text);
          for (const file of attachments) {
            if (!/^[\da-f-]{36}$/i.test(file.guid)) throw Error('下载标识无效。');
            let name = basename(file.name || 'attachment').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '') || 'attachment';
            if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name) || names.has(name.toLowerCase())) name = file.guid + '-' + name;
            names.add(name.toLowerCase());
            const src = join(staging(row.id), file.guid);
            if (!(await lstat(src)).isFile()) throw Error('下载附件格式无效。');
            await copyFile(src, join(tmp, name), constants.COPYFILE_EXCL);
            files.push(name);
          }
          const item = verify();
          if (!existsSync(dir)) renameSync(tmp, dir);
          store.transaction(() => {
            if (updateFetched.run(JSON.stringify(files),row.id).changes) {
              if(row.peer) execution.publishActivity(item,'working','gemini_reply_read','已读取网页回复，正在核对交办内容',row.id);
              else execution.publishActivity(item,'done','gemini_fetched','已收回 Gemini 初拟产物',row.id);
            }
          });
        } finally { await rm(tmp, { force: true, recursive: true }); }
      }
      verify();
      return { geminiTaskId: row.id, status: 'done', artifactDir: dir, resultMarkdownPath, files: row.files ? JSON.parse(row.files) : files, text };
    }
    const fetching = publish().finally(() => { if (job) delete job.fetching; });
    if (job) job.fetching = fetching;
    return fetching;
  }
  const updateFetched = db.prepare("UPDATE gemini_web_tasks SET files=?,state='fetched' WHERE id=? AND state='done'");
  function cancelTasksByWorkflowTask(project, task) {
    for (const job of active.values()) if (job.row.project === project && job.row.task === task) job.controller.abort();
  }
  async function close() {
    closing = true;
    modelProbeController.abort();
    await Promise.allSettled([...modelProbes.values()].map(entry => entry.pending).filter(Boolean));
    await Promise.all([...active.values()].map(async job=>{
      job.controller.abort();
      await job.submission?.catch(() => {});
      await job.monitor;
    }));
  }
  // A restart can safely clear pre-dispatch reservations. A cloud task whose send
  // was journaled must be stopped or observed terminal before another is submitted.
  async function recover() {
    // A crash between replacing project files and recording the receipt must
    // never replay the write. Compare the designated outputs with the journal.
    for (const row of db.prepare("SELECT id,project,response FROM gemini_web_tasks WHERE state='applying' AND assistant IS NOT NULL").all()) {
      const { directory, summary, files } = JSON.parse(row.response);
      let matches = false;
      try {
        permissions.checkDirectory(row.project, directory);
        matches = files.every(file => permissions.projectOperations.readProjectFile(directory, file).sha256 === file.sha256);
      } catch { /* A rebound directory or a changed path needs operator review. */ }
      const result = matches ? { summary, files } : { error: '写入时 Hub 中断，请核对原交办中的项目文件。' };
      db.prepare('UPDATE gemini_web_tasks SET state=?,response=? WHERE id=?')
        .run(matches ? 'done' : 'failed', JSON.stringify(result), row.id);
    }
    if (active.size) return;
    for (const lockPath of [legacyLock,...Object.keys(ports).map(slotLock)]) {
      let owner;
      try { owner = readFileSync(lockPath,'utf8'); } catch (error) { if (error.code==='ENOENT') continue; throw error; }
      const state = db.prepare('SELECT state FROM gemini_web_tasks WHERE id=?').get(owner)?.state;
      if (state && !['running','uncertain'].includes(state)) unlockBrowser(owner,lockPath);
    }
    db.exec("UPDATE gemini_web_tasks SET state='failed' WHERE state='preparing' AND counted=0");
    // Starting this service is never consent to click Stop or close a task tab.
    // Preserve the exact old attempt, and keep its own profile reserved.
    db.exec("UPDATE gemini_web_tasks SET state='uncertain' WHERE state='running' AND counted=1");
  }
  return { eligible, submit, status, fetch: fetchResult, slot, switchSlot, assign, assistantHistory, peerTurn, previousReplies, resumableReads, readsRestored,
    cancelTasksByWorkflowTask, recover, close, modelCapabilities, confirmStopped };
}
