import { useState } from 'react';
import {createPortal} from 'react-dom';
import {FileText,ShieldCheck} from 'lucide-react';
import type {CloudProgress,TaskDispatchIssue,TaskSummary} from '../types/hub';
import type {DelegationApi} from '../api/delegations';
import {modelIdLabel} from '../lib/modelId';
import {WorkbenchDialog} from './WorkbenchDialog';
import {ReceiptDocument} from './ReceiptDocument';
import './CloudTrace.css';

export const slotName=(slot?:'edge'|'chrome'|null)=>slot==='edge'?'账号一 · Edge':slot==='chrome'?'账号二 · Chrome':'跟随工作台';
export const viewTime=(at?:string|null)=>at && Number.isFinite(Date.parse(at))?
  new Date(at).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}):'未记录';
const messages:Record<string,string>={
  sent:'已提交，等待网页确认',unlinked:'尚未识别网页会话',linked:'已识别网页会话',working:'网页显示进行中',
  responding:'网页出现答复，未确认完成',finishing:'网页显示已完成，等待读取正文',
  answered:'已读到网页答复',cancelled:'网页已取消',failed:'网页报告失败',
};
export function pageLabel(data:CloudProgress) {
  const effort=({low:'低',medium:'中',high:'高',max:'最大'} as Record<string,string>)[data.pageEffort??''];
  return data.pageModel? modelIdLabel(data.pageModel)+(effort?' · '+effort:''):'未记录';
}
export function CloudTrace({data,hold,brief}:{data:CloudProgress;hold?:string;brief?:boolean}) {
  const status=data.state==='confirmed_stopped'?'已人工确认停止':data.webStopped?'网页已结束':
    data.state==='uncertain'?'网页是否停止未知':!data.counted?'未提交':data.state==='running'?'正在等待网页':'网页状态未确认';
  const progress=messages[data.phase ?? ''] ?? (data.submittedAt?'已记录提交':data.counted?'发送未获确认':'等待提交');
  return <section className="cloud-trace" data-brief={brief} aria-label="云端交办核对">
    <div><b>{slotName(data.slot)}</b>
      <span>{status}</span>
      <span>{data.receiptSaved?'已收正式回执':data.draftSaved?'已保留未确认文字 · 无正式回执':data.answerSaved?'有网页记录，未收正式回执':'无已保存答复 · 无正式回执'}</span>
    </div>
    <div><span>最后进展 {viewTime(data.lastProgressAt)} · {progress}</span>
      {hold && <span>本机停止等待 {viewTime(hold)}</span>}
      {!data.linked && data.counted && <span>无会话编号</span>}
    </div>
    {!brief && (data.checkedAt || data.pageModel) && <div>
      {data.checkedAt && <span>最近检查 {viewTime(data.checkedAt)}</span>}
      {data.pageModel && <span>提交页模型 {pageLabel(data)}</span>}
    </div>}
  </section>;
}
type Ops={cloudPreview?:DelegationApi['cloudPreview'];confirmCloudStop?:DelegationApi['confirmCloudStop']};
export function CloudReview({task,issue,cloudPreview,confirmCloudStop,refresh,disabled}:Ops & {
  task:TaskSummary;issue:TaskDispatchIssue;refresh:()=>void;disabled:boolean}) {
  const [dialog,show]=useState<'read'|'stop'>();
  const [ack,agree]=useState(false);
  const [body,setBody]=useState('');
  const [error,fail]=useState('');
  const [busy,wait]=useState(false);
  const data=issue.cloud;
  if(!data) return null;
  const origin=[task.projectId,task.taskId,issue.handoffId] as const;
  const close=()=>{agree(false);show(undefined);fail('');setBody('');};
  async function act(read:boolean) {
    if(busy || disabled) return;
    fail('');wait(true);
    try {
      if(read && cloudPreview) {show('read');setBody(await cloudPreview(...origin));}
      else if(ack && data?.state==='uncertain' && issue.runId && confirmCloudStop) {
        await confirmCloudStop(...origin,issue.runId,data.slot);
        close();refresh();
      }
    } catch(e) {fail(e instanceof Error?e.message:'核对失败，请刷新原交办。');}
    finally {wait(false);}
  }
  const mayRelease=data.state==='uncertain' && issue.runId && !data.answerSaved && task.mode==='daily' && confirmCloudStop;
  return <>
    {(data.answerSaved||data.draftSaved) && cloudPreview && <button type="button" className="subtle-button" disabled={disabled||busy} onClick={()=>void act(true)}>查看留存文字</button>}
    {mayRelease && <button type="button" className="subtle-button" disabled={disabled||busy} onClick={()=>show('stop')}>核对账号占用</button>}
    {dialog && createPortal(<WorkbenchDialog title={dialog==='read'?'留存文字 · 尚未登记为正式回执':'仅解除这条交办的账号占用'}
      subtitle={task.title+' · '+slotName(data.slot)+' · '+issue.handoffId.slice(0,8)} busy={busy && dialog==='stop'}
      wide={dialog==='read'} icon={dialog==='read'?FileText:ShieldCheck} onClose={close}>
      <CloudTrace data={data} hold={issue.waitingSince}/>
      {dialog==='read'?<>{data.draftSaved && <p role="status">这是失联前最后读到的文字，可能不完整。仅供查看，不会当作回执交回。</p>}{busy && <p role="status">正在读取本机留存文字…</p>}
        {body && <article className="delivery-doc"><ReceiptDocument text={body}/></article>}</>:
        <div className="cloud-check">
          <p>请先在{slotName(data.slot)}中核对这一次提交。如果有答复，请先保留正文。找不到对应会话时请保持待核对。</p>
          <p>解除后可以用这个账号接新任务。此操作不会停止网页、重派原单或补记回执。</p>
          <label><input type="checkbox" checked={ack} onChange={e=>agree(e.target.checked)} disabled={busy}/>我已核对这次网页任务确实结束，且已保存需要的内容</label>
          <div><button type="button" className="subtle-button" disabled={busy} onClick={close}>保留占用</button>
            <button type="button" className="ink-button" disabled={busy||!ack||!mayRelease} onClick={()=>void act(false)}>只解除占用，不重派</button></div>
        </div>}
      {error && <p role="alert">{error}</p>}
    </WorkbenchDialog>,document.body)}
  </>;
}
export function InboxPending({task}:{task:TaskSummary}) {
  const entries=(task.dispatchIssues ?? (task.dispatch?[task.dispatch]:[])).filter(i=>i.cloud && i.state==='needs_check');
  return <>{entries.map(i=><div key={i.handoffId} className="cloud-inbox-hold">
    <strong>Gemini · {i.detail==='gemini_reply_timeout'?'等待回执超时':'待核对'} · 原单未重发</strong>
    <CloudTrace data={i.cloud!} hold={i.waitingSince} brief/>
    <small>下方往期回执按各自的提交时间列出。</small>
  </div>)}</>;
}
