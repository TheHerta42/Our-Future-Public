import { useRef, useState, type KeyboardEvent } from 'react';
import { FileText, FolderOpen, LockKeyhole, PenLine, Plus, X } from 'lucide-react';
import type { ExecutionPermissionsApi } from './TaskExecutionPermissions';

export type FileChoice = {path:string; write:boolean};
export type PickReference = ExecutionPermissionsApi['pickReference'];

export function relativeProjectFile(value:string, directory?:string|null) {
  let path = value.trim().replace(/^"(.+)"$/,'$1').replaceAll('\\','/');
  const root = directory?.replaceAll('\\','/').replace(/\/+$/,'');
  if (/^(?:[a-z]:|\/)/i.test(path)) {
    const prefix=root+'/';
    if (!root || path.slice(0,prefix.length).toLowerCase()!==prefix.toLowerCase()) throw Error('请选择当前项目目录内的文件。');
    path=path.slice(prefix.length);
  }
  path=path.replace(/^\.\//,'');
  if (!path || path.length>512 || path.split('/').some(p=>!p || p.startsWith('.') || /[<>:|?*\0"]/.test(p)))
    throw Error('请填写项目内的文件路径，例如 docs/notes.md。');
  return path;
}

export function addFileChoices(current: FileChoice[], input:string, directory?:string|null) {
  const files = [...current];
  for (const line of input.split(/\r?\n/).filter(value=>value.trim())) {
    const path = relativeProjectFile(line,directory);
    if (!files.some(f=>f.path.toLowerCase()===path.toLowerCase())) files.push({path,write:false});
  }
  if (files.length>12) throw Error('每次最多选择 12 个文件。');
  return files;
}

export function ProjectFileList({ files, setFiles, path, setPath, directory, picker, allowWrite, disabled, onError }: {
  files:FileChoice[]; setFiles:(files:FileChoice[])=>void; path:string; setPath:(text:string)=>void;
  directory?:string|null; picker?: PickReference; allowWrite:boolean; disabled:boolean; onError:(error:string)=>void;
}) {
  const [picking,setPicking]=useState(false);
  const busy=useRef(false);
  const input=useRef<HTMLInputElement>(null);
  const add = (text:string) => {
    try {setFiles(addFileChoices(files,text,directory)); setPath(''); onError('');}
    catch(error) {onError((error as Error).message);}
  };
  async function pick() {
    if (busy.current || !picker) return;
    setPicking(true); busy.current=true;
    try {
      const result=await picker('file',directory || undefined);
      if (!result?.cancelled && result?.path) add([path,result.path].join('\n'));
    } catch (error) { onError(error instanceof Error?error.message:'文件选择器暂时不可用，可以粘贴相对路径。'); }
    finally {busy.current=false;setPicking(false);}
  }
  function key(event:KeyboardEvent<HTMLInputElement>) {
    if (event.key==='Enter' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      add(path);
    }
  }
  return <section className="attach-files" aria-label="项目文件">
    <header><strong>项目文件 <small>{files.length} / 12</small></strong>
      {picker && <button type="button" className="attach-choose" disabled={picking || disabled || files.length>=12}
        onClick={()=>void pick()}><FolderOpen size={15}/>{picking?'选择中…':'选择文件'}</button>}</header>
    {directory && <p className="attach-root" title={directory} dir="auto">{directory}</p>}
    <div className="attach-input">
      <input ref={input} aria-label="项目文件路径" placeholder="粘贴路径，回车添加，支持一次粘贴多行" value={path}
        disabled={disabled || picking} onChange={e=>{setPath(e.target.value);onError('');}}
        onKeyDown={key} onPaste={e=>{
          const text=e.clipboardData.getData('text/plain');
          if (/\r|\n/.test(text)) {e.preventDefault();add(text);}
        }}/>
      <button type="button" onClick={()=>{add(path);input.current?.focus();}} disabled={!path.trim()||disabled||picking}
        aria-label="添加文件" title="添加文件"><Plus size={16}/></button>
    </div>
    {!!files.length && <ul>{files.map((file,index)=><li key={file.path} data-write={file.write}>
      <FileText size={16}/><span title={file.path}>{file.path}</span>
      {allowWrite ? <button type="button" className="attach-permission" disabled={disabled || picking}
        aria-label={file.path+(file.write?' 改为只读':' 允许修改')} aria-pressed={file.write}
        title={file.write?'点击取消写回权限':'点击允许Gemini修改这份文件'} onClick={()=>{
          setFiles(files.map((f,i)=>i===index?{...f,write:!f.write}:f)); onError('');
        }}>{file.write?<PenLine size={13}/>:<LockKeyhole size={13}/>}{file.write?'可修改':'只读'}</button> :
        <small>只读</small>}
      <button type="button" className="attach-remove" aria-label={'移除 '+file.path} title="移除文件" disabled={disabled||picking}
        onClick={()=>{setFiles(files.filter(f=>f!==file));onError('');}}><X size={15}/></button>
    </li>)}</ul>}
    <small className="attach-caption">仅支持项目内已有的 UTF-8 文本{allowWrite?'。点击文件旁的「只读」可单独允许修改。':'，随消息发送文本副本，不授予目录权限。'}</small>
  </section>;
}
