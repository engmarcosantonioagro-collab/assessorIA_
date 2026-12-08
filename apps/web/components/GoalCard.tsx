import type { Goal } from '../lib/api';
import { brl, categoryLabel } from '../lib/format';

/** Estado da meta: cor de status sempre com ícone + texto (nunca só a cor). */
export function goalStatus(g: Goal): { cls: string; icon: string; text: string } {
  if (g.exceeded) return { cls: 'critical', icon: '⛔', text: 'Estourou' };
  if (g.atRisk) return { cls: 'warning', icon: '⚠️', text: 'Em risco' };
  return { cls: 'good', icon: '✅', text: 'No ritmo' };
}

export function GoalProgress({ g }: { g: Goal }) {
  const s = goalStatus(g);
  return (
    <div className="goal">
      <div className="bar-head">
        <span>{categoryLabel('expense', g.category)}</span>
        <span className={`status ${s.cls}`}>
          <span aria-hidden>{s.icon}</span> {s.text}
        </span>
      </div>
      <div
        className="bar-track"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.min(100, g.pct)}
        aria-label={`${categoryLabel('expense', g.category)}: ${g.pct}% da meta`}
      >
        <div className={`bar ${s.cls}`} style={{ width: `${Math.min(100, g.pct)}%` }} />
      </div>
      <p className="muted small">
        {brl(g.spentCents)} de {brl(g.limitCents)} · {g.pct}%
      </p>
    </div>
  );
}
