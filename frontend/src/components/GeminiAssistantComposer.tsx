import { useEffect, useRef, useState } from 'react';
import { Cloud, History, Paperclip, SendHorizontal, ShieldCheck } from 'lucide-react';
import { geminiAccounts, type GeminiAssistantApi, type GeminiJob, type GeminiSlot } from '../api/geminiAssistant';
import type { TaskSummary } from '../types/hub';
import { WorkbenchDialog } from './WorkbenchDialog';
import { ProjectFileList, addFileChoices, type FileChoice, type PickReference } from './ProjectFileList';
import './fileAssignment.css';

const states: Record<string, string> = { preparing:'准备中', running:'处理中', applying:'正在写回', done:'已完成',
  uncertain:'待核对云端状态', failed:'失败', cancelled:'已取消' };
const message=(err:unknown)=>err instanceof Error ? err.message : '无法联系工作台。';

function CloudHistory({api,task,revision}: {api:GeminiAssistantApi;task:TaskSummary;revision:number}) {
  const [jobs,setJobs]=useState<GeminiJob[]>([]);
  const [error,setError]=useState('');
  const [refresh,reload]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    let timer:number|undefined;
    async function load() {
      try {
        const result=await api.list(task.projectId,task.taskId,controller.signal);
        if (controller.signal.aborted) return;
        setJobs(result);setError('');
        if(result.some(j=>['preparing','running','applying'].includes(j.status))) timer=window.setTimeout(load,7000);
      } catch(err) {if (!controller.signal.aborted) setError(message(err));}
    }
    void load();
    return ()=>{controller.abort();window.clearTimeout(timer);};
  },[api,task.projectId,task.taskId,revision,refresh]);
  if(error) return <p role="alert">{error} <button type="button" onClick={()=>reload(n=>n+1)}>刷新记录</button></p>;
  return jobs.length ? <details key={revision} className="attach-history" open={!!revision}>
    <summary><History size={15}/> 本事项的云端文件交办 · {jobs.length}</summary>
    {jobs.map(job=><details key={job.geminiTaskId} open={!!revision && job===jobs[0]}>
      <summary>{geminiAccounts[job.slot]} · {states[job.status] ?? job.status} · {new Date(job.submittedAt).toLocaleString()}</summary>
      {job.error && <p role="alert">{job.error}</p>}{job.summary && <p>{job.summary}</p>}
      {!!job.files?.length && <p>已写入 {job.files.map(f=>f.path).join('、')}</p>}
    </details>)}
  </details> : null;
}

interface Props {
  api?:GeminiAssistantApi;
  task:TaskSummary;
  directory:string|null;
  picker?:PickReference;
  initialFiles?:string[];
  recipients?:string;
  prompt:string;
  cloud:boolean;
  onClose:()=>void;
  onSent:()=>void;
  onAttach?:(files:string[])=>void;
}

export function GeminiAssistantComposer({api,task,directory,picker,initialFiles,recipients,prompt,cloud,onClose,onSent,onAttach}:Props) {
  const [slot,setSlot]=useState<GeminiSlot|''>(task.geminiSlot ?? (api?.currentSlot?'':'edge'));
  const [instruction,setInstruction]=useState(prompt);
  const [files,setFiles]=useState<FileChoice[]>(()=>initialFiles?.map(path=>({path,write:false})) ?? []);
  const [path,setPath]=useState('');
  const [revision,refresh]=useState(0);
  const [sending,setSending]=useState(false);
  const [error,setError]=useState('');
  const [sent,setSent]=useState(false);
  const request=useRef<{key:string;id:string}|null>(null);
  const inFlight=useRef(false);
  const mounted=useRef(false);
  const writable=files.filter(f=>f.write);
  const count=files.length+(path.trim()?1:0);
  useEffect(()=>{
    mounted.current=true;
    const controller=new AbortController();
    if (cloud && !task.geminiSlot && api?.currentSlot) {
      void api.currentSlot(controller.signal).then(value=>{
        if(!controller.signal.aborted) setSlot(old=>old||value);
      }).catch(()=>{ /* Leave the slot unselected. Never assume the other account is usable. */ });
    }
    return ()=>{mounted.current=false;controller.abort();};
  },[cloud,task.geminiSlot,api]);

  async function submit() {
    if (inFlight.current || sending) return;
    let selection:FileChoice[];
    try { selection=addFileChoices(files,path,directory); }
    catch (err) { setError(message(err));return; }
    if (!cloud) { onAttach?.(selection.map(f=>f.path));return; }
    if (!api || !slot || !instruction.trim() || !selection.length) return;
    const args={slot,prompt:instruction.trim(),projectFiles:selection.filter(f=>!f.write).map(f=>f.path),
      writeFiles:selection.filter(f=>f.write).map(f=>f.path),expectedVersion:task.currentVersion,...(directory && {expectedDirectory:directory})};
    const key=JSON.stringify(args);
    if(request.current?.key!==key) request.current={key,id:crypto.randomUUID()};
    inFlight.current=true;setSending(true);setSent(false);setError('');
    try {
      await api.assign(task.projectId,task.taskId,{...args,requestId:request.current.id});
      if(mounted.current) {
        request.current=null;setSent(true);setFiles([]);setInstruction('');setPath('');onSent();
      }
    } catch(err) {if(mounted.current)setError(message(err));}
    finally {inFlight.current=false;if(mounted.current){setSending(false);refresh(n=>n+1);}}
  }

  return <WorkbenchDialog icon={cloud?Cloud:Paperclip} title={cloud?'Gemini · 文件交办':'附上项目文件'}
    subtitle={task.title+(cloud?' · 单独交办':recipients?' · '+recipients:' · 先选文件，再点名助手')}
    onClose={onClose} busy={sending} closeLabel="关闭文件交办">
    <form className="file-assignment" aria-label={cloud?'Gemini交办':'随消息发送项目文件'} onSubmit={e=>{e.preventDefault();void submit();}}>
      {cloud && <div className="attach-account">
        <div><strong>接收账号</strong>
          <small>{task.geminiSlot && slot===task.geminiSlot?'跟随事项绑定':task.geminiSlot?'只为本次改选账号':'仅用于本次文件交办'}</small></div>
        <select aria-label="账号" value={slot} onChange={e=>setSlot(e.target.value as GeminiSlot)} disabled={sending}>
          {!slot && <option value="">请选择账号</option>}
          <option value="edge">{geminiAccounts.edge}</option><option value="chrome">{geminiAccounts.chrome}</option>
        </select></div>}
      <ProjectFileList files={files} setFiles={setFiles} path={path} setPath={setPath} directory={directory} picker={picker}
        allowWrite={cloud} disabled={sending} onError={setError}/>
      {cloud && <label className="attach-instruction"><strong>交办内容</strong>
        <textarea rows={3} data-dialog-focus aria-label="交办内容" placeholder="例如，提炼材料中的三条结论，标出有分歧的地方。"
          value={instruction} disabled={sending} onChange={e=>{setInstruction(e.target.value);setSent(false);}}/></label>}
      <div className="attach-notice" data-write={!!writable.length}><ShieldCheck size={16}/><span>
        {cloud ? (writable.length ? '文件内容会发送至所选账号。回复后工作台仅可写回 '+writable.length+' 个标为可修改的文件。'
          : '内容会发送至所选账号。默认只读，不会改动本地文件。') :
          '点「附到消息」只保存选择。发送后，分工成员收到同一版文本，汇总人只收要求和回执。'}
        <small>{cloud?'指令与文件合计最多 128 KiB，文件有新改动时不会覆盖。':'正文、说明和附件合计最多 16000 字，不会自动截断。'}</small></span></div>
      {error && <p role="alert">{error}</p>}
      {sent && <p role="status">已提交给Gemini。可返回项目对话，稍后从这里查看回执。</p>}
      {cloud && api && <CloudHistory api={api} task={task} revision={revision}/>}
      <footer>
        <button type="button" onClick={onClose} disabled={sending}>{cloud?'返回对话':'取消'}</button>
        <button type="submit" className="attach-submit" disabled={sending || (cloud ? !slot || !instruction.trim() || !count : !count && !initialFiles?.length)}>
          {cloud?<SendHorizontal size={16}/>:<Paperclip size={16}/>}
          {cloud ? sending?'提交中…':'发送给Gemini':(count || !initialFiles?.length)?'附到消息':'移除附件'}
        </button></footer>
    </form>
  </WorkbenchDialog>;
}
