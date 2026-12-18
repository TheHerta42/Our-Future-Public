import { type Delegation, type Management, modeLabel, scopeLabel, stateLabel } from '../api/delegations';
import type {AssistantMemberId} from '../types/hub';

const names:Record<AssistantMemberId|'user',string>={
  user:'你',codex:'Codex',antigravity:'Antigravity',deepseek:'DeepSeek',gemini:'Gemini',workbuddy:'WB 国内', 'workbuddy-intl':'WB 国际'
};
export type TraceKind='start'|'plan'|'review'|'grant'|'reply'|'return'|'summary'|'waiting';
export type TracePoint={at:string;title:string;actor:string;to:string;kind:TraceKind;body:string;hint:string};
export type TraceData={title:string;mode:Management;direct?:boolean;manager:string;budget:number;used:number;points:TracePoint[]};
const clean=(s:string)=>s.replace(/[*#`]/g,'').replace(/[ \t]+/g,' ').replace(/\r?\n+/g,'\n').trim();
const clock=(at:string)=>new Date(at).toLocaleTimeString('zh-CN',{hour12:false,hour:'2-digit',minute:'2-digit',second:'2-digit',timeZone:'Asia/Shanghai'});
export function buildTrace(list:Delegation[],owner:Delegation):TraceData {
  const root=list.find(b=>b.id===owner.root)??owner;
  const manager=root.direct && !root.compareBy ? '分别回复' : names[root.manager];
  const points:TracePoint[]=[];
  const add=(at:string,title:string,actor:string,to:string,kind:TraceKind,body:string,hint:string)=>{
    points.push({at,title,actor,to,kind,body:clean(body),hint});
  };
  const members=(b:Delegation)=>b.assignments.map(a=>names[a.member]+(a.slot?a.slot==='chrome'?' · Chrome':' · Edge':'')).join('、');
  const group=list.filter(b=>b.root===root.root).sort((a,b)=>a.depth-b.depth);
  if(root.direct) add(root.created,'直接点名','你',members(root),'start',root.question || root.reason,root.reason);
  else add(root.sent??root.created,'交代目标','你',manager,'start',root.question || root.reason,'普通对话 · 一次点名');
  for(const b of group) {
    const lead=names[b.lead];
    if(!b.direct && (b.parent && b.management!=='free' || b.reviewer==='user')) {
      const approver=b.reviewer==='user'?'你':b.reviewer==='lead'?manager:'预算核对';
      const first=(b.originalPlan??b.assignments)[0];
      add(b.created,b.parent?'申请协作':'提出分工',lead,approver,'review',b.reason+'\n'+members(b)+'　'+(first?.instruction??''),
        first?scopeLabel[first.scope]+' · '+(b.reviewer==='user'?'需你确认':b.reviewer==='lead'?'总调度人审批':'核对预授权'):'未投递');
      if(b.approvedAt && b.approvedBy) add(b.approvedAt,b.originalPlan?'调整后批准':'批准申请',names[b.approvedBy],lead,'grant',
        b.reviewNote || '批准本轮分工。','限定任务和接收人 · 授权仅用一次');
    }
    const issued=b.assignments.find(a=>a.grant?.consumed)?.grant?.consumed;
    if(issued && !b.direct) add(issued,b.takeover?'安排下一阶段':b.parent?'发出协作':'安排分工',lead,members(b),'plan',
      b.assignments.map(a=>names[a.member]+(a.slot?' · '+a.slot:'')+'　'+(b.assignments.length>1?one(a.instruction,Math.max(8,Math.floor(110/b.assignments.length)-7)):a.instruction)).join('\n'),
      b.reviewer==='auto'?'先派后报 · 已进收件箱':b.reviewer==='budget'?'预算内自主分工':'一次授权已使用');
    for(const a of b.assignments) if(a.repliedAt && a.answer && !a.child) {
      const name=names[a.member]+(a.slot?' · '+a.slot:'');
      add(a.repliedAt,a.outcome==='decision'?'请求裁决':'交回结果',name,b.direct && !b.compareBy?'你':lead,'reply',a.answer,scopeLabel[a.scope]+(a.recovered?' · 原会话核对取回':' · 已收到回执'));
    }
    for(const a of b.assignments) if(!a.repliedAt && a.desktopAt && a.desktopNote && ['attention','running'].includes(b.state)) {
      add(a.desktopAt,stateLabel[a.desktopState??'']??'等待桌面',names[a.member],'你','waiting',a.desktopNote,'保留原交办 · 不重复派发');
    }
    const parent=group.find(i=>i.id===b.parent);
    if (b.awaitingDecision) {
      add(b.updated,'等待你拍板',lead,'你','waiting',b.summary ?? b.note ?? '','回到事项答复这条交办');
    } else if (b.summary && b.management==='free' && !b.continuation) {
      let receiver=parent,branch=b;
      while(branch.takeover && receiver) {branch=receiver;receiver=group.find(x=>x.id===branch.parent);}
      const back=receiver && !(receiver.direct && !receiver.compareBy);
      const partial=b.state==='partial';
      add(b.updated,partial?'交回进度':back?'完成协作':'最终交付',lead,back && receiver?names[receiver.lead]:'你',back?'return':'summary',b.summary,
        partial?'尚未完整交付，请核对未完成项':'按本轮目标交付');
    } else if(b.summary && b.management!=='free') add(b.updated,b.parent?'整理后回交':'最终汇总',lead,parent?names[parent.lead]:'你',b.parent?'return':'summary',b.summary,
      b.direct?'已收齐 · 由指定助手对比':b.parent?'协助先回申请人，再交总调度人':'已收齐 · 由总调度人答复');
    else if(!issued || ['rejected','revoked','attention','blocked'].includes(b.state)) add(b.updated,stateLabel[b.state]??'等待处理',lead,
      b.reviewer==='user'?'你':manager,'waiting',b.note??b.reason,'查看收件箱 · 以当前状态为准');
  }
  // Stable insertion order breaks ties within a single transaction. A child's
  // final receipt always precedes the parent's eventual summary.
  const rank=(p:TracePoint)=>p.kind==='summary'?2:p.kind==='return'?1:0;
  points.sort((a,b)=>Date.parse(a.at)-Date.parse(b.at) || rank(a)-rank(b));
  return {title:root.title,manager,direct:root.direct,mode:root.management,budget:root.budget,used:root.used,points};
}

function lines(source:string,max:number,count:number) {
  const rows:string[]=[];
  let current='',width=0;
  const tokens=clean(source).match(/[a-zA-Z0-9_.×=+\-/]+|[\s\S]/gu)??[];
  const widthOf=(s:string)=>Array.from(s).reduce((n,c)=>n+(/[\u0000-\u007f]/u.test(c)?0.58:1),0);
  for (const part of tokens) for (const c of widthOf(part)>max ? Array.from(part) : [part]) {
    const add=widthOf(c);
    // Keep short English words, numbers and closing punctuation intact.
    const close=/^[，。！？、”）」》….,]$/u.test(c) && width+add<=max+1;
    if (c==='\n' || (width+add>max && !close)) {
      rows.push(current.trimEnd());
      if (rows.length===count) {rows[count-1]=Array.from(rows[count-1]).slice(0,-1).join('')+'…';return rows;}
      current='';width=0;
      if (c==='\n') continue;
    }
    if (c===' ' && !current) continue;
    current+=c;width+=add;
  }
  if(current) rows.push(current);
  return rows;
}
const one=(s:string,n:number)=>lines(s,n,1)[0]||'';
const colors:Record<TraceKind,string>={start:'#545BC5',plan:'#545BC5',review:'#AC6318',grant:'#007766',reply:'#1679A2',return:'#565BC2',summary:'#08796C',waiting:'#A35424'};
export function TraceFrame({trace,index,mark='本机回执回放',caption,stamp=true}:{trace:TraceData;index:number;mark?:string;caption?:string;stamp?:boolean}) {
  const {points}=trace;
  const i=Math.max(0,Math.min(index,points.length-1));
  const active=points[i],ink=colors[active.kind];
  const begin=Math.min(Math.max(0,i-2),Math.max(points.length-5,0));
  const rows=points.slice(begin,begin+5);
  const main=lines(active.body,24,6);
  const route=one(active.actor+'   →   '+active.to,23);
  return <svg viewBox="0 0 1440 810" width="1440" height="810" xmlns="http://www.w3.org/2000/svg"
    role="img" aria-label={active.title+' '+route+' '+active.body}
    fontFamily="Microsoft YaHei, Microsoft YaHei UI, Noto Sans CJK SC, sans-serif" fill="#202844">
    <rect width="1440" height="810" rx="24" fill="#f2f4fa"/>
    <rect x="28" y="25" width="1384" height="760" rx="25" fill="#fff"/>
    <g transform="translate(72,58)">
      <rect width="49" height="49" rx="15" fill="#565bc2"/>
      <path d="M12 14h25v20H12z M12 26h8l3 3h4l3-3h7" fill="none" stroke="#fff" strokeWidth="2.5" strokeLinejoin="round"/>
      <text x="68" y="34" fontSize="28" fontWeight="700">我的收件箱</text>
      <text x="244" y="34" fontSize="24" fill="#737c95">／  调度通知</text>
      <rect x="981" y="1" width="315" height="47" rx="23" fill="#eff2ff"/>
      <text x="1138" y="32" textAnchor="middle" fontSize="21" fontWeight="600" fill="#4e56bc">{one(mark,14)}</text>
    </g>
    <path stroke="#e3e7f3" strokeWidth="2" d="M72 132H1368"/>
    <text x="74" y="198" fontWeight="700" fontSize="40">{one(trace.title,16)}</text>
    {trace.direct || trace.mode==='free' ? <g transform="translate(1130,152)">
      <rect width="224" height="62" rx="16" fill="#545ac2"/>
      <text x="112" y="40" textAnchor="middle" fontSize="24" fontWeight="700" fill="#fff">{trace.mode==='free'?'自由模式':'直接点名'}</text></g> :
      (['central','authorized','autonomous'] as const).map((key,n)=><g key={key} transform={'translate('+(849+174*n)+',152)'}>
      <rect width="166" height="62" rx="16" fill={trace.mode===key?'#545ac2':'#f4f5fa'}/>
      <text x="83" y="40" textAnchor="middle" fontSize="24" fontWeight={trace.mode===key?'700':'400'} fill={trace.mode===key?'#ffffff':'#717a92'}>{modeLabel[key]}</text></g>)}
    <text x="76" y="245" fontSize="22" fill="#65718a">{trace.direct?'交付方式　'+trace.manager+(trace.manager==='分别回复'?'':trace.mode==='free'?'接手':'汇总')+'　　 本轮交办':'总调度人　'+trace.manager+'　　 追加交办'}　{trace.used} / {trace.budget} 轮</text>
    <g transform="translate(74,282)">
      {rows.length>1 && <path stroke="#e2e5f4" strokeWidth="3" d={'M30 35V'+(35+77*(rows.length-1))}/>}
      {rows.map((p,n)=>{
        const j=n+begin,selected=j===i,done=j<i;
        return <g key={j} transform={'translate(0,'+77*n+')'}>
          {selected && <rect width="501" height="69" rx="16" fill="#eff1ff"/>}
          <circle cx="30" cy="35" r="16" fill={selected?ink:done?'#d7f1ea':'#edf0f7'}/>
          {done?<path fill="none" stroke="#1c7966" strokeWidth="3" strokeLinecap="round" d="M23 35l5 5 9-10"/>:
            <text x="30" y="41" textAnchor="middle" fontSize="17" fontWeight="700" fill={selected?'white':'#939ab1'}>{j+1}</text>}
          <text x="62" y="43" fontSize="23" fontWeight={selected?'700':'400'} fill={selected?ink:done?'#4c576f':'#818ba3'}>{one(p.actor+' · '+p.title,16)}</text>
          <text x="480" y="42" fontSize="19" textAnchor="end" fill="#6e7894">{stamp?clock(p.at):String(j+1).padStart(2,'0')}</text>
        </g>;
      })}
    </g>
    <g transform="translate(600,270)">
      <rect width="768" height="397" rx="22" stroke="#dfe4f0" fill="#f9faff" strokeWidth="2"/>
      <rect x="32" y="32" width="6" height="37" rx="3" fill={ink}/>
      <text x="54" y="60" fontSize="29" fontWeight="700" fill={ink}>{route}</text>
      <text x="34" y="109" fontSize="22" fill="#66728d">{one(active.hint,30)}</text>
      <path d="M34 139H734" stroke="#e2e6f0" strokeWidth="2"/>
      {main.map((line,k)=><text key={k} x="34" y={184+k*37} fontSize="27" fill="#232b46">{line}</text>)}
    </g>
    <g transform="translate(75,697)">
      <text fontSize="25" y="29" fill="#252f4d" fontWeight="600">{one(caption||active.title+' · '+active.hint,44)}</text>
      <text fontSize="22" y="29" x="1292" textAnchor="end" fill="#606c88">{i+1}　/　{points.length}</text>
      <rect y="51" width="1290" height="6" rx="3" fill="#eef0f7"/>
      <rect y="51" width={1290*(i+1)/points.length} height="6" rx="3" fill={ink}/>
    </g>
  </svg>;
}
