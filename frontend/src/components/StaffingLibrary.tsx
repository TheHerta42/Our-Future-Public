import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDown, ArrowLeft, ArrowUp, BookMarked, Check, ChevronRight, ListPlus, PencilLine, Plus,
  Sparkles, Trash2, Users, WandSparkles,
} from 'lucide-react';
import { getMemberProfile } from '../constants/members';
import { isMemberEffort, type AssistantMemberId } from '../types/hub';
import { effortNames } from './ReasoningSelect';
import { modelIdLabel } from '../lib/modelId';
import type { Staffing, StaffingRole, TeamMember, TeamRoster, RosterApi, RosterChange, TeamPlan, TeamRole } from '../types/team';
import { WorkbenchDialog } from './WorkbenchDialog';
import './StaffingLibrary.css';

const emptyRole=():StaffingRole=>({name:'',duty:''});
export const rosterMembers=(ids?:AssistantMemberId[]) =>
  (['codex','deepseek','gemini'] as TeamMember[]).filter(id=>!ids || ids.includes(id));
export const rosterLabel=(value:Staffing)=>value.name || value.roles.length+' 个自定岗位';
export const isFilled=(s:Staffing)=>s.roles.every(r=>r.name && r.duty && r.member);

// Select fields explicitly: a historical item may also carry receipts,
// session identifiers, errors, or evidence. None belong in reusable presets.
export function staffingCopy(s:Staffing):Staffing {
  return {...(s.name?.trim() && {name:s.name.trim()}),parallelism:s.parallelism,
    roles:s.roles.map(({name,duty,member,model,effort})=>({name:name.trim(),duty:duty.trim(),
      ...(member && {member}),...(member && model && {model}),...(isMemberEffort(member,effort) && {effort})}))};
}
export const positionsFrom=(roles:TeamRole[],parallelism:number)=>staffingCopy({roles,parallelism});
export function staffingPlan(s:Staffing,base:TeamPlan):TeamPlan {
  if (!isFilled(s)) throw Error('请让负责人补齐岗位。');
  return {...base,parallelism:s.parallelism,roles:s.roles.map(role=>({...role,member:role.member!,
    id:base.roles.find(old=>old.name===role.name)?.id ?? crypto.randomUUID()}))};
}

const examples:Staffing[]=[
  {name:'游戏策划',parallelism:2,roles:[
    {name:'剧情设计',duty:'梳理人物动机和关键选择，交一条可推进的主线。'},
    {name:'玩法设计',duty:'推演玩家操作与反馈，列出一条完整体验路径和可能卡住的地方。'},
  ]},
  {name:'写作与审校',parallelism:2,roles:[
    {name:'撰稿',duty:'按目标读者和篇幅要求，给出可直接使用的正文。'},
    {name:'审校',duty:'独立核对资料和关键表述，列出需要澄清的事实与用词建议。'},
  ]},
];

type Props={
  projectId:string;
  api?:RosterApi;
  members?:AssistantMemberId[];
  runnable?:AssistantMemberId[];
  current?:Staffing|null;
  initial?:Staffing;
  subtitle?:string;
  onUse?:(value:Staffing|null)=>void;
  onManual?:()=>void;
  onSaved?:(name:string)=>void;
  onClose:()=>void;
};
type Editing={source?:TeamRoster;draft:Staffing;dirty?:boolean};
type Intent={command:Omit<Extract<RosterChange,{action:'save'}>,'requestId'> | Omit<Extract<RosterChange,{action:'remove'}>,'requestId'>;use?:boolean};
const errorText=(e:unknown)=>e instanceof Error ? e.message : '连接中断，请重试。';

export function StaffingLibrary({projectId,api,members,runnable,current,initial,subtitle,onUse,onClose,onManual,onSaved}:Props) {
  const available=rosterMembers(members);
  const [list,setList]=useState<TeamRoster[]>([]);
  const [loading,setLoading]=useState(!!api && !initial);
  const [reload,setReload]=useState(0);
  const [query,setQuery]=useState('');
  const [busy,setBusy]=useState(false);
  const [issue,setIssue]=useState('');
  const [feedback,setFeedback]=useState('');
  const [edit,setEdit]=useState<Editing|undefined>(()=>initial ? {draft:staffingCopy(initial)} : undefined);
  const [index,setIndex]=useState(0);
  const [remove,setRemove]=useState<TeamRoster>();
  const [discard,setDiscard]=useState<'list'|'close'>();
  const pending=useRef<{signature:string;requestId:string}|undefined>(undefined);
  const writing=useRef<AbortController|null>(null);
  const nameInput=useRef<HTMLInputElement>(null);
  const editor=useRef<HTMLDivElement>(null);
  const draft=edit?.draft;
  const role=draft?.roles[index];
  useEffect(()=>{
    if (!api || initial) return;
    const controller=new AbortController();
    setLoading(true);
    void api.list(projectId,controller.signal).then(values=>{
      if (!controller.signal.aborted) setList(values);
    },e=>{if (!controller.signal.aborted) setIssue(errorText(e));})
      .finally(()=>{if (!controller.signal.aborted) setLoading(false);});
    return ()=>controller.abort();
  },[api,projectId,!!initial,reload]);
  useEffect(()=>()=>writing.current?.abort(),[]);
  function reset() {
    setIssue('');setRemove(undefined);setDiscard(undefined);setFeedback('');
  }
  function go(to:'list'|'close',force=false) {
    if (busy) return;
    if (!force && (remove || discard)) {setRemove(undefined);setDiscard(undefined);return;}
    if (edit?.dirty && !force) {setDiscard(to);return;}
    reset();
    if (to==='close' || initial) onClose();
    else {setEdit(undefined);setQuery('');}
  }
  function begin(s:Staffing,source?:TeamRoster) {
    reset();setEdit({draft:staffingCopy(s),source});setIndex(0);
    requestAnimationFrame(()=>editor.current?.querySelector<HTMLInputElement>('input')?.focus());
  }
  function change(next:Partial<Staffing>) {
    if (!edit) return;
    reset();setEdit({...edit,draft:{...edit.draft,...next},dirty:true});
  }
  function update(next:StaffingRole) {
    change({roles:draft!.roles.map((r,i)=>i===index ? next : r)});
  }
  function move(to:number) {
    const roles=[...draft!.roles];
    const [moved]=roles.splice(index,1);
    roles.splice(to,0,moved);
    change({roles});setIndex(to);
  }
  function validate(named:boolean) {
    const value=staffingCopy(draft!);
    if (named && !value.name) {setIssue('请给这套常用岗位起个名字。');editor.current?.querySelector<HTMLInputElement>('input')?.focus();return;}
    const names=new Set(['总策划','总策划讨论']);
    for(const [i,r] of value.roles.entries()){
      const problem=!r.name ? '请填写第 '+(i+1)+' 个岗位的名称。' : names.has(r.name)
        ? '「'+r.name+'」重复或与总策划重名，请换个名称。' : r.member && !available.includes(r.member)
          ? '「'+r.name+'」指定的助手未加入项目，请更换或交给负责人安排。' : '';
      if(problem){setIssue(problem);setIndex(i);requestAnimationFrame(()=>nameInput.current?.focus());return;}
      names.add(r.name);
    }
    return value;
  }
  async function write({command,use}:Intent) {
    if (!api || writing.current || loading) return;
    const controller=new AbortController();
    writing.current=controller;
    const signature=JSON.stringify(command);
    if (pending.current?.signature!==signature) pending.current={signature,requestId:crypto.randomUUID()};
    setBusy(true);setIssue('');setFeedback('');
    try {
      const next=await api.change(projectId,{...command,requestId:pending.current.requestId},controller.signal);
      if (controller.signal.aborted) return;
      pending.current=undefined;
      setList(next);setQuery('');setRemove(undefined);
      if (command.action==='save' && use && onUse) {onUse(command.roster);return;}
      if (initial) {
        if(command.action==='save') onSaved?.(command.roster.name!);
        onClose();return;
      }
      setEdit(undefined);
      setFeedback(command.action==='remove' ? '已删除方案，既有分工保留。' : '已保存到本项目，可在新事项里使用。');
    } catch(e) {
      if(!controller.signal.aborted) setIssue(errorText(e));
    } finally {
      if(writing.current===controller) writing.current=null;
      if(!controller.signal.aborted) setBusy(false);
    }
  }
  function save(copy=false) {
    const roster=validate(true);
    if (!roster || discard) return;
    const source=!copy && edit?.source;
    void write({command:{action:'save',roster,...(source && {id:source.id,revision:source.revision})},use:!!onUse});
  }
  const matching=list.filter(r=>[r.name,...r.roles.map(role=>role.name)].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  const label=edit ? edit.source?'编辑岗位方案':initial && !onUse ? '存为岗位方案':'设置岗位' : '岗位方案';
  const offline=draft?.roles.filter(r=>r.member && runnable && !runnable.includes(r.member)).length ?? 0;
  return createPortal(<WorkbenchDialog title={label} icon={BookMarked} onClose={()=>go('close')} closeLabel="关闭岗位窗口"
    subtitle={subtitle ?? (onUse?'这次安排由总策划汇总，确认目标后才开始。':'保存后，本项目的所有事项都可以选用。')} wide busy={busy}>
    <div className="staff-library" aria-busy={loading || busy}>
      {edit && draft && role ? <div ref={editor} className="staff-editor">
        <fieldset disabled={busy || !!discard}>
          <div className="staff-name">
            <label>方案名称<input maxLength={48} value={draft.name ?? ''} placeholder={onUse?'仅本次使用可不填':'例如，开场评审'}
              onChange={e=>change({name:e.target.value})} data-dialog-focus/></label>
            <label>同时进行<select aria-label="方案并发上限" value={draft.parallelism} onChange={e=>change({parallelism:Number(e.target.value)})}>
              {[1,2,3,4,5,6,7,8].map(n=><option key={n} value={n}>最多 {n} 岗</option>)}
            </select></label>
          </div>
          <div className="staff-workspace">
            <div className="staff-roles">
              <div><strong>专业岗位</strong><small>{draft.roles.length} / 16</small></div>
              <div className="staff-index">
                {draft.roles.map((r,i)=><button type="button" key={i} aria-pressed={i===index} onClick={()=>setIndex(i)}>
                  <i>{i+1}</i><span><b>{r.name || '新岗位'}</b>
                    <small>{r.member?getMemberProfile(r.member).name:'负责人安排'}</small></span>
                  <ChevronRight size={14}/></button>)}
              </div>
              <button type="button" className="staff-add" disabled={draft.roles.length===16} onClick={()=>{
                setIndex(draft.roles.length);change({roles:[...draft.roles,emptyRole()]});
                requestAnimationFrame(()=>{nameInput.current?.focus();editor.current?.querySelector('.staff-index [aria-pressed=true]')?.scrollIntoView?.({block:'nearest',inline:'nearest'});});
              }}><Plus size={15}/>添加岗位</button>
            </div>
            <div className="staff-entry">
              <div className="staff-row">
                <strong>岗位 {index+1}</strong>
                <button type="button" aria-label="上移岗位" title="上移" disabled={!index} onClick={()=>move(index-1)}><ArrowUp size={15}/></button>
                <button type="button" aria-label="下移岗位" title="下移" disabled={index===draft.roles.length-1} onClick={()=>move(index+1)}><ArrowDown size={15}/></button>
                <button type="button" disabled={draft.roles.length===1} onClick={()=>{
                  change({roles:draft.roles.filter((_,i)=>i!==index)});setIndex(Math.max(0,index-1));
                }}><Trash2 size={14}/>移除</button>
              </div>
              <div className="staff-name">
                <label>岗位名称<input ref={nameInput} maxLength={40} value={role.name} placeholder="例如，剧情设计"
                  onChange={e=>update({...role,name:e.target.value})}/></label>
                <label>负责助手<select value={role.member ?? ''} onChange={e=>update({name:role.name,duty:role.duty,
                  ...(e.target.value && {member:e.target.value as TeamMember})})}>
                  <option value="">负责人安排</option>
                  {role.member && !available.includes(role.member) && <option value={role.member} disabled>{getMemberProfile(role.member).name}（未加入）</option>}
                  {available.map(id=><option key={id} value={id}>{getMemberProfile(id).name}{runnable && !runnable.includes(id)?'（待连接）':''}</option>)}
                </select></label>
              </div>
              <label>岗位职责<textarea rows={4} maxLength={2000} value={role.duty} placeholder="留空由负责人根据本轮目标补齐，也可写明固定交付要求。"
                onChange={e=>update({...role,duty:e.target.value})}/></label>
              {(role.model || role.effort) && <div className="staff-row"><small>{role.model === 'default' ? '客户端默认' : role.model ? modelIdLabel(role.model) : '沿用模型'}{role.effort && ' · ' + effortNames[role.effort]}</small>
                <button type="button" onClick={()=>update({name:role.name,duty:role.duty,member:role.member})}>沿用事项设置</button></div>}
              <small>只列出支持只读岗位的助手。留空的职责和人选由总策划补齐。</small>
            </div>
          </div>
          <div className="staff-note">
            <span>仅保存岗位和并发设置。目标、权限和交付记录留在原事项。</span>
            {draft.roles.some(r=>r.member) && <button type="button" onClick={()=>change({roles:draft.roles.map(({name,duty})=>({name,duty}))})}>
              <WandSparkles size={14}/>人选全部留空</button>}
          </div>
          {offline>0 && <p className="staff-warn">{offline} 个岗位的助手待连接。可以先保存，派发前请检查连接。</p>}
        </fieldset>
      </div> : <>
        {onUse && <div className="staff-auto">
          <span><Sparkles size={19}/></span><div><strong>交给负责人安排</strong>
            <p>根据目标决定是否分工、由谁做，最后统一交付。</p></div>
          <button type="button" className="subtle-button" onClick={()=>onUse(null)}>{current?'取消预设':'按需安排'}</button>
        </div>}
        {onUse && current && <div className="staff-current"><div><small>本轮</small><b>{rosterLabel(current)}</b>
          <p>{current.roles.map(r=>r.name).join(' · ')}</p></div>
          <button type="button" onClick={()=>begin(current)}><PencilLine size={14}/>调整本轮</button>
        </div>}
        <div className="staff-head">
          <strong>本项目常用岗位</strong>
          {list.length>4 && <input type="search" aria-label="搜索岗位方案" placeholder="搜索方案或岗位" value={query} onChange={e=>setQuery(e.target.value)}/>}
          <button type="button" className="ink-button" disabled={busy || loading} onClick={()=>begin({roles:[emptyRole()],parallelism:2})}>
            <Plus size={15}/>新建方案</button>
        </div>
        {loading ? <p role="status">读取岗位方案…</p> : matching.length ?
          <div className="staff-cards">{matching.map(item=><section key={item.id} className="staff-card">
            <div className="staff-row">
              <Users size={16}/><b>{item.name}</b>
              <button type="button" aria-label={'编辑'+item.name} disabled={busy} onClick={()=>begin(item,item)}><PencilLine size={14}/>编辑</button>
              <button type="button" title="删除方案" aria-label={'删除'+item.name} disabled={busy} onClick={()=>{reset();setRemove(item);}}><Trash2 size={14}/></button>
              {onUse && <button type="button" className="subtle-button" aria-label={'使用'+item.name}
                disabled={busy} onClick={()=>onUse(staffingCopy(item))}>本轮使用</button>}
            </div>
            <details><summary>{item.roles.map(r=>r.name).join(' · ')} <small>{item.roles.length} 岗</small></summary>
              {item.roles.map(r=><div key={r.name}><b>{r.name} · {r.member?getMemberProfile(r.member).name:'负责人安排'}</b>
                <p>{r.duty||'由负责人补充职责'}</p></div>)}
            </details>
            {remove?.id===item.id && <div className="staff-warning" role="alert">
              <span>删除「{item.name}」？已发出的分工和历史记录都会保留。</span>
              <button type="button" disabled={busy} onClick={()=>setRemove(undefined)}>取消</button>
              <button type="button" className="subtle-button" disabled={busy}
                onClick={()=>void write({command:{action:'remove',id:item.id,revision:item.revision}})}>确认删除</button>
            </div>}
          </section>)}</div> : query ? <p>没有匹配的方案。</p> : !issue && <p>还没保存岗位。可以从示例开始，按需调整。</p>}
        {!loading && !query && <div className="staff-examples">
          {examples.map(example=><button type="button" key={example.name} disabled={busy} onClick={()=>begin(example)}>
            <ListPlus size={16}/><span><b>{example.name}</b><small>{example.roles.map(r=>r.name).join(' · ')}</small></span><ChevronRight size={15}/>
          </button>)}
        </div>}
        {onManual && <div className="staff-note">
          <span>想自行指定每岗的模型、思考强度或汇总人？</span>
          <button type="button" disabled={busy} onClick={onManual}>打开完整分工表 <ChevronRight size={14}/></button>
        </div>}
      </>}
      {issue && <div className="staff-warning" role="alert"><span>{issue}</span>
        {!edit && api && <button type="button" onClick={()=>{reset();setReload(n=>n+1);}}>重新读取</button>}
      </div>}
      {feedback && <p className="staff-ok" role="status"><Check size={14}/>{feedback}</p>}
      {discard ? <div className="staff-warning staff-foot" role="alert">
        <span>岗位改动还未保存，确定放弃？</span>
        <button type="button" onClick={()=>setDiscard(undefined)}>继续编辑</button>
        <button type="button" className="subtle-button" onClick={()=>go(discard,true)}>放弃改动</button>
      </div> : edit && <div className="staff-foot">
        <button type="button" disabled={busy} onClick={()=>go('list')}><ArrowLeft size={14}/>{initial?'取消':'返回方案'}</button>
        {edit.source && api && <button type="button" disabled={busy} onClick={()=>save(true)}>另存新方案</button>}
        {onUse && <button type="button" className="subtle-button" disabled={busy} onClick={()=>{
          const value=validate(false);if(value) onUse(value);
        }}>仅本轮使用</button>}
        {api && <button type="button" className="ink-button" disabled={busy || loading} onClick={()=>save()}>
          <BookMarked size={14}/>{busy?'保存中…':onUse?'保存并使用':edit.source?'保存修改':'保存方案'}</button>}
      </div>}
    </div>
  </WorkbenchDialog>,document.body);
}
