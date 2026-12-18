import { useEffect, useRef, useState } from 'react';
import { Cat, Check, Cloud, ContactRound, Fish, Gauge, Globe2, Laptop, RefreshCw, RotateCcw, Sparkles } from 'lucide-react';
import { tierName, type AssistantCard, type CardApi, type CardRecord, type Difficulty, type TierPreset } from '../api/delegations';
import type { AssistantMemberId as Member, RunnerModelCapabilities, TaskSummary } from '../types/hub';
import { isReasoningLevel } from '../types/hub';
import { getMemberProfile } from '../constants/members';
import { modelIdLabel } from '../lib/modelId';
import { modelAvailabilityNote } from '../lib/modelAvailability';
import { shortName } from '../lib/conversationRoute';
import type { LoadModelCapabilities } from './TaskModelFields';
import { effortFor, effortNames, effortNote } from './ReasoningSelect';
import { ModelInfoPanel } from './DispatchBrief';
import { WorkbenchDialog } from './WorkbenchDialog';
import './FreeMode.css';

const icons={codex:Sparkles,antigravity:Cat,deepseek:Fish,gemini:Cloud,workbuddy:Laptop,'workbuddy-intl':Globe2};
const tiers=Object.keys(tierName) as Difficulty[];
const hints={light:'摘录、整理',normal:'写作、分析',hard:'关键决策、实现'};
const fail=(error:unknown)=>error instanceof Error ? error.message : '暂时没有响应，请稍后再试。';
interface Props {
  api:CardApi; initial:Member; close:()=>void; task?:TaskSummary|null; load?:LoadModelCapabilities;
}
export function AssistantCards({api,initial,close,task,load}:Props) {
  const [records,setRecords]=useState<CardRecord[]>([]);
  const [active,select]=useState(initial);
  const [dirty,setDirty]=useState<AssistantCard>();
  const [saving,setSaving]=useState(false);
  const [info,say]=useState('');
  const [error,setError]=useState('');
  const [discard,setDiscard]=useState<Member|'close'>();
  const [retry,reload]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    setError('');
    void api.list(controller.signal).then(rows=>{if(!controller.signal.aborted)setRecords(rows);})
      .catch(e=>{if(!controller.signal.aborted)setError(fail(e));});
    return ()=>controller.abort();
  },[api,retry]);
  const record=records.find(r=>r.member===active);
  const card=dirty ?? record?.card;
  function change(patch:Partial<AssistantCard>) {
    if (!card) return;
    say('');setDiscard(undefined);
    const next={...card,...patch};
    setDirty(JSON.stringify(next)===JSON.stringify(record?.card)?undefined:next);
  }
  function move(next:Member|'close',confirmed=false) {
    if (saving) return;
    if (dirty && !confirmed) {setDiscard(next); return;}
    if (next==='close') {close();return;}
    say('');setError('');setDirty(undefined);setDiscard(undefined);select(next);
  }
  async function save() {
    if (!record || !dirty || saving) return;
    setError('');setSaving(true);
    try {
      const saved=await api.save({member:active,revision:record.revision,card:dirty});
      setRecords(old=>old.map(r=>r.member===saved.member?saved:r));setDirty(undefined);
      say('已保存，后续分工时生效');
      if (discard) move(discard,true);
    } catch(e) {setError(fail(e));}
    finally {setSaving(false);}
  }
  return <WorkbenchDialog wide title="助手人物卡" subtitle="自由模式会参考定位与擅长内容选人。设置在本机各项目间共用。" icon={ContactRound}
    onClose={()=>move('close')} busy={saving} closeLabel="关闭人物卡">
    {!card && !error && <p role="status">正在读取人物卡…</p>}
    {card && record && <div className="persona-edit">
      <div className="persona-nav" role="group" aria-label="选择人物卡">
        {records.map(({member:id})=>{
          const Icon=icons[id];
          return <button key={id} type="button" disabled={saving} aria-pressed={active===id}
            onClick={()=>id!==active && move(id)} title={getMemberProfile(id).engineLabel}><Icon size={16}/>{shortName(id)}</button>;
        })}
      </div>
      <fieldset disabled={saving} className="persona-body">
        <TierEditor key={JSON.stringify([active,task?.projectId,task?.taskId,task?.cloudRoute?.slot])} card={card} change={change} task={task} member={active} load={load}/>
        <div className="persona-pick">
          <label>角色定位<input maxLength={32} value={card.role} onChange={e=>change({role:e.target.value})}/></label>
          <label>自动邀请范围<select value={card.invite?card.maxDifficulty:'none'} onChange={e=>change(e.target.value==='none'?{invite:false}:{invite:true,maxDifficulty:e.target.value as Difficulty})}>
            <option value="light">仅轻量任务</option><option value="normal">轻量与常规</option>
            <option value="hard">所有难度</option><option value="none">仅我点名</option>
          </select></label>
        </div>
        <div className="persona-fields">
          <label>擅长什么<textarea maxLength={160} rows={2} value={card.skills} onChange={e=>change({skills:e.target.value})}/></label>
          <label>不适合什么<textarea maxLength={120} rows={2} value={card.avoid} onChange={e=>change({avoid:e.target.value})}/></label>
        </div>
        <label>做事方式与语气 <small>仅发给本人</small>
          <textarea rows={2} maxLength={480} value={card.style} onChange={e=>change({style:e.target.value})}/></label>
        <p>其他助手可见定位、擅长内容和接单范围。请勿填写隐私或密钥。人物卡无法增加文件权限。</p>
      </fieldset>
    </div>}
    <div className="persona-foot">
      {error && <div className="free-error" role="alert">{error}{!card && <button type="button" className="delegate-light" onClick={()=>reload(n=>n+1)}>重试</button>}</div>}
      {record && card && <>
        {discard ? <div className="persona-actions"><span>这张人物卡还没保存</span>
          <button type="button" className="delegate-link" disabled={saving} onClick={()=>setDiscard(undefined)}>继续编辑</button>
          <button type="button" className="delegate-light" disabled={saving} onClick={()=>move(discard,true)}>放弃修改</button></div>
        : <div className="persona-actions">
          <button type="button" className="delegate-link" disabled={saving} onClick={()=>change(record.defaults)}><RotateCcw size={14}/>恢复初始设定</button>
          <small role="status">{dirty?'修改待保存':info}</small></div>}
        <button type="button" disabled={!dirty || saving || !card.role.trim() || !card.skills.trim()} className="delegate-cta"
          onClick={()=>void save()}><Check size={15}/>{saving?'正在保存':discard?'保存并继续':'保存人物卡'}</button>
      </>}
    </div>
  </WorkbenchDialog>;
}

function TierEditor({member,task,load,card,change}:{member:Member;task?:TaskSummary|null;load?:LoadModelCapabilities;
  card:AssistantCard;change:(patch:Partial<AssistantCard>)=>void}) {
  const [caps,setCaps]=useState<RunnerModelCapabilities|null>();
  const [reading,setReading]=useState(false);
  const [error,setError]=useState('');
  const current=useRef<AbortController|null>(null);
  useEffect(()=>()=>current.current?.abort(),[]);
  async function read() {
    if (!load || reading) return;
    const controller=current.current=new AbortController();
    setReading(true);setError('');
    try {
      const slot=task?.cloudRoute?.slot ?? task?.geminiSlot;
      const result=await load(member,{signal:controller.signal,...(member==='gemini' && slot && {geminiSlot:slot})});
      if(!controller.signal.aborted) setCaps(result);
    } catch(e) {if(!controller.signal.aborted)setError(fail(e));}
    finally {if(!controller.signal.aborted)setReading(false);}
  }
  function setTier(level:Difficulty,value:TierPreset) {
    const next={...card.tiers};
    if(value.model || value.effort) next[level]=value;
    else delete next[level];
    change({tiers:next});
  }
  const models=caps?.probed && caps.switchSupported ? caps.candidates ?? [] : [];
  const count=Object.keys(card.tiers).length;
  const saved=task?.memberModels?.[member],effort=task?.memberEfforts?.[member];
  return <><ModelInfoPanel task={task} member={member} caps={caps}/>
  <details className="persona-tiers">
    <summary><Gauge size={17}/> 模型与思考强度 <small>{count?'已自定 '+count+' 档':'自动匹配'}</small></summary>
    <p>派给协作者时由发起人判断难度，没指定按常规。优先用本条设置，其次用事项设置，再看人物卡。自动强度优先选低、中、高，缺档时沿用可用档位或客户端。</p>
    {(saved || effort) && <p>这个事项已指定 {saved?modelIdLabel(saved):'客户端模型'}{effort?' · '+effortNames[effort]:''}</p>}
    <div className="persona-actions">
      <button type="button" disabled={reading || !load} className="delegate-light" onClick={()=>void read()}><RefreshCw size={14}/>{reading?'正在读取…':'读取可用模型'}</button>
      <small>{error || (!load?'选择项目后可读取模型。':caps===undefined?'按需读取当前项目的可选项。':models.length?'共 '+models.length+' 个可选模型':modelAvailabilityNote(caps) || '当前只支持客户端默认值。')}</small>
    </div>
    {tiers.map(level=>{
      const pref=card.tiers[level];
      const model=pref?.model ?? null;
      const picked=pref?.effort ?? null;
      const list=effortFor(caps,model)?.levels ?? [];
      const note=effortNote(member,picked);
      return <div key={level} className="persona-tier">
        <div><b>{tierName[level]}</b><small>{hints[level]}</small></div>
        <select value={model ?? ''} aria-label={tierName[level]+'任务模型'} disabled={!models.length && !model}
          onChange={e=>setTier(level,{model:e.target.value || null,effort:null})}>
          <option value="">跟随客户端</option>
          {model && !models.includes(model) && <option value={model} disabled>{modelIdLabel(model)}（待核对）</option>}
          {models.map(id=><option value={id} key={id}>{modelIdLabel(id)}</option>)}
        </select>
        <select value={picked ?? ''} aria-label={tierName[level]+'任务思考强度'} disabled={!list.length && !picked}
          onChange={e=>setTier(level,{model,effort:isReasoningLevel(e.target.value)?e.target.value:null})}>
          <option value="">{!list.length && caps?'随客户端':'自动强度'}</option>
          {picked && !list.includes(picked) && <option value={picked} disabled>{effortNames[picked]}（待核对）</option>}
          {list.map(id=><option key={id} value={id}>{effortNames[id]}</option>)}
        </select>
        {note && <small>{note}</small>}
      </div>;
    })}
    <p>自定档位不可用时，工作台会提示处理。仅文字的日常聊天沿用客户端模型。</p>
  </details></>;
}
