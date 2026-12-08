/**
 * Símbolo da marca (conceito A, "conversa que rende"): balão de conversa com uma linha de crescimento.
 * Fonte única do desenho: ícones do app, componente <Logo> e os SVGs de docs/brand/ usam estes valores.
 */
export const BRAND_BLUE = '#257de0';

/** Área do desenho: 120 × 106 (o rabinho do balão ocupa os 20 de baixo). */
export const SYMBOL_VIEWBOX = '0 0 120 106';

/** Balão: retângulo de cantos arredondados com o rabinho embaixo, à esquerda. */
export const BUBBLE_PATH =
  'M16,0 H104 A16,16 0 0 1 120,16 V70 A16,16 0 0 1 104,86 H42 L22,106 V86 H16 A16,16 0 0 1 0,70 V16 A16,16 0 0 1 16,0 Z';

/** Linha de crescimento e ponta da seta (traço de 9, pontas arredondadas). */
export const GROWTH_LINE = '22,66 48,42 66,54 96,24';
export const GROWTH_ARROW = '80,24 96,24 96,40';
export const GROWTH_STROKE = 9;
