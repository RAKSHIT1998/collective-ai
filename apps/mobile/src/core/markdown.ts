// Block-level Markdown parsing for chat rendering (pure, unit-tested).
export type Block = { kind: 'code'; lang: string; text: string } | { kind: 'h'; level: number; text: string } | { kind: 'li'; marker: string; text: string } | { kind: 'p'; text: string };

export function parseBlocks(src: string): Block[] {
  const out: Block[] = [];
  const lines = src.split('\n');
  let para: string[] = [];
  const flush = () => {
    if (para.length) out.push({ kind: 'p', text: para.join('\n') });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const fence = l.match(/^\s*```(\S*)/);
    if (fence) {
      flush();
      const body: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) body.push(lines[i++]);
      out.push({ kind: 'code', lang: fence[1], text: body.join('\n') }); // unterminated fence while streaming is fine
      continue;
    }
    const h = l.match(/^(#{1,3})\s+(.*)/);
    const li = l.match(/^\s*([-*•]|\d+\.)\s+(.*)/);
    if (h) {
      flush();
      out.push({ kind: 'h', level: h[1].length, text: h[2] });
    } else if (li) {
      flush();
      out.push({ kind: 'li', marker: /\d/.test(li[1]) ? li[1] : '•', text: li[2] });
    } else if (l.trim() === '') flush();
    else para.push(l);
  }
  flush();
  return out;
}
