import {useEffect,useRef,useState} from 'react';
import {acceptable,recoverable,type Draft} from '../lib/composerDrafts';
import type {ComposerScopeState} from './useConsoleState';

// The sender advertises availability, never the text. Only an explicit click by
// an empty editor in another authenticated console asks for one matching draft.
export function useDraftRecovery(scope:string|null, editor:ComposerScopeState,
  isSending:()=>boolean, apply:(text:Draft)=>void){
  const [offer,setOffer]=useState<{key:string;load:()=>void;scope:string}>();
  const [info,setInfo]=useState<{key:string;text:string}>();
  const latest=useRef({scope,editor,isSending,apply});
  latest.current={scope,editor,isSending,apply};
  const isEmpty=!editor.draft && !editor.sending && !editor.error && !editor.pendingRequest &&
    !editor.uncertain && !editor.attachments?.files.length;
  const source=recoverable(editor);
  const hasDraft=!!source;
  useEffect(()=>{
    setOffer(undefined);setInfo(undefined);
    if(!scope || typeof BroadcastChannel==='undefined' || !globalThis.crypto?.randomUUID || (!isEmpty && !hasDraft)) return;
    const id=crypto.randomUUID();
    let port:BroadcastChannel;
    try {port=new BroadcastChannel('our_future:draft:1:'+scope);} catch {return;}
    let timer:ReturnType<typeof setTimeout>|undefined;
    let request:string|undefined;
    const read=()=>scope===latest.current.scope && !latest.current.isSending() && recoverable(latest.current.editor);
    const send=(type:string, to?:string,fields?:object)=>port.postMessage({type,id,to,...fields});
    const notify=()=>{
      const draft=read();
      if(draft) send('ready');
    };
    port.onmessage=({data})=>{
      if(scope!==latest.current.scope || !data || typeof data.id!=='string' || (data.to && data.to!==id)) return;
      if(data.type==='ask' && hasDraft) notify();
      if(data.type==='leave') setOffer(old=>old?.key===data.id?undefined:old);
      if(data.type==='ready' && isEmpty){
        setOffer({key:data.id,scope,load:()=>{
          if(request) return;
          request=crypto.randomUUID();
          send('request',data.id,{request});
          timer=setTimeout(()=>{
            request=undefined;
            setOffer(undefined);
            setInfo({key:scope,text:'原页没有可取回的草稿，请在原标签页核对。'});
          },2500);
        }});
      }
      if(data.type==='request' && data.to===id && hasDraft && typeof data.request==='string'){
        const text=read();
        if(text) send('reply',data.id,{text,request:data.request});
      }
      if(data.type==='reply' && data.to===id && isEmpty && request && data.request===request && acceptable(data.text)){
        request=undefined;clearTimeout(timer);
        latest.current.apply({draft:data.text.draft,captureToGoal:data.text.captureToGoal});
      }
    };
    if(isEmpty) send('ask');
    else notify();
    return ()=>{clearTimeout(timer);if(hasDraft) send('leave');port.close();};
  },[scope,hasDraft,isEmpty]);
  return scope && isEmpty ? {offer:offer?.scope===scope?offer:undefined,notice:info?.key===scope?info.text:undefined} : undefined;
}
