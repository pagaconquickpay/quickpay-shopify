import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { firmarQuickPay, verificarQuickPay, verificarSessionToken, verificarShopifyWebhook } from '../src/firmas.js';
import { aBolivares, conceptoCorto, enlaceCoincide, idempotencyKey, mismosCentimos, precioPedido, tasaDelEnlace, type Enlace } from '../src/quickpay.js';
import { cargarConfig, parseTasa } from '../src/config.js';
import { gidPedido, urlGracias } from '../src/shopify.js';

const cuerpo = '{"type":"link.pagado","data":{"link_id":"a","monto":150,"concepto":"Pedido #1001 · Ñandú"}}';
const ahora = 1791468202;

test('firma v2 de QuickPay: acepta la correcta y rechaza alteraciones', () => {
  const ts = String(ahora);
  const firma = firmarQuickPay(cuerpo, ts, 's3cr3t');
  assert.equal(firma, 'v2=' + createHmac('sha256', 's3cr3t').update(`${ts}.${cuerpo}`).digest('hex'));
  assert.ok(verificarQuickPay({ cuerpo, firma, timestamp: ts, secreto: 's3cr3t', ahoraSeg: ahora }));
  assert.ok(!verificarQuickPay({ cuerpo: cuerpo + ' ', firma, timestamp: ts, secreto: 's3cr3t', ahoraSeg: ahora }));
  assert.ok(!verificarQuickPay({ cuerpo, firma, timestamp: ts, secreto: 'otro', ahoraSeg: ahora }));
  assert.ok(verificarQuickPay({ cuerpo, firma, timestamp: ts, secreto: 's3cr3t', ahoraSeg: ahora + 300 }));
  assert.ok(!verificarQuickPay({ cuerpo, firma, timestamp: ts, secreto: 's3cr3t', ahoraSeg: ahora + 301 }), 'más de 300 s');
  assert.ok(!verificarQuickPay({ cuerpo, firma, timestamp: ts + 'x', secreto: 's3cr3t', ahoraSeg: ahora }));
  assert.ok(!verificarQuickPay({ cuerpo, firma: undefined, timestamp: ts, secreto: 's3cr3t', ahoraSeg: ahora }));
  assert.ok(!verificarQuickPay({ cuerpo, firma, timestamp: ts, secreto: '', ahoraSeg: ahora }));
  const v1 = 'sha256=' + createHmac('sha256', 's3cr3t').update(cuerpo).digest('hex');
  assert.ok(!verificarQuickPay({ cuerpo, firma: v1, timestamp: ts, secreto: 's3cr3t', ahoraSeg: ahora }), 'v1 no vale como v2');
});

test('HMAC de webhooks de Shopify (base64)', () => {
  const b = Buffer.from('{"id":1}');
  const h = createHmac('sha256', 'cs').update(b).digest('base64');
  assert.ok(verificarShopifyWebhook(b, h, 'cs'));
  assert.ok(!verificarShopifyWebhook(Buffer.from('{"id":2}'), h, 'cs'));
  assert.ok(!verificarShopifyWebhook(b, h, 'otro'));
  assert.ok(!verificarShopifyWebhook(b, undefined, 'cs'));
});

const jwt = (cab: object, claims: object, secreto: string) => {
  const h = Buffer.from(JSON.stringify(cab)).toString('base64url');
  const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const s = createHmac('sha256', secreto).update(`${h}.${p}`).digest('base64url');
  return `${h}.${p}.${s}`;
};

test('session token de la extensión', () => {
  const o = { secreto: 'cs', clientId: 'cid', shop: 'demo.myshopify.com', ahoraSeg: ahora };
  const base = { aud: 'cid', dest: 'https://demo.myshopify.com', exp: ahora + 60, nbf: ahora - 5 };
  assert.ok(verificarSessionToken(jwt({ alg: 'HS256', typ: 'JWT' }, base, 'cs'), o));
  assert.equal(verificarSessionToken(jwt({ alg: 'HS256' }, base, 'malo'), o), null, 'firma');
  assert.equal(verificarSessionToken(jwt({ alg: 'none' }, base, 'cs'), o), null, 'alg none');
  assert.equal(verificarSessionToken(jwt({ alg: 'HS256' }, { ...base, aud: 'otra' }, 'cs'), o), null, 'aud');
  assert.equal(verificarSessionToken(jwt({ alg: 'HS256' }, { ...base, dest: 'otra.myshopify.com' }, 'cs'), o), null, 'dest');
  assert.equal(verificarSessionToken(jwt({ alg: 'HS256' }, { ...base, exp: ahora - 60 }, 'cs'), o), null, 'vencido');
  assert.equal(verificarSessionToken(jwt({ alg: 'HS256' }, { ...base, exp: undefined }, 'cs'), o), null, 'sin exp');
  assert.equal(verificarSessionToken('a.b', o), null);
});

test('monto en bolívares: nunca inventa una tasa', () => {
  assert.deepEqual(aBolivares(1500.5, 'VES', 'ves', 0), { ok: true, monto: 1500.5, tasa: 1 });
  assert.deepEqual(aBolivares(10, 'USD', 'ves', 0), { ok: false, error: 'moneda_no_ves' });
  assert.deepEqual(aBolivares(10, 'USD', 'tasa_fija', 0), { ok: false, error: 'tasa_invalida' });
  assert.deepEqual(aBolivares(19.99, 'USD', 'tasa_fija', 36.5249), { ok: true, monto: 730.13, tasa: 36.5249 });
  assert.deepEqual(aBolivares(250, 'VES', 'tasa_fija', 40), { ok: true, monto: 250, tasa: 1 }, 'tienda VES no multiplica');
  assert.equal(aBolivares(0, 'VES', 'ves', 0).ok, false);
  assert.ok(mismosCentimos(0.1 + 0.2, 0.3));
  assert.ok(!mismosCentimos(150, 150.01));
  assert.equal(parseTasa('36,52'), 36.52);
  assert.equal(parseTasa('1.234,56'), 0);
  assert.equal(parseTasa('-1'), 0);
});

test('idempotency_key, concepto y gid', () => {
  assert.equal(idempotencyKey('5551234', 1), 'shopify-5551234');
  assert.equal(idempotencyKey('5551234', 3), 'shopify-5551234-3');
  assert.ok(idempotencyKey('9'.repeat(100), 999).length <= 64);
  assert.equal(Array.from(conceptoCorto('ñ'.repeat(300))).length, 140);
  assert.equal(gidPedido('gid://shopify/OrderIdentity/123'), 'gid://shopify/Order/123');
  assert.equal(gidPedido(123), 'gid://shopify/Order/123');
});

test('configuración: valida llave, tasa y https', () => {
  const env = {
    SHOPIFY_SHOP: 'demo.myshopify.com', SHOPIFY_CLIENT_ID: 'c', SHOPIFY_CLIENT_SECRET: 's', APP_URL: 'https://app.example.com',
    QUICKPAY_API_KEY: 'tienda:sk_test_x', QUICKPAY_WEBHOOK_SECRET: 'w',
  };
  assert.equal(cargarConfig(env).monedaModo, 'ves');
  assert.throws(() => cargarConfig({ ...env, QUICKPAY_API_KEY: 'sk_test_x' }), /formato/);
  assert.throws(() => cargarConfig({ ...env, QUICKPAY_MONEDA_MODO: 'tasa_fija' }), /QUICKPAY_TASA/);
  assert.equal(cargarConfig({ ...env, QUICKPAY_MONEDA_MODO: 'bcv' }).monedaModo, 'bcv', 'bcv no exige QUICKPAY_TASA');
  assert.throws(() => cargarConfig({ ...env, QUICKPAY_MONEDA_MODO: 'dolar' }), /"bcv"/);
  assert.throws(() => cargarConfig({ ...env, APP_URL: 'http://app.example.com' }), /https/);
  assert.equal(cargarConfig({ ...env, QUICKPAY_EXPIRA_HORAS: '9999' }).expiraHoras, 720);
});

test('precio del pedido: VES, bcv (USD/EUR los convierte QuickPay) y tasa fija', () => {
  assert.deepEqual(precioPedido(1500.5, 'VES', 'bcv', 0), { ok: true, envio: { monto: 1500.5, moneda: 'VES' }, montoVes: 1500.5, tasa: 1 });
  assert.deepEqual(precioPedido(10.005, 'USD', 'bcv', 0), { ok: true, envio: { monto: 10.01, moneda: 'USD' }, montoVes: null, tasa: null });
  assert.deepEqual(precioPedido(5, 'eur', 'bcv', 0), { ok: true, envio: { monto: 5, moneda: 'EUR' }, montoVes: null, tasa: null });
  assert.deepEqual(precioPedido(5, 'COP', 'bcv', 0), { ok: false, error: 'moneda_no_soportada_bcv' });
  assert.deepEqual(precioPedido(10, 'USD', 'ves', 0), { ok: false, error: 'moneda_no_ves' });
  assert.deepEqual(precioPedido(19.99, 'USD', 'tasa_fija', 36.5249), { ok: true, envio: { monto: 730.13, moneda: 'VES' }, montoVes: 730.13, tasa: 36.5249 });
  assert.equal(precioPedido(0, 'USD', 'bcv', 0).ok, false);
  // Revalidar un enlace en divisa con SU tasa: igual que una tasa fija.
  assert.deepEqual(aBolivares(1, 'USD', 'bcv', 936.3518), { ok: true, monto: 936.35, tasa: 936.3518 });
});

test('enlace devuelto: coincide con el precio pedido y trae su tasa', () => {
  const base = { id: 'l', url: 'u', moneda: 'VES', concepto: null, estado: 'pendiente', expires_at: '' } as const;
  const usd = precioPedido(10, 'USD', 'bcv', 0);
  const ves = precioPedido(1500.5, 'VES', 'ves', 0);
  assert.ok(usd.ok && ves.ok);
  const enUsd: Enlace = { ...base, monto: 9363.52, precio: { moneda: 'USD', monto: 10, tasa_bcv: 936.3518 } };
  assert.equal(enlaceCoincide(enUsd, usd), true);
  assert.equal(tasaDelEnlace(enUsd, usd), 936.3518);
  assert.equal(enlaceCoincide({ ...enUsd, precio: { moneda: 'USD', monto: 9, tasa_bcv: 936.3518 } }, usd), false, 'otro precio');
  assert.equal(enlaceCoincide({ ...enUsd, precio: null }, usd), false, 'enlace en VES no sirve para un precio en USD');
  assert.equal(enlaceCoincide({ ...base, monto: 1500.5 }, ves), true);
  assert.equal(enlaceCoincide({ ...base, monto: 1500.49 }, ves), false);
  assert.equal(tasaDelEnlace({ ...base, monto: 1500.5 }, ves), 1);
});

test('urlGracias: sólo arma la página de gracias de la propia tienda con un token limpio', () => {
  assert.equal(urlGracias('demo.myshopify.com', 'hWNK1UWPnWscExkPS2jBG9mk'), 'https://demo.myshopify.com/checkouts/cn/hWNK1UWPnWscExkPS2jBG9mk/thank-you');
  for (const malo of [undefined, null, 123, '', 'corto', 'a/b/../c0000000', 'abc?x=1000000000', 'x'.repeat(81), 'evil.com#00000000']) {
    assert.equal(urlGracias('demo.myshopify.com', malo), null, String(malo));
  }
  assert.equal(urlGracias('evil.com', 'hWNK1UWPnWscExkPS2jBG9mk'), null, 'dominio que no es de Shopify');
  assert.equal(urlGracias('demo.myshopify.com.evil.com', 'hWNK1UWPnWscExkPS2jBG9mk'), null);
});
