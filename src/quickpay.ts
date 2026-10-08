// Cliente mínimo de la API de QuickPay (enlaces de pago). Contrato: docs/developers/enlaces-de-pago.md
export type EstadoEnlace = 'pendiente' | 'cobrando' | 'procesando' | 'revision' | 'pagado' | 'expirado' | 'cancelado';

export interface Enlace {
  id: string;
  url: string;
  monto: number;
  moneda: string;
  concepto: string | null;
  estado: EstadoEnlace;
  expires_at: string;
  txn_id?: string | null;
  paid_at?: string | null;
  mode?: 'test' | 'live';
  idempotent_replay?: boolean;
}

export class QuickPayError extends Error {
  constructor(message: string, readonly status: number, readonly detalle?: unknown) {
    super(message);
    this.name = 'QuickPayError';
  }
}

export class QuickPayApi {
  constructor(private readonly base: string, private readonly key: string, private readonly timeoutMs = 15000) {}

  crearEnlace(b: { monto: number; concepto: string; expira_horas: number; success_url?: string; metadata?: Record<string, string>; idempotency_key: string }): Promise<Enlace> {
    return this.pedir<Enlace>('POST', '/links', { moneda: 'VES', ...b });
  }

  obtenerEnlace(id: string): Promise<Enlace> {
    return this.pedir<Enlace>('GET', `/links/${encodeURIComponent(id)}`);
  }

  private async pedir<T>(metodo: 'GET' | 'POST', ruta: string, cuerpo?: unknown): Promise<T> {
    let r: Response;
    try {
      r = await fetch(this.base + ruta, {
        method: metodo,
        headers: { 'x-switch-key': this.key, accept: 'application/json', ...(cuerpo ? { 'content-type': 'application/json' } : {}) },
        body: cuerpo ? JSON.stringify(cuerpo) : undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new QuickPayError(`Red: ${(e as Error).message}`, 0);
    }
    const texto = await r.text();
    let datos: unknown = null;
    try { datos = texto ? JSON.parse(texto) : null; } catch { /* no JSON */ }
    if (!r.ok) {
      const d = (datos ?? {}) as { error?: string; detail?: unknown };
      throw new QuickPayError(`QuickPay HTTP ${r.status} (${d.error ?? 'sin detalle'})`, r.status, d.detail);
    }
    if (!datos || typeof datos !== 'object') throw new QuickPayError('QuickPay respondió algo que no es JSON', r.status);
    return datos as T;
  }
}

/** Monto en VES. Nunca se inventa una tasa: o la tienda vende en VES o el comercio fijó una. */
export function aBolivares(total: number, monedaTienda: string, modo: 'ves' | 'tasa_fija', tasa: number): { ok: true; monto: number; tasa: number } | { ok: false; error: string } {
  const moneda = monedaTienda.toUpperCase();
  if (!(total > 0)) return { ok: false, error: 'total_no_positivo' };
  if (moneda === 'VES') return { ok: true, monto: Math.round(total * 100) / 100, tasa: 1 };
  if (modo === 'ves') return { ok: false, error: 'moneda_no_ves' };
  if (!(tasa > 0)) return { ok: false, error: 'tasa_invalida' };
  const monto = Math.round(total * tasa * 100) / 100;
  if (!(monto > 0)) return { ok: false, error: 'total_no_positivo' };
  return { ok: true, monto, tasa };
}

export const mismosCentimos = (a: number | string, b: number | string): boolean => Math.round(Number(a) * 100) === Math.round(Number(b) * 100);

export const conceptoCorto = (s: string): string => Array.from(s.replace(/\s+/g, ' ').trim()).slice(0, 140).join('');

export const idempotencyKey = (orderId: string, intento: number): string => {
  const base = `shopify-${orderId}`.slice(0, 56);
  return intento <= 1 ? base : `${base}-${intento}`;
};
