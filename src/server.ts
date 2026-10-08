// Servidor HTTP de la app.
//
//   POST /webhooks/shopify/orders-create   ← Shopify (HMAC con el client secret)
//   POST /webhooks/shopify/compliance      ← Shopify (datos de clientes; esta app no guarda datos personales)
//   POST /webhooks/quickpay                ← QuickPay (firma v2)
//   GET  /api/pago?order_id=…              ← extensión de la página de gracias / estado del pedido (session token)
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
    let pedido: { id?: number | string; admin_graphql_api_id?: string; payment_gateway_names?: string[] };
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
      const r = await servicio.asegurarEnlace(gid);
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
