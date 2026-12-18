// Gemini Tasks may stop accepting text at 32,000 UTF-16 units. Leave room
// for paragraph expansion, and never send a silently truncated assignment.
export const EDITOR_BUDGET=29000;
const note='项目资料按行展示，partial=true 是节选，ranges 含原文和起止行，行号从 1 开始。未显示部分不能视为已读。需要其他段落时，可返回 {"tool":"read_project_file","arguments":{"path":"原路径","startLine":1,"endLine":20}}，将示例中的 1 和 20 换成所需的起止行。超长单行可另传 startColumn。只能按现有权限补读。不要用节选覆盖整份原文件。新建文件使用 baseSha256 为 null。';
const encode=JSON.stringify;
const integer=n=>Number.isSafeInteger(n) && n>=1;
const has=(obj,key)=>Object.hasOwn(obj,key);
export function localReadArgs(tool,args) {
  if(tool!=='read_project_file' || !args || typeof args!=='object' ||
    !['startLine','endLine','startColumn'].some(k=>has(args,k))) return args;
  if(!integer(args.startLine) || has(args,'endLine') && (!integer(args.endLine) || args.endLine<args.startLine) ||
      has(args,'startColumn') && !integer(args.startColumn)) throw Error('补读请指定从 1 开始的有效行号。');
  // The runner validates every other field against the existing MCP tool.
  const {startLine,endLine,startColumn,...original}=args;
  return original;
}
function tooLong(){
  throw Object.assign(new Error('交办说明和工具记录过长，未发送。请拆分处理。'),{code:'GEMINI_CONTEXT_TOO_LONG'});
}

// Use exact line citations in the assignment or a small companion file as
// hints. They cannot grant access to a path or trigger another file read.
function references(guide,total) {
  const indexes=new Set();
  const pattern=/第\s*(\d+(?:[、,，\-–—~至]\d+)*)\s*行|\b(?:lines?\s+|L)(\d+(?:[,\-–—~]\d+)*)\b/gi;
  for(const m of guide.matchAll(pattern)){
    for(const span of (m[1]??m[2]).split(/[、,，]/)){
      const [l,r=l]=span.split(/[\-–—~至]/).map(Number);
      if(!integer(l) || l>total || r<l) continue;
      for(let i=l;i<=Math.min(total,r,l+300);i++){
        indexes.add(i-1);
        if(indexes.size>=400) return [...indexes].sort((a,b)=>a-b);
      }
    }
  }
  return [...indexes].sort((a,b)=>a-b);
}

function section(entry,limit,guide) {
  const {result,arguments:args}=entry;
  const lines=result.text.split(/\r\n?|\n/), n=lines.length;
  const page={path:result.path,sha256:result.sha256,partial:true,totalLines:n,ranges:[]};
  const render=()=>encode({...entry,result:page});
  let space=limit-render().length-100;
  const start=(args.startLine ?? 1)-1, end=Math.min(n,args.endLine ?? n);
  if(start>=n){
    page.error='起始行超过文件行数，请依据 totalLines 指定新的行号。';
    return {value:render(),count:0,n};
  }
  const keep=new Set();
  const take=i=>{
    if(i<start || i>=end || keep.has(i)) return true;
    // Joining adjacent ranges releases the corresponding header budget.
    const cost=encode(lines[i]).length+2+64*(1-Number(keep.has(i-1))-Number(keep.has(i+1)));
    if(cost>space || keep.size>=2500) return false;
    keep.add(i);
    space-=cost;
    return true;
  };
  const focus=args.startLine?[]:references(guide,n);
  if(focus.length){
    for(const i of focus) take(i);
    for(let offset=1;offset<=60 && space>8;offset++){
      for(const i of focus){take(i-offset);take(i+offset);}
    }
  } else if(!args.startColumn) {
    for(let i=start;i<end;i++) if(!take(i)) break;
  }
  if(!keep.size){
    // One very long line (e.g. compact SVG). Cursor is a Unicode character
    // position. The page never breaks a surrogate pair or drops the suffix.
    const pos=(args.startColumn??1)-1, chars=Array.from(lines[start]);
    if(pos>=chars.length && pos>0) page.error='起始列超过本行长度。';
    else{
      let hi=Math.min(chars.length-pos,Math.max(0,space)),lo=0;
      while(lo<hi){
        const mid=Math.ceil((lo+hi)/2);
        if(encode(chars.slice(pos,pos+mid).join('')).length<=space) lo=mid;
        else hi=mid-1;
      }
      if(!lo && chars.length) tooLong();
      page.ranges.push({startLine:start+1,endLine:start+1,startColumn:pos+1,
        text:chars.slice(pos,pos+lo).join(''),...(pos+lo<chars.length && {nextColumn:pos+lo+1})});
    }
  } else {
    const sorted=[...keep].sort((a,b)=>a-b);
    let a=sorted[0],b=a;
    for(let k=1;k<=sorted.length;k++){
      if(sorted[k]===b+1){b++;continue;}
      page.ranges.push({startLine:a+1,endLine:b+1,text:lines.slice(a,b+1).join('\n')});
      a=b=sorted[k];
    }
  }
  const value=render();
  if(value.length>limit) tooLong();
  return {value,count:keep.size || page.ranges.length,n};
}

function compactWrite(entry) {
  if(entry?.tool!=='apply_project_patch' || !Array.isArray(entry.arguments?.changes) ||
     !Array.isArray(entry.result?.files) || entry.result.error) return;
  // A successful write is verifiable from the returned file hashes. Do not
  // send a second copy of every large file on each subsequent model turn.
  return encode({tool:entry.tool,arguments:{changes:entry.arguments.changes.map(c=>({
    path:c.path,baseSha256:c.baseSha256,contentChars:c.content?.length
  }))},result:entry.result,notice:'已成功写入，未重复附上文件内容。如需核实可读取相应文件。'});
}

export function projectTurnView(instructions,history) {
  const source=[...instructions,...history].join('\n\n');
  if(source.length<=EDITOR_BUDGET && !history.some(item=>item.includes('"startLine":') || item.includes('"startColumn":'))) {
    return {text:source,pages:[]};
  }
  const parts=[...history], files=[];
  for(let i=0;i<history.length;i++){
    let entry;
    try{entry=JSON.parse(history[i]);}catch{continue;}
    if(entry?.tool==='read_project_file' && typeof entry.result?.text==='string' &&
        typeof entry.result.path==='string' && /^[\da-f]{64}$/.test(entry.result.sha256) && !entry.result.error){
      files.push({i,entry});parts[i]='';
    }else if(history[i].length>800) parts[i]=compactWrite(entry) ?? parts[i];
  }
  const join=()=>[...instructions,...(files.length?[note]:[]),...parts].join('\n\n');
  let available=EDITOR_BUDGET-join().length;
  if(available<0) tooLong();
  const guide=[...instructions,...files.filter(f=>history[f.i].length<10000).map(f=>f.entry.result.text)].join('\n');
  const pages=[];
  // Cover short instructions and companion plans in full. Share the rest
  // between large files, prioritising the latest explicit page request.
  files.sort((a,b)=>history[a.i].length-history[b.i].length || b.i-a.i);
  const latest=new Map();
  for(const {entry,i} of files) latest.set(entry.result.path,Math.max(i,latest.get(entry.result.path)??0));
  const pending=[];
  for(const f of files){
    const {entry,i}=f;
    if(i!==latest.get(entry.result.path) && history[i].length>2000){
      parts[i]=encode({tool:entry.tool,arguments:entry.arguments,result:{path:entry.result.path,
        sha256:entry.result.sha256,earlierRead:true,notice:'已在此前轮次读取，有新的读取结果。'}});
      available-=parts[i].length;
    }else pending.push(f);
  }
  for(let k=0;k<pending.length;k++){
    const {entry,i}=pending[k], allowance=Math.floor(available/(pending.length-k));
    if(!entry.arguments.startLine && history[i].length<=allowance) parts[i]=history[i];
    else{
      const page=section(entry,allowance,guide);
      parts[i]=page.value;
      pages.push({shown:page.count,total:page.n,latest:i===history.length-1});
    }
    available-=parts[i].length;
  }
  const text=join();
  if(text.length>EDITOR_BUDGET) tooLong();
  return {text,pages};
}
