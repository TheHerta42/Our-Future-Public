import { useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronRight, ListChecks, PinOff } from 'lucide-react';
import { modeLabel, scopeLabel, type DelegationOptions } from '../api/delegations';
import type { AssistantMemberId as Member, ReasoningLevel, RunnerModelCapabilities, TaskSummary } from '../types/hub';
import { isWorkBuddyMember } from '../constants/members';
import { shortName } from '../lib/conversationRoute';
import { modelIdLabel } from '../lib/modelId';
import { pageLabel,slotName,viewTime } from './CloudTrace';
import { WorkbenchDialog } from './WorkbenchDialog';
import { effortNames, effortFor } from './ReasoningSelect';
import './DispatchBrief.css';

type ModelInfo={task?:TaskSummary|null;member:Member;caps?:RunnerModelCapabilities|null;choice?:string|null;effort?:ReasoningLevel|null};
function selected({task,member,caps,choice,effort}:ModelInfo){
  const requested=choice===undefined ? task?.memberModels?.[member] : choice;
  const level=effort===undefined && choice===undefined ? task?.memberEfforts?.[member] : effort;
  const model=requested || caps?.defaultModel;
  const options=effortFor(caps,requested);
  const continuous=member!=='codex'?'本通道不支持持续模式':
    !options?'持续模式需读取模型确认':options.levels.includes('persistent')?'支持持续模式':'当前模型不支持持续模式';
  const display=model?modelIdLabel(model):member==='gemini'?'跟随网页':'跟随客户端';
  return {requested,continuous,model:display+(level?' · '+effortNames[level]:''),level};
}
export function ModelInfoPanel(props:ModelInfo){
  const {task,member,caps}=props;
  const {requested,continuous,model}=selected(props);
  const last=task?.cloudRoute?.last;
  return <div className="model-at-a-glance">
    <div><b>{shortName(member)}</b>
      {member==='gemini' && <span>{slotName(task?.cloudRoute?.slot ?? task?.geminiSlot)}
        {task?.cloudRoute?.pendingCheck?' · 待核对':task?.cloudRoute?.busy?' · 正忙':''}</span>}
      <span>{continuous}</span></div>
    <div><span>{requested?(props.choice===undefined?'事项指定':'本条指定'):member==='gemini'?'当前任务页':'当前默认'}</span><strong>{model}</strong></div>
    {member==='gemini' && <>
      {requested && <div><span>当前任务页</span><strong>{caps?.defaultModel?modelIdLabel(caps.defaultModel):'未读取'}</strong></div>}
      {last && <div><span>上一轮 · {slotName(last.slot)} · {viewTime(last.at)}</span>
        <strong>提交页 {pageLabel(last)}　实际运行 {last.effectiveModel?modelIdLabel(last.effectiveModel):'未上报'}</strong></div>}
      <small>读取的是该账号专用窗口新任务页的选项。其他网页对话中的模型和强度不会自动沿用。</small>
    </>}
  </div>;
}

type Props=ModelInfo & {task:TaskSummary;policy?:DelegationOptions;available:Member[];files?:boolean};
export function DispatchBrief({policy,available,files,...props}:Props) {
  const [open,show]=useState(false);
  const {member,task}=props;
  const fixed=!!task.soloScope;
  const solo=!!files || fixed || policy?.delegationMode==='solo';
  const slot=member==='gemini'?slotName(task.cloudRoute?.slot ?? task.geminiSlot):'';
  const scope=files || isWorkBuddyMember(member)?'text':task.soloScope ?? policy?.delegationScope ?? 'work';
  const candidates=solo?[]:available.filter(id=>id!==member && (!policy?.delegationMembers || policy.delegationMembers.includes(id)));
  const review=policy?.delegationMode==='ask';
  const name=shortName(member);
  const mode=solo?'独立完成':modeLabel[policy?.management??'free'];
  const use=solo?'无额外协作':review?'追加协作先问我':candidates.length?'可追加协作':'当前无其他候选';
  const title=[solo?'仅发给'+name:'先发给'+name,slot,mode,use,scopeLabel[scope]].filter(Boolean).join(' · ');
  return <>
    <button type="button" className="dispatch-brief" data-private={solo} aria-label={'发送明细 · '+title} aria-haspopup="dialog"
      title={title} onClick={()=>show(true)}><span>{slot?slot+' · ':''}{solo?(fixed?'本事项独立':'仅本条独立')+' · ':mode+' · '}{use}</span><ChevronRight size={13}/></button>
    {open && createPortal(<WorkbenchDialog icon={ListChecks} title="发送明细" subtitle={task.title}
      onClose={()=>show(false)} closeLabel="关闭发送明细">
      <div className="dispatch-breakdown">
        <div><b>{solo?'仅发给':'首先交给'}{name}</b><span>{mode} · {scopeLabel[scope]} · {fixed?'本事项后续点名':'本条消息'}</span></div>
        <ModelInfoPanel {...props}/>
        <p>{solo?'不会产生额外协作。':candidates.length?
          '本项目候选有'+candidates.map(shortName).join('、')+'。'+(review?'追加分工要等你批准。':'是否实际邀请取决于分工需要、人物卡和可用状态。'):'当前没有符合条件的协作助手。'}</p>
        {!solo && <p>最多追加 {policy?.delegationBudget ?? 9} 轮交办。单次交办可能包含多次模型请求。</p>}
        {files && <p>所附文本将随这条消息交给接收人。</p>}
      </div>
    </WorkbenchDialog>,document.body)}
  </>;
}
export function ClearSolo({clear,disabled}:{clear:()=>Promise<void>;disabled:boolean}) {
  const [busy,wait]=useState(false);
  const [error,setError]=useState('');
  return <><button type="button" className="delegate-setting" title="允许后续消息重新选择协作方式" disabled={disabled||busy}
    onClick={async()=>{wait(true);setError('');try{await clear();}catch(e){setError(e instanceof Error?e.message:'保存失败');}finally{wait(false);}}}>
    <PinOff size={14}/>{busy?'正在保存…':'本事项独立 · 解除固定'}</button>
    {error && <span role="alert">{error}</span>}</>;
}
