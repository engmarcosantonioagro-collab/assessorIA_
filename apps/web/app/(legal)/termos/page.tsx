import type { Metadata } from 'next';
import { LegalPage } from '../legal-page';

export const dynamic = 'force-static';
export const metadata: Metadata = { title: 'Termos de Uso — Assessoria Financeira', robots: { index: true, follow: true } };

export default function Termos() {
  return <LegalPage name="termos" />;
}
