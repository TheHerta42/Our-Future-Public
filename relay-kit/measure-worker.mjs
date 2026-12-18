import {parentPort} from 'node:worker_threads';
import {readMeters} from './client-meters.mjs';
let piece;
async function sizeOf(value) {
  if (typeof value!=='string' || value.length>1_000_000) return null;
  piece??=(await import('./tokenizer.mjs')).countPiece;
  // Bound individual BPE merges for long unbroken text. Never send text
  // to an inference endpoint or treat user-entered special tokens as code.
  let n=0;
  for (let offset=0;offset<value.length;) {
    let end=Math.min(value.length,offset+512);
    if (end<value.length && /[\uD800-\uDBFF]/.test(value[end-1])) end--;
    n+=piece(value.slice(offset,end));
    offset=end;
  }
  return n;
}
parentPort.on('message',async({roots,runs,texts})=>{
  const readings=[];
  let archived=new Map();
  try { archived=readMeters(roots,runs); } catch {}
  for(const {ref,stamp} of runs) {
    const usage=archived.get(ref);
    readings.push({scope:'run',ref,stamp,usage});
  }
  for(const {scope,ref,stamp,input,output} of texts) {
    let usage;
    try {
      const inputTokens=await sizeOf(input);
      const outputTokens=await sizeOf(output);
      if (inputTokens!==null && outputTokens!==null && inputTokens+outputTokens>0)
        usage={inputTokens,outputTokens,totalTokens:inputTokens+outputTokens,source:'visible.o200k'};
    } catch {}
    readings.push({scope,ref,stamp,usage});
  }
  parentPort.postMessage(readings);
});
