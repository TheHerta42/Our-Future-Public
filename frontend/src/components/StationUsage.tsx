import { ArrowUpRight, BarChart3, Cat, ChevronRight, Cloud, Fish, Gauge, Globe2, Laptop, ListFilter, Sparkles } from 'lucide-react';
import type { AssistantMemberId } from '../types/hub';
import type { JobUsage, StationScope, StationSnapshot, TokenSummary, UsageWindow } from '../api/station';
import { identity } from './StationDetail';
import './StationUsage.css';

const numbers=new Intl.NumberFormat('zh-CN');
const format=(v?:number|null)=>v==null?'—':numbers.format(v);
const icons={codex:Sparkles,antigravity:Cat,deepseek:Fish,gemini:Cloud,workbuddy:Laptop,'workbuddy-intl':Globe2};
const routes:Record<string,string>={
  'codex-app-server':'Codex App Server','codex-cli':'Codex CLI','deepseek-desktop':'DeepSeek 桌面桥',
  'deepseek-harness-acp':'DeepSeek ACP','antigravity-native':'Antigravity 原生连接','antigravity-acp':'Antigravity ACP',
  'gemini-hub-session':'Gemini 网页','workbuddy-desktop':'WorkBuddy 桌面桥',chat:'工作台对话',
};
const sources:Record<string,string>={
  'codex.events':'Codex 运行事件','codex.exec':'Codex CLI 回执','codex.history':'Codex 本地用量',
  'deepseek.history':'DeepSeek 本地用量','acp.prompt':'ACP 单轮回执','client.report':'客户端计数',
};
const hints:Record<AssistantMemberId,string>={
  codex:'运行事件或本机回合记录',deepseek:'本机回合记录或单轮回执',antigravity:'明确返回的单轮用量',
  gemini:'网页对话按可见文本估算',workbuddy:'桌面对话按可见文本估算','workbuddy-intl':'桌面对话按可见文本估算',
};
const windows=[['day','近 24 小时'],['week','近 7 天'],['all','累计']] as const;
function sum(rows:TokenSummary[],key:keyof TokenSummary) {
  let value:number|null=null;
  for(const row of rows) {
    const n=row[key];
    if(n!=null) value=(value??0)+n;
  }
  return value;
}
export function totalsLine(v?:TokenSummary) {
  if(!v?.entries) return '';
  return [v.measured?'实报 '+format(v.totalTokens):'',v.estimated?'估算 ≈ '+format(v.estimatedTokens):'']
    .filter(Boolean).join(' · ') || '暂无用量回报';
}
export function jobLine(u?:JobUsage) {
  if(!u || u.kind==='pending') return '';
  if(u.kind==='unknown') return '用量未回报';
  return (u.kind==='estimated'?'≈ ':u.kind==='partial'?'部分 ':'')+format(u.totalTokens)+' Token';
}
export function JobMeter({usage:u}:{usage:JobUsage}) {
  const estimate=u.kind==='estimated';
  const route=u.transport && routes[u.transport];
  const label=u.kind==='pending'?'等待本次执行结束':jobLine(u);
  const source=u.sources?.map(s=>sources[s]).filter(Boolean).join('、');
  const reason=u.transport==='workbuddy-desktop'||u.transport==='gemini-hub-session'?'窗口没有返回用量。':
    u.transport==='antigravity-native'?'原生回执未含用量。':'未取得可归属的单轮计数。';
  const note=estimate?reason+'按可见问答估算，不含内部上下文、工具及重试。':
    u.kind==='unknown'?'没有能归到这条调度的单轮计数或完整问答，未计入总数。':
    u.kind==='pending'?'完成后自动整理用量。':
    [source,u.runs>1?`${u.runs} 次执行中 ${u.reportedRuns} 次有回报`:'',u.calls?u.calls+' 次模型调用':''].filter(Boolean).join(' · ');
  return <section className="stm-job" data-estimate={estimate} aria-label="本条调度用量">
    <div><strong>{label}</strong>{route && <span>{u.runs>1?'最近接入 · ':''}{route}</span>}</div>
    {u.totalTokens!=null && <div>{([['输入',u.inputTokens],['输出',u.outputTokens],
      ['缓存读取',u.cachedInputTokens],['推理',u.reasoningTokens]] as const).map(([name,n])=>
      n!=null && <span key={name}>{name} <b>{format(n)}</b></span>)}</div>}
    {note && <small>{note}</small>}
  </section>;
}

type Props={ data:StationSnapshot; period:UsageWindow; setPeriod:(v:UsageWindow)=>void; scope:StationScope; setScope:(v:StationScope)=>void;
  jobs:(id:AssistantMemberId)=>void; pick:(id:AssistantMemberId)=>void };
export function StationUsage({data,scope,setScope,jobs,pick,period,setPeriod}:Props) {
  const lines=data.providers.map(p=>{
    const models=(p.usageByModel??[]).filter(m=>m[period].entries).map(m=>({name:m.model,values:m[period]}))
      .sort((a,b)=>(b.values.totalTokens??0)-(a.values.totalTokens??0)||b.values.entries-a.values.entries);
    const items=models.length?models.map(m=>m.values):period==='all' && p.usage?[p.usage]:[];
    return {p,models,items};
  });
  const rows=lines.flatMap(line=>line.items);
  const n=(k:keyof TokenSummary)=>sum(rows,k)??0;
  const value=(k:keyof TokenSummary)=>format(sum(rows,k));
  const entries=n('entries'), measured=n('measured'), estimated=n('estimated'), missing=n('missing'), partial=n('partial');
  const width=(amount:number)=>`${entries?100*amount/entries:0}%`;
  return <section className="stm-view" aria-label="Token 用量">
    <div className="stm-tools">
      <div className="st-scope"><ListFilter size={16}/><select aria-label="调度范围" value={scope}
        onChange={e=>setScope(e.target.value as StationScope)}>
        {data.projectId&&<option value="project">当前项目</option>}<option value="all">全部项目</option>
      </select></div>
      <div className="stm-period" role="group" aria-label="统计时间">
        {windows.map(([key,name])=><button key={key} aria-pressed={period===key} onClick={()=>setPeriod(key)}>{name}</button>)}
      </div>
    </div>
    <div className="stm-cards">
      <section>
        <h4><Gauge size={16}/>实报 Token</h4><strong>{value('totalTokens')}</strong>
        <small>输入 {value('inputTokens')}　输出 {value('outputTokens')}</small>
        {sum(rows,'cachedInputTokens')!=null && <small>已知缓存读取 {value('cachedInputTokens')} · 已含在实报内</small>}
      </section>
      <section>
        <h4><BarChart3 size={16}/>可见文本估算</h4><strong>{estimated?'≈ ':''}{value('estimatedTokens')}</strong>
        <small>输入 {value('estimatedInput')}　输出 {value('estimatedOutput')}</small>
        {estimated>0 && <small>仅可见问答 · 单独统计</small>}
      </section>
      <section>
        <h4>调度覆盖 <span>{entries} 条</span></h4>
        <div className="stm-track" aria-hidden="true"><i style={{width:width(measured)}}/><i style={{width:width(estimated)}}/></div>
        <small>实报 {measured}{partial?'（部分 '+partial+'）':''}　估算 {estimated}　缺失 {missing}</small>
      </section>
    </div>
    <div className="stm-intro">
      <h4>助手与模型</h4>
      <small role="status">{data.meter==='preparing'?'正在本机补齐记录…':
        data.meter==='unavailable'?'暂时无法补齐本机记录，已保留现有结果':
        !entries?'暂无可统计的记录，任务完成后会自动更新':'按调度更新时间统计 · 展开查看模型明细'}</small>
    </div>
    <div className="stm-list">
      {lines.map(({p,models,items})=>{
        const Icon=icons[p.id],{name,engine}=identity(p.id);
        const count=sum(items,'entries')??0;
        const actual=sum(items,'totalTokens'),approx=sum(items,'estimatedTokens');
        return <details key={p.id} className="stm-group">
          <summary>
            <span className="st-icon" data-id={p.id}><Icon size={17}/></span>
            <span className="stm-name"><b>{name}</b> <small>{engine}</small>
              <small>{count?`${count} 条调度 · ${models.length} 组模型记录`:hints[p.id]}</small></span>
            <span className="stm-val">实报 <b>{format(actual)}</b></span>
            <span className="stm-val stm-approx">估算 <b>{approx!=null?'≈ ':''}{format(approx)}</b></span>
            <ChevronRight size={16}/>
          </summary>
          <div className="stm-fold">
            {models.map(({name:model,values:v})=><div className="stm-model" key={model??''}>
              <div><b>{model||'模型未回报'}</b><small>{v.entries} 条 · 实报 {v.measured}{v.partial?'（部分 '+v.partial+'）':''}
                {' · 估算 '+v.estimated}{v.missing?' · 缺失 '+v.missing:''}</small></div>
              <div><b>实报 {format(v.totalTokens)}</b>
                {v.measured>0 && <small>输入 {format(v.inputTokens)} · 输出 {format(v.outputTokens)}</small>}
                {(v.cachedInputTokens!=null||v.reasoningTokens!=null) &&
                  <small>缓存读取 {format(v.cachedInputTokens)} · 推理 {format(v.reasoningTokens)}</small>}</div>
              <div><b>估算 {v.estimated?'≈ ':''}{format(v.estimatedTokens)}</b>
                {v.estimated>0 && <small>输入 {format(v.estimatedInput)} · 输出 {format(v.estimatedOutput)}</small>}</div>
            </div>)}
            <div className="stm-links"><small>{hints[p.id]}</small>
              <button onClick={()=>pick(p.id)}>连接与模型</button>
              <button className="st-primary" onClick={()=>jobs(p.id)}>全部记录<ArrowUpRight size={13}/></button>
            </div>
          </div>
        </details>;
      })}
    </div>
    <p className="stm-note">实报来自助手回执或可核对的本机记录。缓存和推理只列出已回报的分项，无需再加。
      估算只计算可见文字，单独展示，不代表账单。进行中且尚未回报的调度暂不计入覆盖数。外部中转站 独立统计。</p>
  </section>;
}
