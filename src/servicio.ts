// Lógica de negocio: crear el enlace de un pedido y marcarlo pagado UNA sola vez.
//
// Tres caminos se enteran del pago: el webhook link.pagado, la revisión periódica (GET /links/:id) y la
// extensión de la página del pedido. Todos pasan por aplicarPago(), que toma el pedido de forma atómica
// en SQLite (pendiente → marcando) antes de llamar a orderMarkAsPaid.
import type { Config } from './config.js';
import { modoDeLlave } from './config.js';
import type { Db, FilaEnlace } from './db.js';
import { aBolivares, conceptoCorto, enlaceCoincide, idempotencyKey, mismosCentimos, precioPedido, QuickPayError, tasaDelEnlace, type Enlace, type QuickPayApi } from './quickpay.js';
import { urlGracias, type PedidoShopify, type ShopifyAdmin } from './shopify.js';

export type Log = (nivel: 'info' | 'warn' | 'error', msg: string, extra?: Record<string, unknown>) => void;

export type ResultadoPago = 'pagado' | 'duplicado' | 'revision' | 'desconocido' | 'ocupado' | 'sin_cambio';

export interface EstadoParaCliente {
  estado: 'pendiente' | 'procesando' | 'pagado' | 'revision' | 'preparando' | 'no_aplica' | 'vencido' | 'cancelado' | 'error';
  url?: string;
  monto?: number;
  prueba?: boolean;
}

const DIA = 86_400_000;

export class Servicio {
  constructor(
    private readonly cfg: Config,
    private readonly db: Db,
    private readonly qp: QuickPayApi,
    private readonly shop: ShopifyAdmin,
    private readonly log: Log,
  ) {}

  usaQuickPay(p: Pick<PedidoShopify, 'paymentGatewayNames'>): boolean {
    const m = this.cfg.metodoManual.trim().toLowerCase();
    return p.paymentGatewayNames.some((n) => n.trim().toLowerCase() === m);
  }

  /**
   * Devuelve el enlace vigente del pedido o lo crea. Idempotente: el webhook orders/create y la
   * extensión pueden llamarlo a la vez; ambos mandan la misma idempotency_key y reciben el mismo enlace.
   */
  async asegurarEnlace(gid: string, pedidoYa?: PedidoShopify | null, checkoutToken?: unknown): Promise<EstadoParaCliente> {
    const fila = this.db.pedido(gid);
    if (fila && (fila.estado_local === 'pagado' || fila.estado_local === 'revision')) return { estado: fila.estado_local };

    const pedido = pedidoYa === undefined ? await this.shop.pedido(gid) : pedidoYa;
    if (!pedido) return { estado: 'preparando' }; // página de gracias: el pedido aún no termina de crearse
    if (!this.usaQuickPay(pedido)) return { estado: 'no_aplica' };
    if (pedido.displayFinancialStatus === 'PAID') return { estado: 'pagado' };
    if (pedido.cancelledAt) return { estado: 'cancelado' };

    const precio = precioPedido(pedido.totalOutstanding, pedido.currencyCode, this.cfg.monedaModo, this.cfg.tasa);
    if (!precio.ok) {
      this.log('error', 'No se pudo calcular el monto a cobrar', { pedido: pedido.name, error: precio.error, moneda: pedido.currencyCode });
      return { estado: 'error' };
    }
    const modo = modoDeLlave(this.cfg.quickpayKey);
    this.db.crearPedidoSiNoExiste(gid, pedido.name);
    const gracias = urlGracias(this.cfg.shop, checkoutToken);
    if (gracias) this.db.guardarVolver(gid, gracias);
    // Primero la página de gracias (el cliente ve su pedido pagado sin iniciar sesión); si no se conoce, la del pedido.
    const volver = this.db.pedido(gid)?.volver_url ?? pedido.statusPageUrl;

    const vigente = fila?.link_vigente ? this.db.enlace(fila.link_vigente) : undefined;
    // En divisa el monto en Bs lo fijó QuickPay con su tasa: el enlace sigue sirviendo si el saldo, a ESA tasa, da lo mismo.
    const vigenteSirve = vigente && (precio.montoVes !== null
      ? mismosCentimos(vigente.monto, precio.montoVes)
      : vigente.tasa > 0 && mismosCentimos(vigente.monto, Math.round(precio.envio.monto * vigente.tasa * 100) / 100));
    if (vigente && vigenteSirve && vigente.modo === modo && vigente.expira > Date.now() + 600_000) {
      return { estado: 'pendiente', url: vigente.url, monto: vigente.monto, prueba: modo === 'test' };
    }

    let intento = vigente ? vigente.intento + 1 : 1;
    const numero = gid.replace(/^.*\//, '');
    let enlace: Enlace | null = null;
    for (let vuelta = 0; vuelta < 3 && !enlace; vuelta++) {
      const cuerpo = {
        monto: precio.envio.monto,
        moneda: precio.envio.moneda,
        concepto: conceptoCorto(`Pedido ${pedido.name}`),
        expira_horas: this.cfg.expiraHoras,
        metadata: { shopify_order: numero, shopify_name: pedido.name.slice(0, 200), tienda: this.cfg.shop.slice(0, 200) },
        idempotency_key: idempotencyKey(numero, intento),
        // success_url y failure_url: la página de gracias de la compra (o la del pedido). Al pagar, QuickPay vuelve ahí a los
        // 3 s y el cliente ve su pedido pagado; si el enlace venció, se canceló o el cliente elige «Cancelar y volver» tras un
        // rechazo, también vuelve ahí y la página le ofrece un enlace nuevo. Sin esto el cliente se quedaba en la página de
        // QuickPay sin saber qué hacer (7-dic), y con la página de la cuenta del cliente caía en «Iniciar sesión» (7-dic, #1002).
        ...(volver?.startsWith('https://') && volver.length <= 400 ? { success_url: volver, failure_url: volver } : {}),
      };
      let r: Enlace;
      try {
        r = await this.qp.crearEnlace(cuerpo);
      } catch (e) {
        const st = e instanceof QuickPayError ? e.status : 0;
        if (e instanceof QuickPayError && e.codigo === 'tasa_no_disponible') {
          // QuickPay no tiene una tasa BCV confiable (más de 72 h o un salto raro): no se cobra con una tasa vieja.
          // El pedido queda sin enlace; la página del pedido lo vuelve a intentar cuando el cliente la abra.
          this.log('error', 'Tasa BCV no disponible en QuickPay: el pedido queda sin enlace por ahora', { pedido: pedido.name, moneda: precio.envio.moneda });
          return { estado: 'error' };
        }
        if (e instanceof QuickPayError && e.codigo === 'idempotency_key_reutilizada') {
          intento++; // esa llave ya tiene un enlace con otro precio en divisa (el saldo cambió): se usa la siguiente
          continue;
        }
        if ((st === 0 || st >= 500) && vuelta === 0) {
          this.log('warn', 'Reintentando crear enlace con la misma idempotency_key', { pedido: pedido.name, error: String(e) });
          continue; // misma llave: si el primer intento llegó, QuickPay devuelve el mismo enlace
        }
        throw e;
      }
      if (r.estado === 'pagado') {
        this.guardar(gid, r, Number(r.monto), tasaDelEnlace(r, precio), modo, intento);
        await this.aplicarPago(r.id, r.txn_id ?? '', r.monto, '', 'consulta');
        return { estado: 'pagado' };
      }
      if (!enlaceCoincide(r, precio) || r.estado === 'expirado' || r.estado === 'cancelado') {
        intento++; // repetición de un enlace viejo que ya no sirve
        continue;
      }
      enlace = r;
    }
    if (!enlace) throw new Error('No se pudo obtener un enlace válido tras 3 intentos');
    const montoVes = Number(enlace.monto);
    const tasa = tasaDelEnlace(enlace, precio);
    this.guardar(gid, enlace, montoVes, tasa, modo, intento);
    this.log('info', 'Enlace creado', { pedido: pedido.name, link: enlace.id, monto: montoVes, moneda: precio.envio.moneda, tasa, modo, replay: !!enlace.idempotent_replay });
    return { estado: 'pendiente', url: enlace.url, monto: montoVes, prueba: modo === 'test' };
  }

  private guardar(gid: string, e: Enlace, monto: number, tasa: number, modo: 'test' | 'live', intento: number): void {
    const expira = Date.parse(e.expires_at);
    this.db.guardarEnlace({ link_id: e.id, order_gid: gid, url: e.url, monto, modo, intento, tasa, expira: Number.isFinite(expira) ? expira : Date.now() + this.cfg.expiraHoras * 3_600_000 });
  }

  /** Aplica un pago confirmado por QuickPay. Idempotente. Lanza si Shopify falla (para reintentar). */
  async aplicarPago(linkId: string, txnId: string, monto: number, referencia: string, origen: 'aviso' | 'consulta' | 'pagina_pedido'): Promise<ResultadoPago> {
    const enlace = this.db.enlace(linkId);
    if (!enlace) return 'desconocido';
    const gid = enlace.order_gid;
    const fila = this.db.pedido(gid);
    if (!fila) return 'desconocido';
    this.db.estadoEnlace(linkId, 'pagado');

    if (fila.estado_local === 'pagado' || fila.estado_local === 'revision') {
      if (fila.link_pagado && fila.link_pagado !== linkId) {
        // El cliente pagó DOS enlaces del mismo pedido.
        if (this.db.eventoNuevo(`doble:${linkId}`)) {
          this.log('error', 'ATENCIÓN: segundo pago para un pedido ya pagado; hay que devolver el excedente', { pedido: fila.nombre, link: linkId, monto });
          await this.anotarSeguro(gid, { pago_extra_link: linkId, pago_extra_monto: String(monto), pago_extra_ref: referencia }, 'quickpay-pago-duplicado');
        }
      } else if (referencia && this.db.completarReferencia(gid, referencia)) {
        await this.anotarSeguro(gid, { referencia }, 'quickpay-pagado');
      }
      return 'duplicado';
    }

    if (!mismosCentimos(enlace.monto, monto)) {
      return this.aRevision(gid, linkId, txnId, referencia, `QuickPay informó Bs ${monto} pero el enlace era por Bs ${enlace.monto}.`);
    }
    if (enlace.modo === 'test' && modoDeLlave(this.cfg.quickpayKey) !== 'test') {
      // La tienda ya cobra en producción y llegó un pago de prueba: nunca es dinero real.
      if (this.db.eventoNuevo(`prueba:${linkId}`)) {
        this.log('warn', 'Pago de PRUEBA con la tienda en producción: no se marca pagado', { pedido: fila.nombre, link: linkId });
        await this.anotarSeguro(gid, { pago_prueba_link: linkId }, 'quickpay-pago-prueba');
      }
      this.db.dejarDeRevisar(gid);
      return 'sin_cambio';
    }
    const vigente = fila.link_vigente ? this.db.enlace(fila.link_vigente) : undefined;
    if (vigente && vigente.link_id !== linkId && !mismosCentimos(vigente.monto, monto)) {
      return this.aRevision(gid, linkId, txnId, referencia, `El cliente pagó Bs ${monto} con un enlace anterior; el monto vigente es Bs ${vigente.monto}.`);
    }

    if (!this.db.tomarParaMarcar(gid)) {
      const ahora = this.db.pedido(gid);
      return ahora?.estado_local === 'marcando' ? 'ocupado' : 'duplicado';
    }
    try {
      const pedido = await this.shop.pedido(gid);
      if (!pedido) throw new Error(`Shopify no devolvió el pedido ${gid}`);
      if (pedido.displayFinancialStatus !== 'PAID') {
        const calc = aBolivares(pedido.totalOutstanding, pedido.currencyCode, this.cfg.monedaModo, enlace.tasa > 0 ? enlace.tasa : this.cfg.tasa);
        if (!calc.ok || !mismosCentimos(calc.monto, monto)) {
          this.db.soltar(gid);
          return this.aRevision(gid, linkId, txnId, referencia, `El saldo pendiente del pedido (${pedido.totalOutstanding} ${pedido.currencyCode}) ya no corresponde a Bs ${monto}.`);
        }
        const r = await this.shop.marcarPagado(gid);
        if (r.errores.length) {
          const despues = await this.shop.pedido(gid);
          if (despues?.displayFinancialStatus !== 'PAID') throw new Error(`orderMarkAsPaid: ${r.errores.join('; ')}`);
        }
      }
      this.db.cerrar(gid, 'pagado', { link_pagado: linkId, referencia, txn_id: txnId });
      this.log('info', 'Pedido marcado pagado', { pedido: fila.nombre, link: linkId, origen, prueba: enlace.modo === 'test' });
      await this.anotarSeguro(gid, { link_id: linkId, txn_id: txnId, referencia, monto_ves: String(monto), modo: enlace.modo, confirmado_por: origen }, enlace.modo === 'test' ? 'quickpay-pagado-prueba' : 'quickpay-pagado');
      return 'pagado';
    } catch (e) {
      this.db.soltar(gid);
      throw e;
    }
  }

  private async aRevision(gid: string, linkId: string, txnId: string, referencia: string, nota: string): Promise<ResultadoPago> {
    const fila = this.db.pedido(gid);
    this.db.cerrar(gid, 'revision', { link_pagado: linkId, referencia, txn_id: txnId, nota });
    this.log('error', 'Pago en revisión manual', { pedido: fila?.nombre, link: linkId, nota });
    await this.anotarSeguro(gid, { revision: nota.slice(0, 250), link_id: linkId, referencia }, 'quickpay-revisar');
    return 'revision';
  }

  /** Anotar no debe deshacer un pago ya marcado: si falla, queda en el registro. */
  private async anotarSeguro(gid: string, campos: Record<string, string>, etiqueta: string): Promise<void> {
    try {
      await this.shop.anotar(gid, campos, etiqueta);
    } catch (e) {
      this.log('warn', 'No se pudo anotar el pedido en Shopify', { gid, error: String(e) });
    }
  }

  /** Consulta a QuickPay los enlaces de un pedido y aplica lo que diga. Devuelve el estado del vigente. */
  async revisarPedido(gid: string, origen: 'consulta' | 'pagina_pedido'): Promise<string> {
    const fila = this.db.pedido(gid);
    if (!fila || fila.estado_local !== 'pendiente') return fila?.estado_local ?? '';
    this.db.marcarConsulta(gid);
    const enlaces = this.db.enlacesDe(gid);
    const orden = [...enlaces.filter((e) => e.link_id === fila.link_vigente), ...enlaces.filter((e) => e.link_id !== fila.link_vigente)];
    let estadoVigente = '';
    for (const e of orden) {
      if (e.link_id !== fila.link_vigente && (Date.now() - e.creado > 31 * DIA || ['expirado', 'cancelado'].includes(e.estado_qp))) continue;
      let r: Enlace;
      try {
        r = await this.qp.obtenerEnlace(e.link_id);
      } catch (err) {
        this.log('warn', 'No se pudo consultar el enlace', { link: e.link_id, error: String(err) });
        continue;
      }
      this.db.estadoEnlace(e.link_id, r.estado);
      if (e.link_id === fila.link_vigente) estadoVigente = r.estado;
      if (r.estado === 'pagado') {
        await this.aplicarPago(e.link_id, r.txn_id ?? '', r.monto, '', origen);
        return 'pagado';
      }
      if (e.link_id === fila.link_vigente && (r.estado === 'expirado' || r.estado === 'cancelado')) {
        this.db.dejarDeRevisar(gid);
      }
    }
    return estadoVigente;
  }

  /** Revisión periódica: respaldo del webhook. */
  async revisarPendientes(lote = 40): Promise<number> {
    const liberados = this.db.liberarMarcandoViejos();
    if (liberados) this.log('warn', 'Pedidos trabados en "marcando" devueltos a pendiente', { liberados });
    const filas = this.db.porRevisar(lote, 5 * 60_000);
    for (const f of filas) {
      try {
        await this.revisarPedido(f.order_gid, 'consulta');
      } catch (e) {
        this.log('error', 'Falló la revisión de un pedido', { pedido: f.nombre, error: String(e) });
      }
    }
    return filas.length;
  }

  /** Lo que ve el cliente en la página de gracias / estado del pedido. */
  async estadoParaCliente(gid: string, sub?: string, checkoutToken?: unknown): Promise<EstadoParaCliente | 'prohibido'> {
    const fila = this.db.pedido(gid);
    if (fila?.estado_local === 'pagado') return { estado: 'pagado' };
    if (fila?.estado_local === 'revision') return { estado: 'revision' };

    const pedido = await this.shop.pedido(gid);
    if (pedido && sub && pedido.customerId && pedido.customerId !== sub) return 'prohibido';

    if (fila?.link_vigente && fila.estado_local === 'pendiente') {
      // No más de una consulta a QuickPay cada 10 s por pedido.
      const estado = Date.now() - fila.ultima_consulta > 10_000 ? await this.revisarPedido(gid, 'pagina_pedido') : (this.db.enlace(fila.link_vigente)?.estado_qp ?? '');
      if (estado === 'pagado') return { estado: 'pagado' };
      const f2 = this.db.pedido(gid);
      if (f2?.estado_local === 'revision') return { estado: 'revision' };
      if (['procesando', 'revision', 'cobrando'].includes(estado)) return { estado: 'procesando' };
    }
    if (fila?.estado_local === 'marcando') return { estado: 'procesando' };
    return this.asegurarEnlace(gid, pedido, checkoutToken);
  }

  enlaceVigente(gid: string): FilaEnlace | undefined {
    const f = this.db.pedido(gid);
    return f?.link_vigente ? this.db.enlace(f.link_vigente) : undefined;
  }
}
