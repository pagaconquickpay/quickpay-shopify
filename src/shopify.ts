// Cliente mínimo del GraphQL Admin API de Shopify para UNA tienda.
//
// Token: si hay SHOPIFY_ADMIN_TOKEN (app heredada creada en el admin antes del 1-ene-2026) se usa ése;
// si no, se pide con el "client credentials grant" (apps del Dev Dashboard instaladas en una tienda
// de la MISMA organización). Los tokens vencen a las 24 h y se renuevan solos.
import type { Config } from './config.js';

export interface PedidoShopify {
  id: string; // gid://shopify/Order/123
  name: string;
  displayFinancialStatus: string | null;
  cancelledAt: string | null;
  paymentGatewayNames: string[];
  currencyCode: string;
  totalOutstanding: number;
  customerId: string | null;
  statusPageUrl: string | null;
}

export class ShopifyError extends Error {
  constructor(message: string, readonly reintentable: boolean) {
    super(message);
    this.name = 'ShopifyError';
  }
}

export class ShopifyAdmin {
  private token = '';
  private vence = 0;

  constructor(private readonly cfg: Config) {}

  private async obtenerToken(): Promise<string> {
    if (this.cfg.shopifyAdminToken) return this.cfg.shopifyAdminToken;
    if (this.token && Date.now() < this.vence - 60_000) return this.token;
    const r = await fetch(`${this.cfg.shopifyAdminBase}/admin/oauth/access_token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: this.cfg.shopifyClientId, client_secret: this.cfg.shopifyClientSecret }),
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) throw new ShopifyError(`No se obtuvo token de Shopify (HTTP ${r.status})`, r.status >= 500);
    const d = (await r.json()) as { access_token: string; expires_in?: number };
    this.token = d.access_token;
    this.vence = Date.now() + (d.expires_in ?? 86399) * 1000;
    return this.token;
  }

  async graphql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const r = await fetch(`${this.cfg.shopifyAdminBase}/admin/api/${this.cfg.shopifyApiVersion}/graphql.json`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Shopify-Access-Token': await this.obtenerToken() },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(10000),
    });
    if (r.status === 401) this.token = '';
    if (!r.ok) throw new ShopifyError(`Shopify GraphQL HTTP ${r.status}`, r.status === 429 || r.status >= 500 || r.status === 401);
    const d = (await r.json()) as { data?: T; errors?: unknown };
    if (d.errors) throw new ShopifyError(`Shopify GraphQL: ${JSON.stringify(d.errors).slice(0, 500)}`, true);
    return d.data as T;
  }

  // statusPageUrl es un campo de «datos protegidos de clientes»: una app sin esa aprobación recibe ACCESS_DENIED
  // y el pedido entero falla (demo KAN-247, 7-dic). Se pide; si Shopify lo niega, se repite sin él: sólo se usa
  // como success_url opcional del enlace, y el cobro no puede depender de eso.
  private conStatusPage = true;

  async pedido(gid: string): Promise<PedidoShopify | null> {
    type Resp = { shop?: { id: string }; order: null | {
      id: string; name: string; displayFinancialStatus: string | null; cancelledAt: string | null;
      paymentGatewayNames: string[]; statusPageUrl?: string | null;
      customer: { id: string } | null;
      totalOutstandingSet: { shopMoney: { amount: string; currencyCode: string } };
    } };
    const consulta = (conUrl: boolean) => `query($id: ID!) {${conUrl ? '' : ' shop { id }'} order(id: $id) {
        id name displayFinancialStatus cancelledAt paymentGatewayNames${conUrl ? ' statusPageUrl' : ''}
        customer { id }
        totalOutstandingSet { shopMoney { amount currencyCode } }
      } }`;
    let d: Resp;
    try {
      d = await this.graphql<Resp>(consulta(this.conStatusPage), { id: gid });
    } catch (e) {
      if (!this.conStatusPage || !String(e).includes('statusPageUrl')) throw e;
      this.conStatusPage = false;
      d = await this.graphql<Resp>(consulta(false), { id: gid });
    }
    const o = d.order;
    if (!o) return null;
    return {
      id: o.id,
      name: o.name,
      displayFinancialStatus: o.displayFinancialStatus,
      cancelledAt: o.cancelledAt,
      paymentGatewayNames: o.paymentGatewayNames ?? [],
      currencyCode: o.totalOutstandingSet.shopMoney.currencyCode,
      totalOutstanding: Number(o.totalOutstandingSet.shopMoney.amount),
      customerId: o.customer?.id ?? null,
      // Sin statusPageUrl, la vuelta va al pedido en la cuenta del cliente (shopify.com/<tienda>/account/orders/<id>):
      // en la demo del 7-dic el comprador pagó y se quedó en la página de QuickPay sin camino de regreso.
      statusPageUrl: o.statusPageUrl ?? (d.shop?.id
        ? `https://shopify.com/${d.shop.id.replace(/^.*\//, '')}/account/orders/${o.id.replace(/^.*\//, '')}`
        : null),
    };
  }

  /** orderMarkAsPaid. Devuelve los userErrors (vacío = éxito) y el estado financiero resultante. */
  async marcarPagado(gid: string): Promise<{ errores: string[]; estado: string | null }> {
    const d = await this.graphql<{ orderMarkAsPaid: { userErrors: { message: string }[]; order: { displayFinancialStatus: string | null } | null } }>(
      `mutation($input: OrderMarkAsPaidInput!) { orderMarkAsPaid(input: $input) {
        userErrors { field message }
        order { id displayFinancialStatus }
      } }`,
      { input: { id: gid } },
    );
    return { errores: d.orderMarkAsPaid.userErrors.map((e) => e.message), estado: d.orderMarkAsPaid.order?.displayFinancialStatus ?? null };
  }

  /** Deja constancia en el pedido: metacampos quickpay.* y etiqueta. No toca la nota del comercio. */
  async anotar(gid: string, campos: Record<string, string>, etiqueta: string): Promise<void> {
    const metafields = Object.entries(campos)
      .filter(([, v]) => v !== '')
      .map(([key, value]) => ({ ownerId: gid, namespace: 'quickpay', key, type: 'single_line_text_field', value }));
    const d = await this.graphql<{ metafieldsSet: { userErrors: { message: string }[] }; tagsAdd: { userErrors: { message: string }[] } }>(
      `mutation($m: [MetafieldsSetInput!]!, $id: ID!, $tags: [String!]!) {
        metafieldsSet(metafields: $m) { userErrors { field message } }
        tagsAdd(id: $id, tags: $tags) { userErrors { field message } }
      }`,
      { m: metafields, id: gid, tags: [etiqueta] },
    );
    const errs = [...d.metafieldsSet.userErrors, ...d.tagsAdd.userErrors].map((e) => e.message);
    if (errs.length) throw new ShopifyError(`No se pudo anotar el pedido: ${errs.join('; ')}`, false);
  }
}

/**
 * Página de gracias de la compra, armada con el cart_token del pedido (el de /checkouts/cn/<token>; el checkout_token
 * de 32 caracteres NO sirve: Shopify manda al inicio de la tienda). Si el cliente la vuelve a abrir desde el mismo
 * navegador, Shopify lo lleva a su pedido con el estado del pago y sin pedirle que inicie sesión (probado el 7-dic-2026).
 * La página del pedido en la cuenta del cliente (shopify.com/<tienda>/account/orders/<id>) sí pide sesión, y
 * statusPageUrl sólo se lo da Shopify a las apps que revisa. Sólo se arma con el dominio de la propia tienda.
 */
export function urlGracias(shop: string, cartToken: unknown): string | null {
  if (typeof cartToken !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(cartToken)) return null;
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop)) return null;
  return `https://${shop}/checkouts/cn/${cartToken}/thank-you`;
}

export const gidPedido = (id: string | number): string => {
  const s = String(id);
  const m = /(\d+)$/.exec(s);
  if (!m) throw new Error(`Id de pedido inválido: ${s}`);
  return `gid://shopify/Order/${m[1]}`;
};
