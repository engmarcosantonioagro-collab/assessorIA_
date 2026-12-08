import { Fragment, type ReactNode } from 'react';

/**
 * Markdown mínimo para os textos legais (docs/legal): títulos, parágrafos, listas, tabelas, **negrito**,
 * `código` e [links](/x). Gera elementos React — nada de HTML cru, então o texto não injeta script.
 */
export function parseLegal(md: string): { draft: boolean; blocks: ReactNode[] } {
  const draft = /<!--\s*RASCUNHO\s*-->/i.test(md);
  const lines = md.replace(/<!--[\s\S]*?-->/g, '').replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    const h = /^(#{1,3})\s+(.*)$/.exec(line);
    if (h) {
      const Tag = (['h1', 'h2', 'h3'] as const)[h[1]!.length - 1]!;
      blocks.push(<Tag key={key++}>{inline(h[2]!)}</Tag>);
      i++;
      continue;
    }
    if (/^\s*-\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*-\s+/.test(lines[i]!)) {
        let item = lines[i]!.replace(/^\s*-\s+/, '');
        i++;
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]!) && !/^\s*-\s+/.test(lines[i]!)) item += ` ${lines[i++]!.trim()}`;
        items.push(item);
      }
      blocks.push(<ul key={key++}>{items.map((t, j) => <li key={j}>{inline(t)}</li>)}</ul>);
      continue;
    }
    if (line.trim().startsWith('|')) {
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim().startsWith('|')) {
        const cells = lines[i]!.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
        if (!cells.every((c) => /^:?-{3,}:?$/.test(c))) rows.push(cells);
        i++;
      }
      const [head, ...body] = rows;
      blocks.push(
        <div className="legal-table" key={key++}>
          <table>
            <thead><tr>{head!.map((c, j) => <th key={j}>{inline(c)}</th>)}</tr></thead>
            <tbody>{body.map((r, j) => <tr key={j}>{r.map((c, k) => <td key={k}>{inline(c)}</td>)}</tr>)}</tbody>
          </table>
        </div>,
      );
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !/^(#{1,3}\s|\s*-\s|\s*\|)/.test(lines[i]!)) para.push(lines[i++]!.trim());
    blocks.push(<p key={key++}>{inline(para.join(' '))}</p>);
  }
  return { draft, blocks };
}

/** Só links relativos, https ou mailto. */
const safeHref = (href: string) => (/^(\/|https:\/\/|mailto:)/.test(href) ? href : undefined);

export function inline(text: string): ReactNode {
  const out: ReactNode[] = [];
  const re = /\*\*(.+?)\*\*|`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)/g;
  let last = 0;
  let k = 0;
  for (const m of text.matchAll(re)) {
    if (m.index! > last) out.push(text.slice(last, m.index));
    if (m[1] !== undefined) out.push(<strong key={k++}>{inline(m[1])}</strong>);
    else if (m[2] !== undefined) out.push(<code key={k++}>{m[2]}</code>);
    else {
      const href = safeHref(m[4]!);
      out.push(href ? <a key={k++} href={href}>{m[3]}</a> : <Fragment key={k++}>{m[3]}</Fragment>);
    }
    last = m.index! + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out.length === 1 ? out[0] : <>{out}</>;
}
