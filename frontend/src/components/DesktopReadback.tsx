import {useEffect,useState} from 'react';
import type {WorkBuddyMember} from '../types/hub';
import type {ReadbackResult,WorkBuddyReadback} from '../api/workBuddyTask';
import './DesktopReadback.css';

type Props={api:WorkBuddyReadback;project:string;task:string;member:WorkBuddyMember;handoff:string;refresh:()=>void};
export function DesktopReadback({api,project,task,member,handoff,refresh}:Props){
  const [preview,setPreview]=useState<Extract<ReadbackResult,{proof:string}>>();
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  const [completed,done]=useState(false);
  useEffect(()=>{
    if(!preview) return;
    const timer=window.setTimeout(()=>{setPreview(undefined);setMessage('预览已过期，请重新核对。');},Math.max(0,preview.expires-Date.now()));
    return ()=>window.clearTimeout(timer);
  },[preview]);
  const request=async()=>{
    if(busy||completed)return;
    setBusy(true);setMessage('');
    try{
      const result=await api(project,task,member,handoff,preview?{action:'confirm',proof:preview.proof}:{action:'preview'});
      if('recovered' in result) {done(true);setPreview(undefined);setMessage('原回执已取回。');refresh();}
      else setPreview(result);
    } catch(error) {
      setPreview(undefined);
      setMessage(error instanceof Error?error.message:'未能核对原会话，请刷新查看。');
      refresh();
    } finally {setBusy(false);}
  };
  return <div className="wb-readback">
    {!completed && <>
      {preview?<><strong>核对原答复</strong>
        <p>{preview.answer}</p>
        <span>请确认这是原交办的完整答复。取回后会按原分工继续，预览两分钟有效。</span>
      </>:<span>请保留对应版本的原会话。这里只核对答复，不重发。</span>}
      <div><button type="button" className="ghost-mini-btn" disabled={busy} onClick={()=>void request()}>
        {busy?preview?'正在取回…':'正在核对…':preview?'确认取回原回执':'核对原会话'}</button>
        {preview && <button type="button" className="ghost-mini-btn" disabled={busy} onClick={()=>setPreview(undefined)}>取消</button>}
      </div>
    </>}
    {message && <span role="status">{message}</span>}
  </div>;
}
