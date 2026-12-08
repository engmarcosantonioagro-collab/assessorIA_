import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseLegal } from '../../lib/markdown';

/** Lê docs/legal/<nome>.md no build (páginas estáticas, públicas, sem login). */
export function LegalPage({ name }: { name: 'termos' | 'privacidade' }) {
  const md = readFileSync(join(process.cwd(), '..', '..', 'docs', 'legal', `${name}.md`), 'utf8');
  const { draft, blocks } = parseLegal(md);
  return (
    <main className="legal">
      {draft && (
        <p className="legal-draft" role="note">
          Rascunho em revisão — este texto ainda não é a versão final.
        </p>
      )}
      {blocks}
      <nav className="legal-nav">
        <a href="/termos">Termos de Uso</a> · <a href="/privacidade">Política de Privacidade</a>
      </nav>
    </main>
  );
}
