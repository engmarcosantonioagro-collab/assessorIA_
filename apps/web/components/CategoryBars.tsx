'use client';

import { brl } from '../lib/format';

/**
 * Barras horizontais (uma série, sem legenda: o título nomeia). Valor na ponta; o tooltip
 * (hover, foco ou toque) mostra a participação no total. A própria lista é a visão em tabela.
 */
export function CategoryBars({ title, items, label }: { title: string; items: { category: string; cents: number }[]; label: (c: string) => string }) {
  const total = items.reduce((n, i) => n + i.cents, 0);
  const max = items[0]?.cents ?? 0;
  if (!items.length) return null;
  return (
    <figure className="card bars">
      <figcaption className="card-title">{title}</figcaption>
      <ul>
        {items.map((i) => {
          const share = total ? Math.round((i.cents / total) * 100) : 0;
          return (
            <li key={i.category} tabIndex={0} className="bar-row" aria-label={`${label(i.category)}: ${brl(i.cents)}, ${share}% do total`}>
              <div className="bar-head">
                <span>{label(i.category)}</span>
                <span className="num">{brl(i.cents)}</span>
              </div>
              <div className="bar-track" aria-hidden>
                <div className="bar" style={{ width: `${max ? Math.max(1, (i.cents / max) * 100) : 0}%` }} />
              </div>
              <span className="tip" role="tooltip">
                {share}% do total
              </span>
            </li>
          );
        })}
      </ul>
    </figure>
  );
}
