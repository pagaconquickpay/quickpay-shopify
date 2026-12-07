// Configuración por variables de entorno. Una instancia de esta app atiende UNA tienda.
// Ver .env.example y README.md.

// ves       = la tienda vende en bolívares.
// bcv       = la tienda vende en USD o EUR y QuickPay convierte con la tasa oficial del BCV al crear el enlace
//             (moneda USD/EUR en POST /links; sin tasa confiable QuickPay responde 503 y no se crea el enlace).
// tasa_fija = la tienda vende en otra moneda y el comercio fija la tasa (QUICKPAY_TASA).
export type MonedaModo = 'ves' | 'bcv' | 'tasa_fija';

export interface Config {
  puerto: number;
  /** URL pública https de esta app (sin barra final), p. ej. https://quickpay-app.mitienda.com */
  appUrl: string;
  /** Dominio myshopify de la tienda: "mitienda.myshopify.com". */
  shop: string;
  shopifyClientId: string;
  shopifyClientSecret: string;
  /** Token fijo de Admin API (apps heredadas creadas en el admin antes del 1-ene-2026). Si no, se usa client credentials. */
  shopifyAdminToken: string;
  shopifyApiVersion: string;
  shopifyAdminBase: string;
  /** Nombre EXACTO del método de pago manual creado en Ajustes › Pagos. */
  metodoManual: string;
  quickpayKey: string;
  quickpayWebhookSecret: string;
  quickpayBase: string;
  monedaModo: MonedaModo;
  /** Bolívares por 1 unidad de la moneda de la tienda (sólo tasa_fija). */
  tasa: number;
  expiraHoras: number;
  dbPath: string;
  revisarCadaSeg: number;
}

function req(env: NodeJS.ProcessEnv, k: string): string {
  const v = (env[k] ?? '').trim();
  if (!v) throw new Error(`Falta la variable de entorno ${k}`);
  return v;
}

export function parseTasa(v: string | undefined): number {
  const s = String(v ?? '').trim().replace(',', '.');
  if (!/^\d+(\.\d+)?$/.test(s)) return 0;
  const n = Number(s);
  return n > 0 ? n : 0;
}

export function cargarConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const shop = req(env, 'SHOPIFY_SHOP').replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const apiVersion = (env.SHOPIFY_API_VERSION || '2026-10').trim();
  const monedaModo = (env.QUICKPAY_MONEDA_MODO || 'ves').trim() as MonedaModo;
  if (monedaModo !== 'ves' && monedaModo !== 'bcv' && monedaModo !== 'tasa_fija') throw new Error('QUICKPAY_MONEDA_MODO debe ser "ves", "bcv" o "tasa_fija"');
  const tasa = parseTasa(env.QUICKPAY_TASA);
  if (monedaModo === 'tasa_fija' && tasa <= 0) throw new Error('QUICKPAY_TASA debe ser un número mayor que cero cuando QUICKPAY_MONEDA_MODO=tasa_fija');
  const key = req(env, 'QUICKPAY_API_KEY');
  if (!/^[^:]+:sk_(test|live)_\S+$/.test(key)) throw new Error('QUICKPAY_API_KEY debe tener el formato comercio:sk_test_… o comercio:sk_live_…');
  const appUrl = req(env, 'APP_URL').replace(/\/+$/, '');
  if (!appUrl.startsWith('https://') && env.PERMITIR_HTTP !== '1') throw new Error('APP_URL debe empezar con https://');
  const horas = Math.trunc(Number(env.QUICKPAY_EXPIRA_HORAS || 24));
  return {
    puerto: Number(env.PORT || 3000),
    appUrl,
    shop,
    shopifyClientId: req(env, 'SHOPIFY_CLIENT_ID'),
    shopifyClientSecret: req(env, 'SHOPIFY_CLIENT_SECRET'),
    shopifyAdminToken: (env.SHOPIFY_ADMIN_TOKEN || '').trim(),
    shopifyApiVersion: apiVersion,
    // Sólo para pruebas locales contra un Shopify simulado.
    shopifyAdminBase: (env.SHOPIFY_ADMIN_BASE || `https://${shop}`).replace(/\/+$/, ''),
    metodoManual: (env.SHOPIFY_METODO_MANUAL || 'Paga con QuickPay').trim(),
    quickpayKey: key,
    quickpayWebhookSecret: req(env, 'QUICKPAY_WEBHOOK_SECRET'),
    // Sólo para pruebas locales contra la API simulada (tools/mock-quickpay.mjs).
    quickpayBase: (env.QUICKPAY_API_BASE || 'https://pay.pagaconquickpay.com/switch/v1').replace(/\/+$/, ''),
    monedaModo,
    tasa,
    expiraHoras: Math.min(720, Math.max(1, Number.isFinite(horas) && horas > 0 ? horas : 24)),
    dbPath: env.DB_PATH || './quickpay-shopify.sqlite',
    revisarCadaSeg: Math.max(60, Number(env.REVISAR_CADA_SEG || 600)),
  };
}

export const modoDeLlave = (key: string): 'test' | 'live' => (/:sk_test_/.test(key) ? 'test' : 'live');
