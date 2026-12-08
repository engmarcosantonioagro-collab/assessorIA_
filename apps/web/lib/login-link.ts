/**
 * Extrai o token de um link mágico colado pelo usuário ("…/entrar#t=TOKEN", às vezes com texto em volta).
 * Usado no app instalado do iPhone: ele não compartilha cookies com o Safari, então o link do WhatsApp
 * abre no navegador e o usuário cola o link aqui para entrar no app.
 */
export function tokenFromLink(text: string): string | null {
  const m = /\/entrar#(?:[^\s#]*&)?t=([A-Za-z0-9_-]+)/.exec(text);
  return m?.[1] ?? null;
}

/** Aberto pela tela inicial (app instalado), e não numa aba do navegador. */
export function isInstalledApp(): boolean {
  if (typeof window === 'undefined') return false;
  const iosStandalone = (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return iosStandalone || window.matchMedia('(display-mode: standalone)').matches;
}
