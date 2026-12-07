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
  /** Sólo en enlaces creados en USD/EUR: el precio en divisa y la tasa BCV con que QuickPay convirtió. */
  precio?: { moneda: string; monto: number; tasa_bcv: number } | null;
  metadata?: Record<string, unknown> | null;
}

export class QuickPayError extends Error {
  constructor(message: string, readonly status: number, readonly detalle?: unknown, readonly codigo?: string) {
    super(message);
    this.name = 'QuickPayError';
  }
}

export class QuickPayApi {
  constructor(private readonly base: string, private readonly key: string, private readonly timeoutMs = 15000) {}

  crearEnlace(b: { monto: number; moneda?: 'VES' | 'USD' | 'EUR'; concepto: string; expira_horas: number; success_url?: string; failure_url?: string; metadata?: Record<string, string>; idempotency_key: string }): Promise<Enlace> {
    return this.pedir<Enlace>('POST', '/links', { ...b, moneda: b.moneda ?? 'VES' });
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
      throw new QuickPayError(`QuickPay HTTP ${r.status} (${d.error ?? 'sin detalle'})`, r.status, d.detail, d.error);
    }
    if (!datos || typeof datos !== 'object') throw new QuickPayError('QuickPay respondió algo que no es JSON', r.status);
    return datos as T;
  }
}

/**
 * Qué se le pide a QuickPay para un saldo pendiente. Nunca se inventa una tasa:
 *  - tienda en VES → enlace en VES por el saldo;
 *  - modo bcv y tienda en USD/EUR → enlace en esa divisa: QuickPay lo convierte con la tasa oficial del BCV del momento
 *    (y responde 503 tasa_no_disponible si no tiene una confiable: no se cobra con una tasa vieja);
 *  - modo tasa_fija → enlace en VES con la tasa que fijó el comercio.
 * `montoVes` es null cuando lo decide QuickPay (modo bcv): se conoce al crear el enlace.
 */
export type Precio =
  | { ok: true; envio: { monto: number; moneda: 'VES' | 'USD' | 'EUR' }; montoVes: number | null; tasa: number | null }
  | { ok: false; error: string };

export function precioPedido(total: number, monedaTienda: string, modo: 'ves' | 'bcv' | 'tasa_fija', tasa: number): Precio {
  const moneda = monedaTienda.toUpperCase();
  if (!(total > 0)) return { ok: false, error: 'total_no_positivo' };
  if (modo === 'bcv' && moneda !== 'VES') {
    if (moneda !== 'USD' && moneda !== 'EUR') return { ok: false, error: 'moneda_no_soportada_bcv' };
    const monto = Math.round(total * 100) / 100;
    if (!(monto > 0)) return { ok: false, error: 'total_no_positivo' };
    return { ok: true, envio: { monto, moneda }, montoVes: null, tasa: null };
  }
  const c = aBolivares(total, moneda, modo === 'bcv' ? 'ves' : modo, tasa);
  return c.ok ? { ok: true, envio: { monto: c.monto, moneda: 'VES' }, montoVes: c.monto, tasa: c.tasa } : c;
}

/** El enlace devuelto corresponde al precio pedido (descarta una repetición idempotente de un enlace con otro precio). */
export function enlaceCoincide(e: Enlace, p: Extract<Precio, { ok: true }>): boolean {
  if (p.envio.moneda === 'VES') return mismosCentimos(e.monto, p.envio.monto);
  const ref = e.precio ?? null;
  return !!ref && ref.moneda === p.envio.moneda && mismosCentimos(ref.monto, p.envio.monto) && Number(ref.tasa_bcv) > 0 && Number(e.monto) > 0;
}

/** Tasa con que quedó el enlace: la de QuickPay en divisa, 1 en VES con tienda en VES, la fija en tasa_fija. */
export function tasaDelEnlace(e: Enlace, p: Extract<Precio, { ok: true }>): number {
  return p.envio.moneda === 'VES' ? (p.tasa ?? 1) : Number(e.precio?.tasa_bcv ?? 0);
}

/** Monto en VES. Nunca se inventa una tasa: o la tienda vende en VES o el comercio fijó una. */
export function aBolivares(total: number, monedaTienda: string, modo: 'ves' | 'bcv' | 'tasa_fija', tasa: number): { ok: true; monto: number; tasa: number } | { ok: false; error: string } {
  const moneda = monedaTienda.toUpperCase();
  if (!(total > 0)) return { ok: false, error: 'total_no_positivo' };
  if (moneda === 'VES') return { ok: true, monto: Math.round(total * 100) / 100, tasa: 1 };
  if (modo === 'ves') return { ok: false, error: 'moneda_no_ves' };
  // bcv aquí sólo se usa para revalidar un enlace ya creado con SU tasa (la que fijó QuickPay): igual que una tasa fija.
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
