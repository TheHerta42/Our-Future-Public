// Run from the repository root. Inspect the exact staged blobs, even when
// the working files have been edited since staging. Never print file content.
import { execFileSync } from 'node:child_process';
import { TextDecoder } from 'node:util';

const allowed = [
  /^(?:\.gitattributes|\.gitignore|LICENSE|(?:README|CONTRIBUTING|SECURITY|PRIVACY)\.md)$/,
  /^Start-Our-Future(?:-Chat|-Desktop)?\.cmd$/,
  /^tools\/check-public\.mjs$/,
  /^backend\/(?:runtime\/)?[\w.-]+\.mjs$/,
  /^backend\/windows-folder-picker\.cjs$/,
  /^backend\/fixtures\/(?:workbuddy-paths\.mjs|ledger-v1\.csv)$/,
  /^backend\/runtime\/deepseek-native-plugin\/(?:[\w.-]+\.m?js|README\.md|\.gitignore|package\.json|cordis\.patch\.yml)$/,
  /^(?:desktop|frontend|relay-kit)\/package(?:-lock)?\.json$/,
  /^relay-kit\/[\w.-]+\.mjs$/,
  /^desktop\/(?:[\w.-]+\.cjs|test\/[\w.-]+\.test\.mjs)$/,
  /^desktop\/tray-source\/(?:Program\.cs|build-icon\.cjs|OurFutureTray\.csproj|build\.cmd|NuGet\.Config)$/,
  /^workbuddy-bridge\/(?:(?:tests\/)?[\w.-]+\.(?:cs|csproj)|build\.cmd|NuGet\.Config|Import-WindowsUia\.ps1|WorkBuddyUia\.targets)$/,
  /^frontend\/(?:vite\.config\.ts|tsconfig\.json|index\.html)$/,
  /^frontend\/public\/[\w.-]+\.(?:css|js|html)$/,
  /^frontend\/src\/(?:[\w-]+\/)*[\w.-]+\.(?:css|tsx?)$/,
];
const privatePath = /(?:^|\/)(?:node_modules|data|dist|logs?|runs?|workspace|bin|obj|coverage|profiles?|secrets?|backups?|\.git)(?:\/|$)|\.(?:local|env|bak|sqlite(?:3)?|key|pem|pfx|db|credentials|har|dump)(?:\.|$)/i;
const patterns = [
  ['private key material', /-----BEGIN (?:[\w ]+ )?PRIVATE KEY-----\s+[A-Za-z0-9+/=]{32}/],
  ['access token', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[\w]{40,}|glpat-[\w-]{20,}|sk-(?:proj-)?[\w-]{24,}|AIza[\w-]{35}|AKIA[A-Z0-9]{16})\b/],
  ['credentials in URL', /https?:\/\/[^\s/@:]+:[^\s/@]+@/i],
  ['operator link', /\/open\?token=[A-Za-z0-9._~-]{20,}/],
  ['home directory', /(?:[a-z]:[\\/]+users[\\/]+|\/(?:users|home)\/)(?!(?:tester|example|public|default|user)(?:[\\/]|$))[a-z0-9_\u3400-\u9fff][^\\/\s'"$]+[\\/]/i],
  ['email address', /[\w.+-]+@(?!(?:[\w-]+\.)*(?:example\.(?:com|org|net)|test|invalid|localhost)\b)[\w.-]+\.[A-Za-z]{2,}\b/i],
  ['hidden control character', /[\0\u202a-\u202e\u2066-\u2069]/],
];
function git(args, input) {
  return execFileSync('git', args, {input, maxBuffer: 40 * 1024 * 1024, windowsHide:true});
}
function inspect() {
  if (git(['rev-parse','--show-prefix']).toString().trim()) throw Error('Run at the repository root.');
  const rows = git(['ls-files','--stage','-z']).toString('utf8').split('\0').filter(Boolean);
  if (!rows.length) throw Error('The index is empty.');
  const objects = [];
  let failures = 0;
  function reject(i, reason) {
    console.error('Index entry ' + (i + 1) + ' — ' + reason);
    failures++;
  }
  const seen = new Set();
  rows.forEach((row, i) => {
    const match = /^100644 ([a-f0-9]{40,64}) 0\t([a-zA-Z0-9./_-]+)$/.exec(row);
    if (!match) return reject(i,'unexpected mode, name, or unresolved conflict');
    const [, id, name] = match;
    if (!allowed.some(re => re.test(name)) || privatePath.test(name) || seen.has(name.toLowerCase())) {
      return reject(i,'unapproved path or case collision');
    }
    seen.add(name.toLowerCase());
    objects.push({id,name,i});
  });
  if (objects.length) {
    const data = git(['cat-file','--batch'],objects.map(x => x.id + '\n').join(''));
    const decoder = new TextDecoder('utf-8', {fatal:true});
    let cursor = 0;
    for (const {id,name,i} of objects) {
      const end = data.indexOf(10,cursor);
      const [oid,kind,bytes] = data.toString('ascii',cursor,end).split(' ');
      const size = Number(bytes);
      if (end < 0 || oid !== id || kind !== 'blob' || !Number.isSafeInteger(size) ||
          size < 0 || data[end + 1 + size] !== 10) throw Error('Incomplete Git object stream.');
      const buffer = data.subarray(end + 1,end + 1 + size);
      cursor = end + 2 + size;
      if (size > 2 * 1024 * 1024) { reject(i,'oversize source file'); continue; }
      let body;
      try { body = decoder.decode(buffer); } catch { reject(i,'invalid UTF-8'); continue; }
      if (name.endsWith('.csv') && body !== 'amount\n12\n18\n') reject(i,'unexpected fixture');
      for (const [reason,re] of patterns) {
        const position = body.search(re);
        if (position !== -1) {
          const line = body.slice(0,position).split('\n').length;
          reject(i,name + ' line ' + line + ' — ' + reason);
        }
      }
    }
    if (cursor !== data.length) throw Error('Unexpected Git object stream.');
  }
  if (failures) throw Error('Review the index before sharing. Findings: ' + failures);
  console.log('Checked ' + rows.length + ' staged files. Review the diff and commit history separately.');
}
try { inspect(); }
catch (err) {
  console.error(err.code || err.status ? 'Git index verification failed.' : err.message);
  process.exitCode = 1;
}
