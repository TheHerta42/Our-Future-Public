import { Check, ShieldMinus } from 'lucide-react';
import {ASSISTANT_ROSTER, MEMBER_PROFILES} from '../constants/members';
import type {AssistantMemberId as Member,MemberConnectionInfo,TaskSummary} from '../types/hub';
import './ProjectExclusions.css';

export function ProjectExclusions({value,change,disabled,creating=false}:{
  value:Member[];change:(next:Member[])=>void;disabled:boolean;creating?:boolean;
}) {
  return <details className="project-exclusions">
    <summary><ShieldMinus size={16} aria-hidden="true"/>排除助手
      <span>{value.length?value.map(id=>MEMBER_PROFILES[id].name).join('、'):'未限制'}</span></summary>
    <p>选中的助手不接收本项目的新任务，也不能被其他助手邀请。{creating?'创建时跳过这些助手的自动连接。':'保留已有连接和历史记录。'}</p>
    <div role="group" aria-label="本项目排除的助手">
      {ASSISTANT_ROSTER.map(id=><button key={id} type="button" aria-pressed={value.includes(id)}
        disabled={disabled} onClick={()=>change(value.includes(id)?value.filter(m=>m!==id):[...value,id])}>
        <span>{value.includes(id) && <Check size={12} strokeWidth={3}/>}</span>
        {id==='workbuddy'?'WorkBuddy 国内':id==='workbuddy-intl'?'WorkBuddy 国际':MEMBER_PROFILES[id].name}
      </button>)}
    </div>
  </details>;
}

export function ownerNotice(member:Member,connections:MemberConnectionInfo[],tasks:TaskSummary[],cloudSlot?:'edge'|'chrome') {
  const status=connections.find(item=>item.memberId===member);
  const target=member==='gemini'?(cloudSlot || tasks.find(t=>!t.geminiSlot && t.cloudRoute)?.cloudRoute?.slot):undefined;
  const busy=target && tasks.find(t=>t.cloudRoute?.slot===target)?.cloudRoute;
  if(busy?.pendingCheck) return '该账号待核对';
  if(busy?.busy || status?.state==='working') return '正在工作';
  if(status?.state==='auth_required') return '需要登录';
  if(status?.state==='disconnected' && !status.inferred) return '连接待检查';
  if(status?.state==='unconfigured') return '未配置';
  const issue=tasks.flatMap(t=>t.dispatchIssues ?? (t.dispatch?[t.dispatch]:[]))
    .find(i=>i.recipient===member && (!target || i.cloud?.slot===target) &&
       ['provider_rate_limited','provider_quota_exhausted'].includes(i.detail));
  if(issue) return issue.detail==='provider_quota_exhausted'?'曾报告额度用尽':'曾报告限流';
  return '';
}
