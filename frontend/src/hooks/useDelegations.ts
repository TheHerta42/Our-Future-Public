import {useCallback, useEffect, useRef, useState} from 'react';
import type {Delegation, DelegationAction, DelegationApi, DelegationDecision} from '../api/delegations';

export function useDelegations(api:DelegationApi|undefined, tick:number, open:boolean, createId:()=>string, notify:()=>void) {
  const [data,setData]=useState<{source:DelegationApi;items:Delegation[]}>();
  const [failure,setFailure]=useState('');
  const [busy,setBusy]=useState<string|null>(null);
  const request=useRef<AbortController|undefined>(undefined);
  const retry=useRef<{body:string;id:string}|undefined>(undefined);
  const source=useRef(api);
  source.current=api;
  const load=useCallback(async()=>{
    if(!api) return;
    request.current?.abort();
    const controller=new AbortController();
    request.current=controller;
    try{
      const items=await api.list(controller.signal);
      if (!controller.signal.aborted && api===source.current) setData({source:api,items});
    } catch {
      if (!controller.signal.aborted && api===source.current && open) setFailure('未能刷新调度通知，稍后可重试。');
    }
  },[api,open]);
  useEffect(()=>{
    if (!api) return;
    void load();
    const foreground=()=>{if(!document.hidden) void load();};
    document.addEventListener('visibilitychange',foreground);
    const timer=window.setInterval(foreground,open?18000:75000);
    return ()=>{window.clearInterval(timer);document.removeEventListener('visibilitychange',foreground);request.current?.abort();};
  },[api,load,open]);
  useEffect(()=>{
    if (!api || !tick || document.hidden) return;
    const timer=window.setTimeout(()=>void load(),650);
    return ()=>window.clearTimeout(timer);
  },[tick,api,load]);
  const items=api && api===data?.source ? data.items:[];
  async function decide(item:Delegation,action:DelegationAction,edit?:Pick<DelegationDecision,'instruction'|'scope'|'handoffId'>) {
    if (!api || busy) return;
    const input={projectId:item.projectId,id:item.id,action,...edit};
    const body=JSON.stringify(input);
    const requestId=retry.current?.body===body?retry.current.id:createId();
    retry.current={body,id:requestId};
    setBusy(item.id);
    setFailure('');
    try {
      await api.decide({...input,requestId});
      if (api!==source.current) return;
      retry.current=undefined;
      if(action!=='read') notify();
      await load();
    } catch(error){
      if(api===source.current) {
        setFailure(error instanceof Error?error.message:'调度操作未确认，请检查收件箱。');
        await load();
      }
    } finally { setBusy(null); }
  }
  const count=items.filter(i=>i.unread || i.state==='pending').length;
  return {items,busy,count,failure,decide,...(api?.readback && {readback:api.readback}),refresh:()=>{setFailure('');void load();}};
}
export type Mailbox = ReturnType<typeof useDelegations>;
