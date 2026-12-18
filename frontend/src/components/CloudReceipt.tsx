import {useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import {CloudDownload} from 'lucide-react';
import type {GeminiReadback,GeminiSavedReply} from '../api/delegations';
import {WorkbenchDialog} from './WorkbenchDialog';
import './CloudReceipt.css';

type Props={api:GeminiReadback;project:string;task:string;handoff:string;refresh:()=>void;disabled:boolean;retry:()=>void};
export function CloudReceipt({api,project,task,handoff,refresh,disabled,retry}:Props) {
  const [open,setOpen]=useState(false);
  const [preview,setPreview]=useState<GeminiSavedReply>();
  const [busy,setBusy]=useState(false);
  const [failure,setFailure]=useState('');
  const [resend,setResend]=useState(false);
  const [done,setDone]=useState(false);
  const pending=useRef(false);
  const key=useRef('');
  const close=()=>{setOpen(false);setResend(false);setFailure('');setPreview(undefined);};
  async function request(saved?:GeminiSavedReply) {
    if(pending.current || disabled) return;
    pending.current=true;setBusy(true);setFailure('');setOpen(true);setResend(false);
    try {
      if(!saved) {key.current=crypto.randomUUID();setPreview(undefined);}
      const result=await api(project,task,handoff,saved?
        {action:'confirm',expires:saved.expires,proof:saved.proof,requestId:key.current}:{action:'preview'});
      if('recovered' in result) {setDone(true);close();refresh();}
      else setPreview(result);
    } catch(error) {
      setFailure(error instanceof Error?error.message:'核对未完成，请刷新后再试。');
      if(saved) refresh();
    } finally {pending.current=false;setBusy(false);}
  }
  if(done) return <span role="status">已取回原回执</span>;
  return <>
    <button className="ink-button" type="button" disabled={disabled || busy} onClick={()=>void request()}>
      <CloudDownload size={15}/>核对已保存的回复
    </button>
    {open && createPortal(<WorkbenchDialog title="核对Gemini的回复" icon={CloudDownload}
      subtitle="取回时只登记这份原回复。工作台会继续原分工，后续交办可能使用额度。" busy={busy}
      onClose={close} closeLabel="关闭回复核对">
      <div className="cloud-receipt">
        {preview && <>
          <div className="cloud-receipt-origin">
            <b>{preview.slot==='edge'?'账号一 · Edge':'账号二 · Chrome'}</b>
            <time dateTime={preview.receivedAt}>{new Date(preview.receivedAt).toLocaleString('zh-CN',{hour12:false})}</time>
            {preview.earlierAttempt && <span>同一交办的上次尝试</span>}
          </div>
          <div className="cloud-receipt-summary">{preview.summary}</div>
          <details><summary>查看完整正文（{preview.body.length.toLocaleString('zh-CN')} 字符）</summary>
            <div className="cloud-receipt-body">{preview.body}</div>
          </details>
          {preview.layoutRepaired && <small>已整理网页排版产生的换行和制表符，原文保存在本机。</small>}
        </>}
        {failure && <p role="alert">{failure}</p>}
        {busy && <p role="status">{preview?'正在登记原回执…':'正在比对交办版本、账号和本机归档…'}</p>}
        {!busy && resend && <p role="alert">重新派发会再次向云端发送任务，可能重复执行并消耗额度。请先确认上次已停止且原回复无法使用。</p>}
        <footer>
          {!resend && <button type="button" className="desk-inline-link" disabled={busy || disabled} onClick={()=>setResend(true)}>仍需重新派发…</button>}
          {resend?<><button type="button" className="subtle-button" onClick={()=>setResend(false)}>返回核对</button>
            <button type="button" className="subtle-button" disabled={disabled || busy} onClick={()=>{close();retry();}}>确认上次已停止并重派</button></>:
          <>{failure && <button type="button" className="subtle-button" disabled={busy || disabled} onClick={()=>void request()}>重新核对</button>}
          {preview && <button type="button" className="ink-button" disabled={busy || disabled || Date.now()>=preview.expires && !!failure}
            onClick={()=>void request(preview)}>确认取回并继续</button>}</>}
        </footer>
      </div>
    </WorkbenchDialog>,document.body)}
  </>;
}
