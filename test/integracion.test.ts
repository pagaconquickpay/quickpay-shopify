// Integración: la app real (Express + SQLite) contra un Shopify Admin SIMULADO y la API de QuickPay
// SIMULADA (tools/mock-quickpay.mjs). No toca ningún servidor real.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { cargarConfig } from '../src/config.js';
import { arrancar } from '../src/server.js';

const RAIZ = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SECRETO_QP = 'whsec_shopify_e2e';
const CLIENT_SECRET = 'shpss_prueba';
const CLIENT_ID = 'cid_prueba';
const SHOP = 'demo.myshopify.com';
const PUERTO_MOCK = 8797;
const MOCK = `http://127.0.0.1:${PUERTO_MOCK}`;

// ── Shopify simulado ────────────────────────────────────────────────────
interface PedidoFalso { id: string; name: string; gateways: string[]; currency: string; outstanding: number; status: string; customer: string | null; cancelled: boolean; existe: boolean; protegido?: boolean; checkoutToken?: string }
const pedidos = new Map<string, PedidoFalso>();
let markCalls = 0;
let fallarMark = 0;
const anotaciones: { id: string; tags: string[]; campos: Record<string, string> }[] = [];
let tokensPedidos = 0;

function shopifyFalso(): Server {
  return createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', async () => {
      const send = (s: number, o: unknown) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (req.url === '/admin/oauth/access_token') { tokensPedidos++; return send(200, { access_token: 'tok', expires_in: 86399 }); }
      if (req.headers['x-shopify-access-token'] !== 'tok') return send(401, {});
      const { query, variables } = JSON.parse(b);
      if (query.includes('orderMarkAsPaid')) {
        markCalls++;
        await new Promise((r) => setTimeout(r, 150)); // ventana para que se crucen avisos simultáneos
        if (fallarMark > 0) { fallarMark--; return send(500, {}); }
        const p = pedidos.get(variables.input.id)!;
        if (p.status === 'PAID') return send(200, { data: { orderMarkAsPaid: { userErrors: [{ field: null, message: 'Order cannot be marked as paid' }], order: { id: p.id, displayFinancialStatus: 'PAID' } } } });
        p.status = 'PAID'; p.outstanding = 0;
        return send(200, { data: { orderMarkAsPaid: { userErrors: [], order: { id: p.id, displayFinancialStatus: 'PAID' } } } });
      }
      if (query.includes('metafieldsSet')) {
        anotaciones.push({ id: variables.id, tags: variables.tags, campos: Object.fromEntries(variables.m.map((m: { key: string; value: string }) => [m.key, m.value])) });
        return send(200, { data: { metafieldsSet: { userErrors: [] }, tagsAdd: { userErrors: [] } } });
      }
      if (query.includes('order(id')) {
        const p = pedidos.get(variables.id);
        if (!p || !p.existe) return send(200, { data: { order: null } });
        // Shopify real: sin «datos protegidos de clientes» aprobados, pedir statusPageUrl tumba la consulta entera.
        if (p.protegido && query.includes('statusPageUrl')) return send(200, { errors: [{ message: 'This app is not approved to use the statusPageUrl field.', extensions: { code: 'ACCESS_DENIED' } }] });
        return send(200, { data: { ...(query.includes('shop {') ? { shop: { id: 'gid://shopify/Shop/777' } } : {}), order: {
          id: p.id, name: p.name, displayFinancialStatus: p.status, cancelledAt: p.cancelled ? '2026-10-08T00:00:00Z' : null,
          paymentGatewayNames: p.gateways, ...(query.includes('statusPageUrl') ? { statusPageUrl: `https://${SHOP}/123/orders/abc/authenticate?key=k` } : {}),
          customer: p.customer ? { id: p.customer } : null,
          totalOutstandingSet: { shopMoney: { amount: String(p.outstanding), currencyCode: p.currency } },
        } } });
      }
      send(400, { errors: 'consulta desconocida' });
    });
  }).listen(0, '127.0.0.1');
}

// ── Utilidades ──────────────────────────────────────────────────────────
let mock: ChildProcess;
let shopify: Server;
let app: ReturnType<typeof arrancar>;
let APP = '';

const nuevoPedido = (n: number, extra: Partial<PedidoFalso> = {}): PedidoFalso => {
  const p: PedidoFalso = { id: `gid://shopify/Order/${n}`, name: `#${n}`, gateways: ['Paga con QuickPay'], currency: 'VES', outstanding: 1500.5, status: 'PENDING', customer: null, cancelled: false, existe: true, ...extra };
  pedidos.set(p.id, p);
  return p;
};
async function ordersCreate(p: PedidoFalso, { hmacMalo = false, eventId = `ev-${Math.random()}` } = {}) {
  const cuerpo = JSON.stringify({ id: Number(p.id.split('/').pop()), admin_graphql_api_id: p.id, payment_gateway_names: p.gateways, name: p.name, ...(p.checkoutToken ? { checkout_token: p.checkoutToken } : {}) });
  const hmac = createHmac('sha256', hmacMalo ? 'otro' : CLIENT_SECRET).update(cuerpo).digest('base64');
  const r = await fetch(`${APP}/webhooks/shopify/orders-create`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-shopify-hmac-sha256': hmac, 'x-shopify-shop-domain': SHOP, 'x-shopify-topic': 'orders/create', 'x-shopify-event-id': eventId }, body: cuerpo });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
}
const jwt = (claims: object) => {
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${h}.${p}.${createHmac('sha256', CLIENT_SECRET).update(`${h}.${p}`).digest('base64url')}`;
};
const tokenOk = (extra: object = {}) => jwt({ aud: CLIENT_ID, dest: `https://${SHOP}`, exp: Math.floor(Date.now() / 1000) + 60, nbf: Math.floor(Date.now() / 1000) - 5, ...extra });
async function apiPago(orderId: string, token = tokenOk(), checkoutToken?: string) {
  const ct = checkoutToken === undefined ? '' : `&checkout_token=${encodeURIComponent(checkoutToken)}`;
  const r = await fetch(`${APP}/api/pago?order_id=${encodeURIComponent(orderId)}${ct}`, { headers: { authorization: `Bearer ${token}` } });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
}
const mockApi = async (ruta: string, body?: unknown) => (await fetch(MOCK + ruta, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json() as Promise<Record<string, any>>;
const linkDe = (gid: string) => app.servicio.enlaceVigente(gid);

before(async () => {
  mock = spawn(process.execPath, [join(RAIZ, 'tools/mock-quickpay.mjs')], { env: { ...process.env, PORT: String(PUERTO_MOCK) }, stdio: 'ignore' });
  for (let i = 0; i < 50; i++) { try { await fetch(MOCK + '/_mock/links'); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  shopify = shopifyFalso();
  await new Promise((r) => shopify.once('listening', r));
  const cfg = cargarConfig({
    PORT: '0', APP_URL: 'http://127.0.0.1', PERMITIR_HTTP: '1', SHOPIFY_SHOP: SHOP, SHOPIFY_CLIENT_ID: CLIENT_ID, SHOPIFY_CLIENT_SECRET: CLIENT_SECRET,
    SHOPIFY_ADMIN_BASE: `http://127.0.0.1:${(shopify.address() as AddressInfo).port}`,
    QUICKPAY_API_KEY: 'tienda-demo:sk_test_abc', QUICKPAY_WEBHOOK_SECRET: SECRETO_QP, QUICKPAY_API_BASE: `${MOCK}/switch/v1`,
    DB_PATH: join(mkdtempSync(join(tmpdir(), 'qp-shopify-')), 'db.sqlite'), REVISAR_CADA_SEG: '3600',
  });
  app = arrancar(cfg);
  await new Promise((r) => app.srv.once('listening', r));
  APP = `http://127.0.0.1:${(app.srv.address() as AddressInfo).port}`;
});
after(() => { app?.detener(); shopify?.close(); mock?.kill(); });

test('orders/create: HMAC, método y creación del enlace', async () => {
  const p = nuevoPedido(1001);
  assert.equal((await ordersCreate(p, { hmacMalo: true })).status, 401);
  const otro = nuevoPedido(1002, { gateways: ['Cash on Delivery (COD)'] });
  assert.equal((await ordersCreate(otro)).body.ignorado, 'otro_metodo');
  assert.equal(linkDe(otro.id), undefined);
  const r = await ordersCreate(p, { eventId: 'ev-1001' });
  assert.equal(r.status, 200);
  assert.equal(r.body.estado, 'pendiente');
  const l = linkDe(p.id)!;
  assert.equal(l.monto, 1500.5);
  assert.equal(l.modo, 'test');
  const enMock = (await mockApi('/_mock/links')).links.find((x: { id: string }) => x.id === l.link_id);
  assert.equal(enMock.concepto, 'Pedido #1001');
  assert.equal(enMock.metadata.shopify_order, '1001');
  assert.ok(enMock.success_url.startsWith('https://'));
  assert.deepEqual((await ordersCreate(p, { eventId: 'ev-1001' })).body.duplicado, true, 'mismo X-Shopify-Event-Id');
});

test('extensión: session token, estado y enlace', async () => {
  const p = pedidos.get('gid://shopify/Order/1001')!;
  assert.equal((await apiPago('1001', 'x.y.z')).status, 401);
  assert.equal((await apiPago('1001', tokenOk({ aud: 'otra-app' }))).status, 401);
  const r = await apiPago('gid://shopify/OrderIdentity/1001');
  assert.equal(r.status, 200);
  assert.equal(r.body.estado, 'pendiente');
  assert.equal(r.body.url, linkDe(p.id)!.url);
  assert.equal(r.body.prueba, true);
  const conCliente = nuevoPedido(1003, { customer: 'gid://shopify/Customer/7' });
  assert.equal((await apiPago('1003', tokenOk({ sub: 'gid://shopify/Customer/8' }))).status, 403, 'cliente distinto');
  assert.equal((await apiPago('1003', tokenOk({ sub: 'gid://shopify/Customer/7' }))).body.estado, 'pendiente');
  assert.ok(linkDe(conCliente.id), 'la extensión crea el enlace si el webhook aún no llegó');
  nuevoPedido(1004, { existe: false });
  assert.equal((await apiPago('1004')).body.estado, 'preparando', 'gracias antes de que exista el pedido');
});

test('webhook de QuickPay: firma, y 3 avisos simultáneos + 2 repetidos → orderMarkAsPaid UNA vez', async () => {
  const p = pedidos.get('gid://shopify/Order/1001')!;
  const l = linkDe(p.id)!;
  const malo = await fetch(`${APP}/webhooks/quickpay`, { method: 'POST', headers: { 'x-quicklink-timestamp': String(Math.floor(Date.now() / 1000)), 'x-quicklink-signature-v2': 'v2=00' }, body: '{}' });
  assert.equal(malo.status, 401);
  const antes = markCalls;
  const r = await mockApi(`/_mock/pagar/${l.link_id}`, { webhook_url: `${APP}/webhooks/quickpay`, secreto: SECRETO_QP, veces: 3, simultaneos: true });
  const rep = await mockApi(`/_mock/pagar/${l.link_id}`, { webhook_url: `${APP}/webhooks/quickpay`, secreto: SECRETO_QP, veces: 2 });
  assert.deepEqual([...r.entregas, ...rep.entregas].every((e: { status: number }) => e.status === 200 || e.status === 503), true);
  assert.equal(markCalls - antes, 1, 'orderMarkAsPaid una sola vez');
  assert.equal(p.status, 'PAID');
  const a = anotaciones.filter((x) => x.id === p.id && x.tags.includes('quickpay-pagado-prueba'));
  assert.equal(a.length, 1);
  assert.equal(a[0]!.campos.referencia, r.referencia);
  assert.equal(a[0]!.campos.txn_id, r.link.txn_id);
  assert.equal((await apiPago('1001')).body.estado, 'pagado');
});

test('sin webhook: la revisión periódica marca pagado; error de Shopify se reintenta', async () => {
  const p = nuevoPedido(1005);
  await ordersCreate(p);
  const l = linkDe(p.id)!;
  await mockApi(`/_mock/estado/${l.link_id}`, { estado: 'procesando' });
  app.db.sql.prepare('UPDATE pedidos SET ultima_consulta = 0').run();
  await app.servicio.revisarPendientes();
  assert.equal(p.status, 'PENDING', '"procesando" no es pagado');
  assert.equal((await apiPago('1005')).body.estado, 'procesando');
  await mockApi(`/_mock/estado/${l.link_id}`, { estado: 'pagado' });
  fallarMark = 1;
  app.db.sql.prepare('UPDATE pedidos SET ultima_consulta = 0').run();
  await app.servicio.revisarPendientes();
  assert.equal(p.status, 'PENDING', 'Shopify falló: sigue pendiente');
  assert.equal(app.db.pedido(p.id)!.estado_local, 'pendiente', 'no quedó trabado en "marcando"');
  app.db.sql.prepare('UPDATE pedidos SET ultima_consulta = 0').run();
  const antes = markCalls;
  await app.servicio.revisarPendientes();
  assert.equal(p.status, 'PAID');
  assert.equal(markCalls - antes, 1);
});

test('pago de PRUEBA con la tienda en producción → no se marca pagado', async () => {
  const p = nuevoPedido(1006);
  await ordersCreate(p);
  const l = linkDe(p.id)!;
  const cfg = (app.servicio as unknown as { cfg: { quickpayKey: string } }).cfg;
  cfg.quickpayKey = 'tienda-demo:sk_live_xyz';
  try {
    const antes = markCalls;
    await mockApi(`/_mock/pagar/${l.link_id}`, { webhook_url: `${APP}/webhooks/quickpay`, secreto: SECRETO_QP });
    assert.equal(markCalls - antes, 0);
    assert.equal(p.status, 'PENDING');
    assert.ok(anotaciones.some((x) => x.id === p.id && x.tags.includes('quickpay-pago-prueba')));
  } finally {
    cfg.quickpayKey = 'tienda-demo:sk_test_abc';
  }
});

test('monto cambiado: enlace nuevo; pagar el viejo deja el pedido en revisión', async () => {
  const p = nuevoPedido(1007);
  await ordersCreate(p);
  const viejo = linkDe(p.id)!;
  p.outstanding = 2000;
  const r = await apiPago('1007');
  const nuevo = linkDe(p.id)!;
  assert.notEqual(nuevo.link_id, viejo.link_id);
  assert.equal(nuevo.monto, 2000);
  assert.equal(r.body.url, nuevo.url);
  const antes = markCalls;
  await mockApi(`/_mock/pagar/${viejo.link_id}`, { webhook_url: `${APP}/webhooks/quickpay`, secreto: SECRETO_QP });
  assert.equal(markCalls - antes, 0);
  assert.equal(app.db.pedido(p.id)!.estado_local, 'revision');
  assert.ok(anotaciones.some((x) => x.id === p.id && x.tags.includes('quickpay-revisar')));
});

test('tienda en USD sin tasa no cobra; error de QuickPay 502 reintenta con la misma llave', async () => {
  const p = nuevoPedido(1008, { currency: 'USD', outstanding: 10 });
  assert.equal((await ordersCreate(p)).body.estado, 'error');
  assert.equal(linkDe(p.id), undefined);
  const q = nuevoPedido(1009);
  const antes = (await mockApi('/_mock/links')).creaciones;
  await mockApi('/_mock/fallar-proximo', { status: 502 });
  assert.equal((await ordersCreate(q)).body.estado, 'pendiente');
  assert.equal((await mockApi('/_mock/links')).creaciones - antes, 1, 'un solo enlace');
});

test('modo bcv: tienda en USD cobra en Bs con la tasa de QuickPay; sin tasa no crea enlace', async () => {
  const cfg = (app.servicio as unknown as { cfg: { monedaModo: string } }).cfg;
  cfg.monedaModo = 'bcv';
  try {
    await mockApi('/_mock/tasa', { usd: null });
    const p = nuevoPedido(1010, { currency: 'USD', outstanding: 10 });
    assert.equal((await ordersCreate(p)).body.estado, 'error', 'sin tasa confiable no se cobra');
    assert.equal(linkDe(p.id), undefined);
    await mockApi('/_mock/tasa', { usd: 936.3518 });
    const r = await apiPago('1010');
    assert.equal(r.body.estado, 'pendiente');
    assert.equal(r.body.monto, 9363.52);
    const l = linkDe(p.id)!;
    assert.equal(l.monto, 9363.52);
    assert.equal(l.tasa, 936.3518);
    assert.equal((await apiPago('1010')).body.url, l.url, 'misma tasa y saldo: reutiliza el enlace');
    await mockApi('/_mock/tasa', { usd: 950 });
    assert.equal((await apiPago('1010')).body.url, l.url, 'la tasa nueva no cambia un enlace vigente');
    const antes = markCalls;
    await mockApi(`/_mock/pagar/${l.link_id}`, { webhook_url: `${APP}/webhooks/quickpay`, secreto: SECRETO_QP });
    assert.equal(markCalls - antes, 1);
    assert.equal(p.status, 'PAID');
  } finally {
    cfg.monedaModo = 'ves';
    await mockApi('/_mock/tasa', { usd: 936.3518 });
  }
});

test('página de inicio: la app instalada no responde «Cannot GET /»', async () => {
  const r = await fetch(`${APP}/`);
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /QuickPay para Shopify/);
  assert.doesNotMatch(html, /sk_(test|live)_|myshopify\.com/, 'sin datos de la tienda ni llaves');
});

test('sin acceso a statusPageUrl: igual crea el enlace y la vuelta va al pedido en la cuenta del cliente', async () => {
  const p = nuevoPedido(1011, { protegido: true });
  assert.equal((await ordersCreate(p)).body.estado, 'pendiente');
  const l = linkDe(p.id)!;
  const creado = (await mockApi('/_mock/links')).links.find((x: { id: string }) => x.id === l.link_id);
  assert.equal(creado.success_url, 'https://shopify.com/777/account/orders/1011');
  assert.equal(creado.failure_url, 'https://shopify.com/777/account/orders/1011', 'si vence o lo rechazan, también vuelve al pedido');
});

test('vuelta a la página de gracias: con el checkout_token del webhook o de la extensión, y nada fuera de la tienda', async () => {
  const enlaceDe = async (gid: string) => (await mockApi('/_mock/links')).links.find((x: { id: string }) => x.id === linkDe(gid)!.link_id);
  // 1) El webhook orders/create trae checkout_token: la vuelta es la página de gracias de la tienda, aunque statusPageUrl esté negado.
  const a = nuevoPedido(1021, { protegido: true, checkoutToken: 'hWNK1UWPnWscExkPS2jBG9mk' });
  assert.equal((await ordersCreate(a)).body.estado, 'pendiente');
  const ea = await enlaceDe(a.id);
  assert.equal(ea.success_url, `https://${SHOP}/checkouts/cn/hWNK1UWPnWscExkPS2jBG9mk/thank-you`);
  assert.equal(ea.failure_url, ea.success_url);

  // 2) Sin webhook, la extensión lo manda en /api/pago.
  const b = nuevoPedido(1022, { protegido: true });
  assert.equal((await apiPago('1022', tokenOk(), 'tokenDeLaExtension123')).body.estado, 'pendiente');
  assert.equal((await enlaceDe(b.id)).success_url, `https://${SHOP}/checkouts/cn/tokenDeLaExtension123/thank-you`);

  // 3) Un token con caracteres raros no arma ninguna URL: queda la página del pedido.
  const c = nuevoPedido(1023, { protegido: true });
  assert.equal((await apiPago('1023', tokenOk(), 'x/../../evil.com?a=b')).body.estado, 'pendiente');
  assert.equal((await enlaceDe(c.id)).success_url, 'https://shopify.com/777/account/orders/1023');

  // 4) La primera página conocida no se cambia después.
  const d = nuevoPedido(1024, { protegido: true, checkoutToken: 'primerToken00001' });
  await ordersCreate(d);
  await apiPago('1024', tokenOk(), 'otroToken0000002');
  assert.equal(app.servicio['db'].pedido(d.id)?.volver_url, `https://${SHOP}/checkouts/cn/primerToken00001/thank-you`);
});
