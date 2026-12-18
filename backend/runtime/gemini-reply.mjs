// A Tasks answer is read from the rendered page. Keep the original in the
// archive. Only repair an unambiguous three-field *text* receipt, never a tool,
// a delegation, an approval, a patch, or a workflow control.
const wrap = text => text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, '$1').replace(/^JSON\s*\n/i, '');

export function isPlainReceipt(reply) {
  return !!reply && typeof reply === 'object' && !Array.isArray(reply) &&
    Object.keys(reply).length === 3 && ['complete','decision'].includes(reply.outcome) &&
    ['summary','body'].every(k => typeof reply[k] === 'string' && reply[k].trim() && !reply[k].includes('\0'));
}

// KaTeX may expose two parallel runs of the same expression in innerText:
// first the accessible glyphs and then the visible base/subscript pairs.
// Collapse them only when both independently reduce to the very same formula.
function readableMath(text) {
  return text.replace(/\r?\n((?:[\p{L}\p{N}=+−∪∩×/<>≤≥±]\r?\n){2,96})((?:[=+−∪∩×/<>≤≥±]?[A-Za-z]\r?\n[A-Za-z0-9]{1,15}\r?\n\t\u200b\r?\n(?:\r?\n)?){1,16})/gu,
    (full,accessible,visible)=>{
      const normalized=accessible.replace(/\s/g,'').normalize('NFKC');
      if(normalized!==visible.replace(/[\s\u200b]/g,'')) return full;
      return visible.replace(/([A-Za-z])\r?\n([A-Za-z0-9]+)\r?\n\t\u200b\r?\n(?:\r?\n)?/g,'$1_$2');
    });
}

function repairTextReceipt(clean, originalError) {
  // Only whitespace inside a quoted string can be escaped. Do not guess
  // missing quotes, strip surrounding prose or accept ambiguous duplicate keys.
  if (clean.length>512*1024 || !/[\t\r\n]/.test(clean)) throw originalError;
  let result='', quoted=false, escaped=false, changed=false;
  const keys=new Set();
  let start=0;
  for(let i=0;i<clean.length;i++) {
    const c=clean[i];
    if (escaped) { escaped=false; result+=c; continue; }
    if (quoted && c==='\\') { escaped=true; result+=c; continue; }
    if (c==='"') {
      if (!quoted) start=i+1;
      else if (/^\s*:/.test(clean.slice(i+1))) {
        const key=clean.slice(start,i);
        if(!['summary','body','outcome'].includes(key) || keys.has(key)) throw originalError;
        keys.add(key);
      }
      quoted=!quoted;
    }
    if (quoted && (c==='\n' || c==='\r' || c==='\t')) {
      result+=c==='\n'?'\\n':c==='\r'?'\\r':'\\t';changed=true;
    } else result+=c;
  }
  if (!changed || keys.size!==3) throw originalError;
  const reply=JSON.parse(result);
  if(!isPlainReceipt(reply)) throw originalError;
  return {...reply,summary:readableMath(reply.summary),body:readableMath(reply.body)};
}

export function readGeminiReply(text) {
  const clean=wrap(text);
  let reply;
  try { reply=JSON.parse(clean); }
  catch (error) { return {reply:repairTextReceipt(clean,error),repaired:true}; }
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) throw Error('请返回一个 JSON 对象。');
  return {reply,repaired:false};
}
