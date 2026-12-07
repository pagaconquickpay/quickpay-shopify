// Servidor HTTP de la app.
//
//   POST /webhooks/shopify/orders-create   ← Shopify (HMAC con el client secret)
//   POST /webhooks/shopify/compliance      ← Shopify (datos de clientes; esta app no guarda datos personales)
//   POST /webhooks/quickpay                ← QuickPay (firma v2)
//   GET  /api/pago?order_id=…              ← extensión de la página de gracias / estado del pedido (session token)
//   GET  /                                 ← página corta: la app está instalada (Shopify abre aquí la «URL de la app»)
//   GET  /salud
import express, { type Request, type Response } from 'express';
import { pathToFileURL } from 'node:url';
import { cargarConfig, type Config } from './config.js';
import { Db } from './db.js';
import { verificarQuickPay, verificarSessionToken, verificarShopifyWebhook } from './firmas.js';
import { QuickPayApi } from './quickpay.js';
import { gidPedido, ShopifyAdmin } from './shopify.js';
import { Servicio, type Log } from './servicio.js';

export const logConsola: Log = (nivel, msg, extra) => {
  // Nunca se registran llaves, secretos ni tokens.
  const linea = JSON.stringify({ t: new Date().toISOString(), nivel, msg, ...extra });
  if (nivel === 'error') console.error(linea);
  else console.log(linea);
};

export function crearApp(cfg: Config, servicio: Servicio, db: Db, log: Log = logConsola) {
  const app = express();
  app.disable('x-powered-by');
  const crudo = express.raw({ type: '*/*', limit: '1mb' });

  app.get('/salud', (_req, res) => { res.json({ ok: true }); });

  // Shopify abre la «URL de la app» al instalarla y al aceptar permisos: sin esta página el comercio veía «Cannot GET /»
  // y no sabía si la instalación había funcionado (demo del 7-dic-2026). No muestra datos de la tienda ni de pedidos.
  app.get('/', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.type('html').send(PAGINA_INICIO);
  });

  app.post('/webhooks/shopify/orders-create', crudo, async (req: Request, res: Response) => {
    const cuerpo = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!verificarShopifyWebhook(cuerpo, req.get('x-shopify-hmac-sha256'), cfg.shopifyClientSecret)) {
      res.status(401).json({ error: 'hmac' });
      return;
    }
    if ((req.get('x-shopify-shop-domain') ?? '') !== cfg.shop) {
      res.status(403).json({ error: 'tienda' });
      return;
    }
    const eventoId = req.get('x-shopify-event-id') || req.get('x-shopify-webhook-id') || '';
    if (eventoId && !db.eventoNuevo(`shopify:${eventoId}`)) {
      res.json({ ok: true, duplicado: true });
      return;
    }
    let pedido: { id?: number | string; admin_graphql_api_id?: string; payment_gateway_names?: string[]; cart_token?: string };
    try {
      pedido = JSON.parse(cuerpo.toString('utf8'));
    } catch {
      res.status(400).json({ error: 'json' });
      return;
    }
    // Filtro rápido sin llamar a la API: sólo pedidos con el método manual de QuickPay.
    const nombres = Array.isArray(pedido.payment_gateway_names) ? pedido.payment_gateway_names : null;
    if (nombres && !servicio.usaQuickPay({ paymentGatewayNames: nombres })) {
      res.json({ ok: true, ignorado: 'otro_metodo' });
      return;
    }
    try {
      const gid = pedido.admin_graphql_api_id || gidPedido(String(pedido.id));
      // cart_token (no checkout_token): es el que va en /checkouts/cn/<token>/thank-you. Con checkout_token Shopify manda
      // al inicio de la tienda (Tecnimundo, 7-dic).
      const r = await servicio.asegurarEnlace(gid, undefined, pedido.cart_token);
      res.json({ ok: true, estado: r.estado });
    } catch (e) {
      if (eventoId) db.olvidarEvento(`shopify:${eventoId}`); // que el reintento de Shopify lo procese
      log('error', 'Falló orders/create', { error: String(e) });
      res.status(500).json({ error: 'interno' });
    }
  });

  app.post('/webhooks/shopify/compliance', crudo, (req: Request, res: Response) => {
    const cuerpo = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!verificarShopifyWebhook(cuerpo, req.get('x-shopify-hmac-sha256'), cfg.shopifyClientSecret)) {
      res.status(401).json({ error: 'hmac' });
      return;
    }
    // Esta app sólo guarda id y número de pedido, enlace, referencia bancaria y montos: nada del cliente.
    log('info', 'Webhook de cumplimiento recibido', { topic: req.get('x-shopify-topic') });
    res.json({ ok: true });
  });

  app.post('/webhooks/quickpay', crudo, async (req: Request, res: Response) => {
    const cuerpo = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    const ok = verificarQuickPay({
      cuerpo,
      firma: req.get('x-quicklink-signature-v2'),
      timestamp: req.get('x-quicklink-timestamp'),
      secreto: cfg.quickpayWebhookSecret,
    });
    if (!ok) {
      log('warn', 'Webhook de QuickPay con firma inválida o vencida', { ts: req.get('x-quicklink-timestamp') });
      res.status(401).json({ error: 'firma' });
      return;
    }
    let ev: { type?: string; data?: { link_id?: string; txn_id?: string; estado?: string; monto?: number; referencia?: string } };
    try {
      ev = JSON.parse(cuerpo);
    } catch {
      res.status(400).json({ error: 'json' });
      return;
    }
    if (ev.type !== 'link.pagado') {
      res.json({ ok: true, ignorado: ev.type ?? '' });
      return;
    }
    const d = ev.data ?? {};
    if (d.estado !== 'pagado' || !d.link_id) {
      res.json({ ok: true, ignorado: 'estado' });
      return;
    }
    try {
      const r = await servicio.aplicarPago(String(d.link_id), String(d.txn_id ?? ''), Number(d.monto), String(d.referencia ?? ''), 'aviso');
      if (r === 'ocupado') {
        res.status(503).json({ ok: false, resultado: r }); // otro proceso lo está marcando: que QuickPay reintente
        return;
      }
      res.json({ ok: true, resultado: r });
    } catch (e) {
      log('error', 'Falló aplicar el pago; QuickPay reintentará', { link: d.link_id, error: String(e) });
      res.status(500).json({ error: 'interno' });
    }
  });

  // La extensión corre en un worker de Shopify (otro origen): CORS abierto, la autenticación es el session token.
  const cors = (res: Response) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
  };
  app.options('/api/pago', (_req, res) => { cors(res); res.status(204).end(); });
  app.get('/api/pago', async (req: Request, res: Response) => {
    cors(res);
    res.set('Cache-Control', 'no-store');
    const token = (req.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
    const claims = token ? verificarSessionToken(token, { secreto: cfg.shopifyClientSecret, clientId: cfg.shopifyClientId, shop: cfg.shop }) : null;
    if (!claims) {
      res.status(401).json({ error: 'token' });
      return;
    }
    const id = String(req.query.order_id ?? '');
    if (!/\d+$/.test(id)) {
      res.status(400).json({ error: 'order_id' });
      return;
    }
    try {
      const r = await servicio.estadoParaCliente(gidPedido(id), claims.sub);
      if (r === 'prohibido') {
        res.status(403).json({ error: 'pedido_ajeno' });
        return;
      }
      res.json(r);
    } catch (e) {
      log('error', 'Falló /api/pago', { error: String(e) });
      res.status(500).json({ estado: 'error' });
    }
  });

  return app;
}

export function arrancar(cfg: Config = cargarConfig()) {
  const db = new Db(cfg.dbPath);
  const servicio = new Servicio(cfg, db, new QuickPayApi(cfg.quickpayBase, cfg.quickpayKey), new ShopifyAdmin(cfg), logConsola);
  const app = crearApp(cfg, servicio, db);
  const srv = app.listen(cfg.puerto, () => logConsola('info', `QuickPay para Shopify escuchando en :${cfg.puerto}`, { tienda: cfg.shop, modo: cfg.quickpayKey.includes(':sk_test_') ? 'test' : 'live' }));
  let corriendo = false;
  const timer = setInterval(async () => {
    if (corriendo) return;
    corriendo = true;
    try { await servicio.revisarPendientes(); } finally { corriendo = false; }
  }, cfg.revisarCadaSeg * 1000);
  timer.unref();
  return { srv, servicio, db, detener: () => { clearInterval(timer); srv.close(); } };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  arrancar();
}

const PAGINA_INICIO = `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>QuickPay para Shopify</title>
<style>
  body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#f5f7fb;color:#212426}
  main{max-width:560px;margin:48px auto;padding:32px;background:#fff;border:1px solid #e3e8ef;border-radius:16px}
  h1{font-size:22px;margin:0 0 12px} p,li{font-size:15px;line-height:1.55} ol{padding-left:20px}
  .ok{display:inline-block;background:#e8f6ee;color:#16794a;border-radius:999px;padding:4px 12px;font-size:13px;font-weight:600;margin-bottom:16px}
  a{color:#1975f1}
</style>
</head>
<body>
<main>
  <span class="ok">Instalada</span>
  <h1>QuickPay para Shopify</h1>
  <p>Esta app conecta tu tienda con QuickPay para que tus clientes paguen en bolívares desde su banco.</p>
  <ol>
    <li>Tu cliente elige <strong>Paga con QuickPay</strong> al finalizar la compra.</li>
    <li>En la página de confirmación y en la del estado del pedido le aparece el botón <strong>Pagar con QuickPay</strong>.</li>
    <li>Cuando QuickPay confirma el pago, el pedido se marca como pagado en Shopify.</li>
  </ol>
  <p>No tienes que hacer nada más aquí. Guía completa: <a href="https://docs.pagaconquickpay.com">docs.pagaconquickpay.com</a>.</p>
</main>
</body>
</html>`;
