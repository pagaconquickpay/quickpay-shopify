// Verificación de firmas: QuickPay (webhook v2), Shopify (webhooks) y Shopify (session token de la extensión).
import { createHmac, timingSafeEqual } from 'node:crypto';

const igual = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * Webhook de QuickPay: x-quicklink-signature-v2 = "v2=" + hex(HMAC-SHA256(secreto, ts + "." + cuerpo)).
 * Misma lógica que verificarWebhook() del SDK oficial. Rechaza avisos con más de 300 s.
 */
export function verificarQuickPay(o: { cuerpo: string; firma?: string; timestamp?: string; secreto: string; ahoraSeg?: number; toleranciaSeg?: number }): boolean {
  if (!o.firma || !o.timestamp || !o.secreto) return false;
  if (!/^\d+$/.test(o.timestamp)) return false;
  const ahora = o.ahoraSeg ?? Date.now() / 1000;
  if (Math.abs(ahora - Number(o.timestamp)) > (o.toleranciaSeg ?? 300)) return false;
  const esperado = 'v2=' + createHmac('sha256', o.secreto).update(`${o.timestamp}.${o.cuerpo}`).digest('hex');
  return igual(esperado, String(o.firma).trim());
}

export const firmarQuickPay = (cuerpo: string, timestamp: string, secreto: string): string =>
  'v2=' + createHmac('sha256', secreto).update(`${timestamp}.${cuerpo}`).digest('hex');

/** Webhook de Shopify: X-Shopify-Hmac-Sha256 = base64(HMAC-SHA256(client secret, cuerpo crudo)). */
export function verificarShopifyWebhook(cuerpo: Buffer | string, hmac: string | undefined, secreto: string): boolean {
  if (!hmac || !secreto) return false;
  const esperado = createHmac('sha256', secreto).update(cuerpo).digest('base64');
  return igual(esperado, hmac.trim());
}

export interface ClaimsSesion {
  iss?: string;
  dest?: string;
  aud?: string;
  sub?: string;
  exp?: number;
  nbf?: number;
  iat?: number;
  jti?: string;
}

/**
 * Session token de una extensión (JWT HS256 firmado con el client secret de la app).
 * Comprueba firma, algoritmo, audiencia (client id), vigencia y que `dest` sea la tienda configurada.
 */
export function verificarSessionToken(token: string, o: { secreto: string; clientId: string; shop: string; ahoraSeg?: number }): ClaimsSesion | null {
  const partes = token.split('.');
  if (partes.length !== 3) return null;
  const [h, p, s] = partes as [string, string, string];
  let cab: { alg?: string; typ?: string };
  let claims: ClaimsSesion;
  try {
    cab = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
    claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (cab.alg !== 'HS256') return null; // nunca "none" ni otro algoritmo
  const esperado = createHmac('sha256', o.secreto).update(`${h}.${p}`).digest('base64url');
  if (!igual(esperado, s)) return null;
  const ahora = o.ahoraSeg ?? Math.floor(Date.now() / 1000);
  const margen = 10; // segundos de holgura por relojes
  if (typeof claims.exp !== 'number' || claims.exp + margen < ahora) return null;
  if (typeof claims.nbf === 'number' && claims.nbf - margen > ahora) return null;
  if (claims.aud !== o.clientId) return null;
  const dest = String(claims.dest ?? '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (dest !== o.shop) return null;
  return claims;
}
