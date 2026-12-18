import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { BookOpen, Check, Copy, FileText } from 'lucide-react';
import type { PublicTimelineEvent } from '../types/hub';
import { getMemberProfile } from '../constants/members';
import { WorkbenchDialog } from './WorkbenchDialog';
import { ReceiptDocument } from './ReceiptDocument';
import './DeliveryReading.css';

export type LoadReceipt = (event:PublicTimelineEvent, signal:AbortSignal)=>Promise<string>;
export function DeliveryReading({event,load,taskName}:{event:PublicTimelineEvent;load:LoadReceipt;taskName:string}) {
  const [open,setOpen]=useState(false);
  const [body,setBody]=useState('');
  const [raw,setRaw]=useState(false);
  const [copy,setCopy]=useState('');
  const [error,setError]=useState('');
  const request=useRef<AbortController|null>(null);
  const count=event.receiptPreview?.bodyLength;
  const script=/剧本|场戏|幕剧|分镜/.test(taskName+' '+event.summary);
  const label=script?'读剧本全文':'读回执全文';
  useEffect(()=>()=>request.current?.abort(),[]);
  async function read() {
    request.current?.abort();
    const controller=new AbortController();
    request.current=controller;
    setBody('');setError('');setCopy('');setRaw(false);setOpen(true);
    try {
      const text=await load(event,controller.signal);
      if(!controller.signal.aborted) setBody(text);
    } catch(e) {
      if(!controller.signal.aborted) setError(e instanceof Error?e.message:'读取失败，请稍后再试。');
    }
  }
  if(!count) return null;
  return <>
    <button type="button" className="receipt-read-link" onClick={()=>void read()} aria-haspopup="dialog">
      <BookOpen aria-hidden="true" size={15}/>{label}<span>{count.toLocaleString('zh-CN')} 字符</span>
    </button>
    {open && createPortal(<WorkbenchDialog wide title={taskName} icon={BookOpen} closeLabel="关闭回执全文"
      subtitle={getMemberProfile(event.sender).name+' · '+new Date(event.createdAt).toLocaleString('zh-CN',{hour12:false})+' · '+count.toLocaleString('zh-CN')+' 字符'}
      onClose={()=>{request.current?.abort();setOpen(false);setBody('');}}>
      {error?<p role="alert">{error} <button className="subtle-button" type="button" onClick={()=>void read()}>重新读取</button></p>
        : !body?<p role="status">正在读取这条交办的回执…</p>:<>
          <div className="delivery-read-tools">
            <span>正式回执</span>
            <button type="button" onClick={()=>setRaw(v=>!v)} aria-pressed={raw}><FileText size={14}/>{raw?'阅读排版':'查看原文'}</button>
            <button type="button" onClick={async()=>{try {await navigator.clipboard.writeText(body);setCopy('已复制');}
              catch {setRaw(true);setCopy('请选中原文复制');}}}>{copy==='已复制'?<Check size={14}/>:<Copy size={14}/>}{copy || '复制全文'}</button>
          </div>
          <article className="delivery-doc">{raw?<pre>{body}</pre>:<ReceiptDocument text={body}/>}</article>
        </>}
    </WorkbenchDialog>,document.body)}
  </>;
}
