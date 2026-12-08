import type { Metadata } from 'next';
import { LegalPage } from '../legal-page';

export const dynamic = 'force-static';
export const metadata: Metadata = { title: 'Política de Privacidade — Assessoria Financeira', robots: { index: true, follow: true } };

export default function Privacidade() {
  return <LegalPage name="privacidade" />;
}
