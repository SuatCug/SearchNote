import { useState, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';

// Asistan cevaplarının Markdown görünümü (bağımlılıksız, küçük bir alt küme): paragraflar, ### başlıklar,
// madde / numaralı listeler (bir seviye iç içe), tablolar, kod blokları (kopyala düğmesiyle), alıntı ve satır içi
// **kalın**, *italik*, `kod`. HTML yorumlanmaz (her şey React metni olarak basılır), bu yüzden XSS riski yoktur.
// [n] kaynak atıfları metinde gösterilmez: kaynaklar cevabın altında listelenir.

const stripCitations = (text: string) => text.replace(/[ \t]*\[\d{1,2}\]/g, '');

type Block =
  | { type: 'p'; text: string }
  | { type: 'h'; level: number; text: string }
  | { type: 'code'; lang: string; code: string }
  | { type: 'list'; ordered: boolean; start: number; items: { text: string; children: string[]; ordered: boolean }[] }
  | { type: 'table'; header: string[]; align: ('left' | 'center' | 'right')[]; rows: string[][] }
  | { type: 'quote'; text: string }
  | { type: 'hr' };

const LIST_RE = /^(\s*)([-*+•]|\d+[.)])\s+(.*)$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

const splitRow = (line: string) =>
  line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());

function parseMarkdown(raw: string): Block[] {
  const lines = stripCitations(raw).replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) blocks.push({ type: 'p', text: para.join('\n').trim() });
    para = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^\s*(```|~~~)\s*([\w+#.-]*)\s*$/);
    if (fence) {
      flush();
      const code: string[] = [];
      i++;
      // Akış sürerken kapanmamış blok: geldiği kadar gösterilir.
      while (i < lines.length && !/^\s*(```|~~~)\s*$/.test(lines[i])) code.push(lines[i++]);
      blocks.push({ type: 'code', lang: fence[2], code: code.join('\n') });
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (heading) {
      flush();
      blocks.push({ type: 'h', level: heading[1].length, text: heading[2] });
      continue;
    }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush();
      blocks.push({ type: 'hr' });
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1])) {
      flush();
      const header = splitRow(line);
      const align = splitRow(lines[i + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : 'left') as 'left');
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(splitRow(lines[i++]));
      i--;
      blocks.push({ type: 'table', header, align, rows });
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      flush();
      const quote: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) quote.push(lines[i++].replace(/^\s*>\s?/, ''));
      i--;
      blocks.push({ type: 'quote', text: quote.join('\n') });
      continue;
    }
    const item = line.match(LIST_RE);
    if (item) {
      flush();
      const ordered = /\d/.test(item[2]);
      const baseIndent = item[1].length;
      const list: Extract<Block, { type: 'list' }> = { type: 'list', ordered, start: ordered ? parseInt(item[2], 10) : 1, items: [] };
      while (i < lines.length) {
        const m = lines[i].match(LIST_RE);
        if (m && m[1].length <= baseIndent + 1) {
          list.items.push({ text: m[3], children: [], ordered: false });
        } else if (m && list.items.length) {
          const last = list.items[list.items.length - 1];
          last.children.push(m[3]);
          last.ordered = /\d/.test(m[2]);
        } else if (lines[i].trim() && /^\s{2,}/.test(lines[i]) && list.items.length) {
          // Maddenin devam satırı.
          list.items[list.items.length - 1].text += `\n${lines[i].trim()}`;
        } else break;
        i++;
      }
      i--;
      blocks.push(list);
      continue;
    }
    para.push(line);
  }
  flush();
  return blocks;
}

// Satır içi: `kod`, **kalın**, *italik* / _italik_. Kod içi biçimlenmez.
function renderInline(text: string, keyPrefix = ''): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(`+)([^`]+?)\1|\*\*([^*]+?)\*\*|__([^_]+?)__|(?<![\w*])\*(?!\s)([^*\n]+?)\*(?!\w)|(?<![\w_])_(?!\s)([^_\n]+?)_(?!\w)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const key = `${keyPrefix}${k++}`;
    if (m[2] !== undefined) {
      out.push(
        <code key={key} className="rounded bg-gray-100 px-1 py-0.5 font-mono text-[0.88em] text-navy-800">
          {m[2]}
        </code>
      );
    } else if (m[3] !== undefined || m[4] !== undefined) {
      out.push(
        <strong key={key} className="font-semibold text-gray-900">
          {renderInline(m[3] ?? m[4], `${key}-`)}
        </strong>
      );
    } else {
      out.push(<em key={key}>{renderInline(m[5] ?? m[6], `${key}-`)}</em>);
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Pano izni yoksa sessizce geçilir.
    }
  };
  return (
    <div className="overflow-hidden rounded-lg border border-gray-200 bg-gray-900">
      <div className="flex items-center justify-between bg-gray-800 px-3 py-1 text-xs text-gray-300">
        <span>{lang || 'code'}</span>
        <button type="button" onClick={copy} className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-gray-700 hover:text-white">
          {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre className="overflow-x-auto px-3 py-2.5 text-[13px] leading-relaxed text-gray-100">
        <code className="font-mono">{code}</code>
      </pre>
    </div>
  );
}

const HEADING_CLASS: Record<number, string> = {
  1: 'text-lg font-bold',
  2: 'text-base font-bold',
  3: 'text-[15px] font-semibold',
};

export default function Markdown({ text }: { text: string }) {
  const blocks = parseMarkdown(text);
  return (
    <div className="space-y-2.5 text-[15px] leading-relaxed text-gray-800">
      {blocks.map((block, i) => {
        switch (block.type) {
          case 'p':
            return (
              <p key={i} className="whitespace-pre-line break-words">
                {renderInline(block.text)}
              </p>
            );
          case 'h':
            return (
              <p key={i} role="heading" aria-level={Math.min(block.level + 1, 6)} className={`pt-1 text-gray-900 ${HEADING_CLASS[block.level] ?? HEADING_CLASS[3]}`}>
                {renderInline(block.text)}
              </p>
            );
          case 'code':
            return <CodeBlock key={i} lang={block.lang} code={block.code} />;
          case 'quote':
            return (
              <blockquote key={i} className="whitespace-pre-line border-l-4 border-navy-100 pl-3 text-gray-600">
                {renderInline(block.text)}
              </blockquote>
            );
          case 'hr':
            return <hr key={i} className="border-gray-200" />;
          case 'table':
            return (
              <div key={i} className="overflow-x-auto rounded-lg border border-gray-200">
                <table className="min-w-full text-sm">
                  <thead className="bg-gray-50">
                    <tr>
                      {block.header.map((cell, j) => (
                        <th key={j} style={{ textAlign: block.align[j] }} className="border-b border-gray-200 px-3 py-2 font-semibold text-gray-900">
                          {renderInline(cell)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="bg-white">
                    {block.rows.map((row, r) => (
                      <tr key={r} className="border-b border-gray-100 last:border-0">
                        {block.header.map((_, j) => (
                          <td key={j} style={{ textAlign: block.align[j] }} className="px-3 py-2 align-top">
                            {renderInline(row[j] ?? '')}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case 'list': {
            const Tag = block.ordered ? 'ol' : 'ul';
            return (
              <Tag key={i} start={block.ordered && block.start !== 1 ? block.start : undefined} className={`space-y-1 pl-5 ${block.ordered ? 'list-decimal' : 'list-disc'}`}>
                {block.items.map((item, j) => {
                  const Sub = item.ordered ? 'ol' : 'ul';
                  return (
                    <li key={j} className="whitespace-pre-line break-words">
                      {renderInline(item.text)}
                      {item.children.length > 0 && (
                        <Sub className={`mt-1 space-y-0.5 pl-5 ${item.ordered ? 'list-decimal' : 'list-[circle]'}`}>
                          {item.children.map((child, c) => (
                            <li key={c}>{renderInline(child)}</li>
                          ))}
                        </Sub>
                      )}
                    </li>
                  );
                })}
              </Tag>
            );
          }
        }
      })}
    </div>
  );
}
