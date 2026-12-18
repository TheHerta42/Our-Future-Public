// Only numerical, turn-scoped counters can enter the reported column. A
// cache read and reasoning are breakdowns, never additional billable calls.
export const tokenFields = ['totalTokens','inputTokens','outputTokens','cachedInputTokens','reasoningTokens'];
export const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
export function counters(value) {
  if (!value || typeof value !== 'object') return null;
  const get=(camel,snake)=>count(value[camel]) ?? count(value[snake]);
  const inputTokens=get('inputTokens','input_tokens');
  const outputTokens=get('outputTokens','output_tokens');
  const cachedInputTokens=get('cachedInputTokens','cached_input_tokens') ?? count(value.cachedReadTokens);
  const reasoningTokens=get('reasoningTokens','reasoning_output_tokens') ?? count(value.reasoningOutputTokens) ?? count(value.thoughtTokens);
  const totalTokens=get('totalTokens','total_tokens') ??
    (inputTokens!==null && outputTokens!==null ? count(inputTokens+outputTokens) : null);
  if (totalTokens===null || inputTokens>totalTokens || outputTokens>totalTokens ||
      cachedInputTokens>totalTokens || reasoningTokens>totalTokens) return null;
  return {totalTokens,inputTokens,outputTokens,cachedInputTokens,reasoningTokens};
}

export function combine(parts) {
  if (!parts.length || parts.some(p=>count(p?.totalTokens)===null)) return null;
  const result={};
  for (const k of tokenFields) {
    result[k]=parts.every(p=>count(p[k])!==null) ? count(parts.reduce((v,p)=>v+p[k],0)) : null;
  }
  return counters(result);
}

export function acpUsage(value,resumed=false) {
  // v1 agents can report either a session counter or a turn. usage_update.used
  // is a context gauge. Do not add either one as a completed turn on resume.
  if (!value || resumed && value.scope!=='turn') return null;
  if (count(value.totalTokens)===null && (value.cachedReadTokens || value.cachedWriteTokens || value.thoughtTokens)) return null;
  return counters(value);
}

export function newCodexTurn(resumed=false) {
  let prior=null, samples=[], invalid=resumed;
  return {
    add(usage) {
      if (invalid) return;
      const all=counters(usage?.total), last=counters(usage?.last);
      if (!all || !last) return;
      if (prior && all.totalTokens===prior.totalTokens) return;
      if (all.totalTokens!==(prior?.totalTokens??0)+last.totalTokens) { invalid=true;return; }
      prior=all;
      samples.push(last);
    },
    result() {
      return !invalid && prior && prior.totalTokens>0 ? { ...prior,calls:samples.length } : null;
    },
  };
}

export const sourceIds=['codex.events','codex.exec','codex.history','deepseek.history','acp.prompt','client.report'];
export function report(value,source) {
  const data=counters(value);
  return data && sourceIds.includes(source) ?
    { ...data,source,calls:count(value.calls) || null } : null;
}

export function organizeUsage(rows) {
  const summary={entries:0,measured:0,partial:0,estimated:0,missing:0,
    totalTokens:null,inputTokens:null,outputTokens:null,cachedInputTokens:null,reasoningTokens:null,
    estimatedTokens:null,estimatedInput:null,estimatedOutput:null};
  const add=(k,n)=>{ if (count(n)!==null) summary[k]=(summary[k]??0)+n; };
  for (const item of rows) {
    if (!item || item.kind==='pending') continue;
    summary.entries++;
    if (item.kind==='estimated' && count(item.totalTokens)!==null) {
      summary.estimated++;
      add('estimatedTokens',item.totalTokens); add('estimatedInput',item.inputTokens); add('estimatedOutput',item.outputTokens);
    } else if (['reported','partial'].includes(item.kind) && count(item.totalTokens)!==null) {
      summary.measured++;
      if (item.kind==='partial') summary.partial++;
      for (const field of tokenFields) add(field,item[field]);
    } else summary.missing++;
  }
  return summary;
}

// Compact, numeric, allowlisted peer projection. No job, session or model IDs.
export function publicUsage(input) {
  if (!input || count(input.entries)===null) return;
  const {entries,measured,estimated,missing,partial}=input;
  if ([measured,estimated,missing,partial].some(n=>count(n)===null) ||
      measured+estimated+missing!==entries || partial>measured) return;
  return { entries,measured,estimated,missing,partial,
    totalTokens:measured ? count(input.totalTokens) : null,
    estimatedTokens:estimated ? count(input.estimatedTokens) : null };
}
