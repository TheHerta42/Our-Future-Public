import { Fragment, type ReactNode } from 'react';
import './ReceiptCard.css';

/** Render authored text as React nodes. Raw HTML and embedded resources stay inert. */
function inline(text: string): ReactNode[] {
  const parts = text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\[[^\[\]\n]+\]\(https?:\/\/[^\s)]+\))/g);
  return parts.map((part, index) => {
    if (!part || index % 2 === 0) return part;
    if (part.startsWith('`')) return <code key={index}>{part.slice(1, -1)}</code>;
    if (part.startsWith('**')) return <strong key={index}>{part.slice(2, -2)}</strong>;
    if (part.startsWith('*')) return <em key={index}>{part.slice(1, -1)}</em>;
    const split = part.indexOf('](');
    return <a key={index} href={part.slice(split + 2, -1)} target="_blank" rel="noopener noreferrer">{part.slice(1, split)}</a>;
  });
}

function Diff({ text }: { text: string }) {
  return <pre className="receipt-diff" aria-label="代码差异"><code>{text.split('\n').map((line, index) => {
    let style = '';
    if (line.startsWith('@@') || /^(?:--- |\+\+\+ |diff --git |index )/.test(line)) style = 'diff-file';
    else if (line.startsWith('+')) style = 'diff-add';
    else if (line.startsWith('-')) style = 'diff-remove';
    return <span className={style} key={index}>{line}{'\n'}</span>;
  })}</code></pre>;
}

function tableCells(line: string) {
  return line.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim());
}

const listMarker = /^\s*([-*+]\s+|\d+[.)]\s+)(.*)$/;
const fenceMarker = /^\s*(`{3,}|~{3,})\s*([^\s]*)\s*$/;
const headingMarker = /^\s*(#{1,6})\s+(.+)$/;
const blockMarker = /^\s*(?:`{3,}|~{3,}|#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s?)/;
const rowSeparator = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;

function markdownBlocks(text: string) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const result: ReactNode[] = [];
  let cursor = 0;
  while (cursor < lines.length) {
    const key = cursor;
    const line = lines[cursor++];
    if (!line.trim()) continue;
    const fence = line.match(fenceMarker);
    const heading = line.match(headingMarker);
    const list = line.match(listMarker);
    if (fence) {
      const content: string[] = [];
      const end = new RegExp('^\\s*' + fence[1][0] + '{' + fence[1].length + ',}\\s*$');
      while (cursor < lines.length && !end.test(lines[cursor])) content.push(lines[cursor++]);
      if (cursor < lines.length) cursor++;
      const body = content.join('\n');
      result.push(/^(diff|patch)$/i.test(fence[2])
        ? <Diff key={key} text={body} /> : <pre key={key}><code>{body}</code></pre>);
    } else if (heading) {
      const Tag = heading[1].length === 1 ? 'h3' : heading[1].length === 2 ? 'h4' : 'h5';
      result.push(<Tag key={key}>{inline(heading[2])}</Tag>);
    } else if (list) {
      const ordered = /^\d/.test(list[1]);
      const Tag = ordered ? 'ol' : 'ul';
      const items = [list[2]];
      while (cursor < lines.length) {
        const next = lines[cursor].match(listMarker);
        if (!next || /^\d/.test(next[1]) !== ordered) break;
        items.push(next[2]);
        cursor++;
      }
      result.push(<Tag key={key} start={ordered ? parseInt(list[1], 10) : undefined}>
        {items.map((item, index) => <li key={index}>{inline(item)}</li>)}
      </Tag>);
    } else if (line.includes('|') && rowSeparator.test(lines[cursor] ?? '')) {
      const columns = tableCells(line);
      const rows: string[][] = [];
      cursor++;
      while (cursor < lines.length && lines[cursor].includes('|') && lines[cursor].trim()) rows.push(tableCells(lines[cursor++]));
      result.push(<div className="receipt-table" key={key}><table>
        <thead><tr>{columns.map((column, index) => <th key={index}>{inline(column)}</th>)}</tr></thead>
        <tbody>{rows.map((row, i) => <tr key={i}>{row.map((cell, j) => <td key={j}>{inline(cell)}</td>)}</tr>)}</tbody>
      </table></div>);
    } else if (/^\s*>/.test(line)) {
      const quote = [line.replace(/^\s*>\s?/, '')];
      while (cursor < lines.length && /^\s*>/.test(lines[cursor])) quote.push(lines[cursor++].replace(/^\s*>\s?/, ''));
      result.push(<blockquote key={key}>{inline(quote.join('\n'))}</blockquote>);
    } else {
      const paragraph = [line];
      while (cursor < lines.length && lines[cursor].trim() && !blockMarker.test(lines[cursor])
        && !(lines[cursor].includes('|') && rowSeparator.test(lines[cursor + 1] ?? ''))) paragraph.push(lines[cursor++]);
      result.push(<p key={key}>{paragraph.map((part, i) => <Fragment key={i}>{i > 0 && <br />}{inline(part)}</Fragment>)}</p>);
    }
  }
  return result;
}

export function receiptFileFormat(name: string, mime: string): 'diff' | 'markdown' | null {
  if (/\.(diff|patch)$/i.test(name) || /(?:x-)?(?:diff|patch)\b/i.test(mime)) return 'diff';
  if (/\.(md|markdown)$/i.test(name) || /markdown/i.test(mime)) return 'markdown';
  return null;
}

export function ReceiptDocument({ text, format }: { text: string; format?: 'markdown' | 'diff' }) {
  if (format === 'diff' || (!format && /^(?:diff --git |--- [^\n]+\r?\n\+\+\+ |@@ -\d)/.test(text))) {
    return <Diff text={text.replace(/\r\n?/g, '\n')} />;
  }
  return <div className="receipt-markdown">{markdownBlocks(text)}</div>;
}
