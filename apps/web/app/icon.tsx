import { appIcon } from '../lib/app-icon';

export const contentType = 'image/png';

/** /icon/192 e /icon/512 (gerados no build): favicon e ícones do manifesto. */
export function generateImageMetadata() {
  return [192, 512].map((s) => ({ id: String(s), size: { width: s, height: s }, contentType }));
}

export default async function Icon({ id }: { id: Promise<string> | string }) {
  return appIcon(Number(await id));
}
