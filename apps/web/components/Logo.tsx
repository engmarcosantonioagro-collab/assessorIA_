import { BRAND_BLUE, BUBBLE_PATH, GROWTH_ARROW, GROWTH_LINE, GROWTH_STROKE, SYMBOL_VIEWBOX } from '../lib/brand';

/** Símbolo da marca em SVG (balão azul, linha branca). Decorativo: o texto ao lado dá o nome. */
export function Logo({ size = 40 }: { size?: number }) {
  return (
    <svg width={size} height={Math.round((size * 106) / 120)} viewBox={SYMBOL_VIEWBOX} aria-hidden="true" focusable="false">
      <path d={BUBBLE_PATH} fill={BRAND_BLUE} />
      <polyline points={GROWTH_LINE} fill="none" stroke="#ffffff" strokeWidth={GROWTH_STROKE} strokeLinecap="round" strokeLinejoin="round" />
      <polyline points={GROWTH_ARROW} fill="none" stroke="#ffffff" strokeWidth={GROWTH_STROKE} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
