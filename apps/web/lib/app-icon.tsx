import { ImageResponse } from 'next/og';
import { BRAND_BLUE, BUBBLE_PATH, GROWTH_ARROW, GROWTH_LINE, GROWTH_STROKE, SYMBOL_VIEWBOX } from './brand';

/**
 * Ícone do app: fundo azul inteiro e o símbolo (balão branco, linha azul) no centro. O balão ocupa 56% da
 * largura, dentro da zona segura dos ícones adaptáveis (o Android corta até 20% de cada borda).
 */
export function appIcon(size: number): ImageResponse {
  const w = Math.round(size * 0.56);
  const h = Math.round((w * 106) / 120);
  return new ImageResponse(
    (
      <div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', background: BRAND_BLUE }}>
        <svg width={w} height={h} viewBox={SYMBOL_VIEWBOX}>
          <path d={BUBBLE_PATH} fill="#ffffff" />
          <polyline points={GROWTH_LINE} fill="none" stroke={BRAND_BLUE} strokeWidth={GROWTH_STROKE} strokeLinecap="round" strokeLinejoin="round" />
          <polyline points={GROWTH_ARROW} fill="none" stroke={BRAND_BLUE} strokeWidth={GROWTH_STROKE} strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </div>
    ),
    { width: size, height: size },
  );
}
