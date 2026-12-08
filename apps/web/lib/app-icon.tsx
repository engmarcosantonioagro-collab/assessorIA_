import { ImageResponse } from 'next/og';

/** Cor de destaque do painel (--accent no tema claro). */
const ACCENT = '#257de0';

/**
 * Ícone do app: fundo azul inteiro e "R$" branco no centro. O texto ocupa menos de 60% do lado, então
 * cabe na zona segura dos ícones adaptáveis (Android corta até 20% de cada borda).
 */
export function appIcon(size: number): ImageResponse {
  return new ImageResponse(
    (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: ACCENT,
          color: '#ffffff',
          fontSize: Math.round(size * 0.36),
          fontWeight: 700,
          letterSpacing: -Math.round(size * 0.01),
        }}
      >
        R$
      </div>
    ),
    { width: size, height: size },
  );
}
