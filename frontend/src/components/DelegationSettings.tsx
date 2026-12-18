import { useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowRight, Check, GitFork, Orbit, Network, Radio, ShieldCheck, UsersRound } from 'lucide-react';
import { modeLabel, scopeLabel, trustedManager, type Authority, type DelegationOptions, type Management } from '../api/delegations';
import type { AssistantMemberId as Member } from '../types/hub';
import { MEMBER_PROFILES, isWorkBuddyMember } from '../constants/members';
import { WorkbenchDialog } from './WorkbenchDialog';
import './delegation.css';

const plans = [
  ['free',Orbit,'伙伴间可直接协作，收齐后还能继续分工。'],
  ['central',GitFork,'总调度人统一分工，下级直接交回。'],
  ['authorized',ShieldCheck,'下级可申请协作，总调度人看摘要审批。'],
  ['autonomous',Radio,'受信任的助手在名单和预算内自主分工。'],
] as const;
const scopes = {
  text:'只通过交办文字作答。',
  read:'可读项目和已有授权资料，不能改动文件。',
  edit:'可按现有授权读写项目文件，禁用测试和终端。',
  work:'沿用事项权限，执行者限制和单独审批继续生效。',
};
type Props = { fixedSolo?:Authority|null; saveSolo?:(scope:Authority|null)=>Promise<void>; member:Member; options?:DelegationOptions; members:Member[]; disabled:boolean; onChange:(options:DelegationOptions)=>void; planned?:boolean };
export function DelegationSettings(props:Props) {
  const [open,setOpen]=useState(false);
  const opts=props.options ?? (props.planned?undefined:{management:'free'} as DelegationOptions);
  const label=opts?.delegationMode==='solo'?'独立完成':opts?.delegationMode==='ask'?'先问我':
    opts?.management?modeLabel[opts.management]:'调度';
  return <>
    <button className="delegate-setting" type="button" title="选择总调度方式、助手和本轮权限" aria-haspopup="dialog"
      aria-label={'本次调度设置 · '+label} onClick={()=>setOpen(true)} disabled={props.disabled}>
      <Network size={14}/>{props.planned ? '调度设置' : props.fixedSolo?'独立完成 · 本事项':label}{opts?.dualCloud?' · 双云端':''}
    </button>
    {open && createPortal(<Settings {...props} close={()=>setOpen(false)}/>,document.body)}
  </>;
}

function Settings({member,options,members,disabled,onChange,close,planned,fixedSolo,saveSolo}:Props & {close:()=>void}) {
  const [saving,setSaving]=useState(false);
  const [failure,setFailure]=useState('');
  const trusted=trustedManager(member);
  const name=MEMBER_PROFILES[member].name;
  const [mode,setMode]=useState<Management>(options?.management ?? (planned?'authorized':'free'));
  const free=mode==='free' && !planned;
  const [policy,setPolicy]=useState(options?.delegationMode ?? (trusted || free?'auto':'ask'));
  const [budget,setBudget]=useState(options?.delegationBudget ?? 9);
  const [scope,setScope]=useState<Authority>(isWorkBuddyMember(member)?'text':options?.delegationScope ?? 'work');
  const candidates=members.filter(m=>m!==member);
  const [selection,setSelection]=useState<Member[]>(options?.delegationMembers ?? candidates);
  const [pair,setPair]=useState(!!options?.dualCloud);
  const allowed=candidates.filter(m=>selection.includes(m));
  const isSolo=policy==='solo';
  const userReview=(!trusted && !free) || policy==='ask';
  async function save(pin=false) {
    if(saving || disabled) return;
    if (saveSolo && (fixedSolo || pin)) {
      setSaving(true);setFailure('');
      try {await saveSolo(pin?scope:null);}
      catch(e) {setFailure(e instanceof Error?e.message:'未能保存，原设置未变。');setSaving(false);return;}
    }
    onChange(isSolo?{delegationMode:'solo', management:'free',delegationScope:scope}:{
      delegationMode:trusted || free?policy:'ask',management:mode,delegationScope:scope,delegationBudget:budget,
      delegationMembers:allowed,dualCloud:allowed.includes('gemini') && pair,
    });
    close();
  }
  return <WorkbenchDialog title="本次调度" busy={saving} subtitle={planned?name+'负责这一轮，保存设置后仍需确认目标。':fixedSolo?'本事项固定独立完成。解除后，下一条可重新选择协作方式。':name+'负责这条消息。可将独立完成固定到当前事项。'} icon={Network} closeLabel="取消本次调度设置" onClose={close}>
    <div className="delegate-options">
      <div className="delegate-pills" role="group" aria-label="派发权限">
        {(trusted || free) && <button type="button" aria-pressed={policy==='auto'} onClick={()=>setPolicy('auto')}>先派后报</button>}
        <button type="button" aria-pressed={!isSolo && userReview} onClick={()=>setPolicy('ask')}>先问我</button>
        <button type="button" aria-pressed={isSolo} onClick={()=>setPolicy('solo')}>独立完成</button>
      </div>
      {isSolo ? <div className="solo-choose">
        <p>{name}独立回复，不发起分工。{!planned && '固定后可更换助手，仍然只允许点名一位。'}</p>
        <label>本次可用权限<select aria-label="独立完成的权限范围" value={scope} disabled={saving||isWorkBuddyMember(member)}
          onChange={e=>setScope(e.target.value as Authority)}>
          {Object.entries(scopeLabel).map(([k,v])=><option value={k} key={k}>{v}</option>)}
        </select></label>
        <small>{scopes[scope]}</small>
      </div>:<>
        <div className="delegate-modes" data-free={!planned} role="group" aria-label="管理方式">
          {plans.filter(([k])=>!planned || k!=='free').map(([key,Icon,desc])=><button type="button" key={key} aria-pressed={mode===key} onClick={()=>setMode(key)}>
            <Icon size={18}/><b>{modeLabel[key]}</b><span>{desc}</span>
          </button>)}
        </div>
        <section>
          <div className="delegate-heading"><UsersRound size={16}/><strong>可邀请的助手</strong><small>已选 {allowed.length}</small></div>
          <div className="delegate-members">{candidates.map(m=>
            <button type="button" key={m} aria-pressed={allowed.includes(m)}
              onClick={()=>setSelection(list=>list.includes(m)?list.filter(k=>k!==m):[...list,m])}>
              {allowed.includes(m) && <Check size={13}/>}{m==='workbuddy-intl'?'WB 国际':m==='workbuddy'?'WB 国内':MEMBER_PROFILES[m].name}
            </button>)}</div>
          {allowed.includes('gemini') && <label className="dual-cloud">
            <input type="checkbox" checked={pair} onChange={e=>setPair(e.target.checked)}/>
            允许同时邀请两位 Gemini 助手 <small>Edge 和 Chrome 分别接单</small>
          </label>}
          {!allowed.length && <p role="status">请选至少一位助手，或选择独立完成。</p>}
        </section>
        <div className="delegate-limit">
          <label>本轮权限上限
            <select value={scope} disabled={isWorkBuddyMember(member)} onChange={e=>setScope(e.target.value as Authority)}>
              {Object.entries(scopeLabel).map(([k,v])=><option key={k} value={k}>{v}</option>)}
            </select>
          </label>
          <label>追加交办上限
            <select value={budget} onChange={e=>setBudget(Number(e.target.value))}>
              {Array.from({length:15},(_,i)=>i+2).map(n=><option key={n} value={n}>{n} 轮</option>)}
            </select>
          </label>
        </div>
        <p className="delegate-hint">{scopes[scope]} 预算包括派发、审批、回交和汇总，单次交办内的模型请求另计。</p>
      </>}
      {failure && <p role="alert">{failure}</p>}
      <div className="delegate-footer"><small>{isSolo?'不会产生额外协作。':userReview?'所有分工都会等你同意。':free?'所有助手均可在预算内相互邀请。可在收件箱查看和叫停。':'Codex和本机Antigravity可先派后报，其他助手发起分工须你同意。'}</small>
        {isSolo && saveSolo && !planned && <button type="button" className="delegate-cta" disabled={disabled || saving} onClick={()=>void save(true)}>
          {saving?'正在保存…':fixedSolo?'保存事项设置':'固定到本事项'}</button>}
        <button className={isSolo && saveSolo && !planned?'delegate-light':'delegate-cta'} type="button" onClick={()=>void save()} disabled={disabled||saving||(!isSolo && !allowed.length)}>{planned?'用于本轮':fixedSolo?'解除固定并用于本条':'用于本条'}<ArrowRight size={14}/></button>
      </div>
    </div>
  </WorkbenchDialog>;
}
