// Almacenamiento local (SQLite integrado de Node ≥ 22.13, sin dependencias nativas).
// Guarda la relación pedido ↔ enlace: el webhook de QuickPay no trae metadata, sólo link_id.
import { DatabaseSync } from 'node:sqlite';

export type EstadoLocal = 'pendiente' | 'marcando' | 'pagado' | 'revision' | 'cerrado';

export interface FilaPedido {
  order_gid: string;
  nombre: string;
  estado_local: EstadoLocal;
  link_vigente: string | null;
  link_pagado: string | null;
  referencia: string | null;
  txn_id: string | null;
  revisar: number; // 1 = consultar periódicamente
  ultima_consulta: number;
  nota: string | null;
  /** A dónde vuelve el cliente al pagar: su página de gracias (ver urlGracias). */
  volver_url: string | null;
  creado: number;
  actualizado: number;
}

export interface FilaEnlace {
  link_id: string;
  order_gid: string;
  url: string;
  monto: number;
  modo: 'test' | 'live';
  intento: number;
  tasa: number;
  expira: number;
  estado_qp: string;
  creado: number;
}

export class Db {
  readonly sql: DatabaseSync;

  constructor(ruta: string) {
    this.sql = new DatabaseSync(ruta);
    this.sql.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS pedidos (
        order_gid TEXT PRIMARY KEY,
        nombre TEXT NOT NULL,
        estado_local TEXT NOT NULL DEFAULT 'pendiente',
        link_vigente TEXT,
        link_pagado TEXT,
        referencia TEXT,
        txn_id TEXT,
        revisar INTEGER NOT NULL DEFAULT 1,
        ultima_consulta INTEGER NOT NULL DEFAULT 0,
        nota TEXT,
        creado INTEGER NOT NULL,
        actualizado INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS enlaces (
        link_id TEXT PRIMARY KEY,
        order_gid TEXT NOT NULL REFERENCES pedidos(order_gid),
        url TEXT NOT NULL,
        monto REAL NOT NULL,
        modo TEXT NOT NULL,
        intento INTEGER NOT NULL,
        tasa REAL NOT NULL,
        expira INTEGER NOT NULL,
        estado_qp TEXT NOT NULL DEFAULT 'pendiente',
        creado INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS enlaces_pedido ON enlaces(order_gid);
      CREATE TABLE IF NOT EXISTS eventos (
        clave TEXT PRIMARY KEY,
        recibido INTEGER NOT NULL
      );
    `);
    // Columna agregada el 7-dic-2026: bases creadas antes no la tienen.
    const cols = this.sql.prepare('PRAGMA table_info(pedidos)').all() as { name: string }[];
    if (!cols.some((c) => c.name === 'volver_url')) this.sql.exec('ALTER TABLE pedidos ADD COLUMN volver_url TEXT');
  }

  /** Guarda la página de regreso del pedido la primera vez que se conoce; no la cambia después. */
  guardarVolver(gid: string, url: string): void {
    this.sql.prepare('UPDATE pedidos SET volver_url = ? WHERE order_gid = ? AND volver_url IS NULL').run(url, gid);
  }

  pedido(gid: string): FilaPedido | undefined {
    return this.sql.prepare('SELECT * FROM pedidos WHERE order_gid = ?').get(gid) as FilaPedido | undefined;
  }

  enlace(linkId: string): FilaEnlace | undefined {
    return this.sql.prepare('SELECT * FROM enlaces WHERE link_id = ?').get(linkId) as FilaEnlace | undefined;
  }

  enlacesDe(gid: string): FilaEnlace[] {
    return this.sql.prepare('SELECT * FROM enlaces WHERE order_gid = ? ORDER BY intento DESC').all(gid) as unknown as FilaEnlace[];
  }

  crearPedidoSiNoExiste(gid: string, nombre: string): void {
    const t = Date.now();
    this.sql.prepare('INSERT OR IGNORE INTO pedidos (order_gid, nombre, creado, actualizado) VALUES (?, ?, ?, ?)').run(gid, nombre, t, t);
  }

  guardarEnlace(e: Omit<FilaEnlace, 'creado' | 'estado_qp'>): void {
    const t = Date.now();
    this.sql.prepare(`INSERT OR IGNORE INTO enlaces (link_id, order_gid, url, monto, modo, intento, tasa, expira, creado)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(e.link_id, e.order_gid, e.url, e.monto, e.modo, e.intento, e.tasa, e.expira, t);
    this.sql.prepare("UPDATE pedidos SET link_vigente = ?, revisar = 1, actualizado = ? WHERE order_gid = ?").run(e.link_id, t, e.order_gid);
  }

  /** Toma el pedido para marcarlo pagado. Atómico: sólo UN proceso pasa de 'pendiente' a 'marcando'. */
  tomarParaMarcar(gid: string): boolean {
    const r = this.sql.prepare("UPDATE pedidos SET estado_local = 'marcando', actualizado = ? WHERE order_gid = ? AND estado_local = 'pendiente'").run(Date.now(), gid);
    return Number(r.changes) === 1;
  }

  /** Si la marca falló a medias, el pedido vuelve a 'pendiente' para que el reintento lo tome. */
  soltar(gid: string): void {
    this.sql.prepare("UPDATE pedidos SET estado_local = 'pendiente', actualizado = ? WHERE order_gid = ? AND estado_local = 'marcando'").run(Date.now(), gid);
  }

  /** Un proceso que murió en 'marcando' no debe dejar el pedido trabado para siempre. */
  liberarMarcandoViejos(edadMs = 120_000): number {
    const r = this.sql.prepare("UPDATE pedidos SET estado_local = 'pendiente' WHERE estado_local = 'marcando' AND actualizado < ?").run(Date.now() - edadMs);
    return Number(r.changes);
  }

  cerrar(gid: string, estado: EstadoLocal, datos: { link_pagado?: string; referencia?: string; txn_id?: string; nota?: string }): void {
    this.sql.prepare(`UPDATE pedidos SET estado_local = ?, revisar = 0,
      link_pagado = COALESCE(?, link_pagado), referencia = COALESCE(NULLIF(?, ''), referencia),
      txn_id = COALESCE(NULLIF(?, ''), txn_id), nota = COALESCE(?, nota), actualizado = ? WHERE order_gid = ?`)
      .run(estado, datos.link_pagado ?? null, datos.referencia ?? '', datos.txn_id ?? '', datos.nota ?? null, Date.now(), gid);
  }

  completarReferencia(gid: string, referencia: string): boolean {
    const r = this.sql.prepare("UPDATE pedidos SET referencia = ?, actualizado = ? WHERE order_gid = ? AND (referencia IS NULL OR referencia = '')").run(referencia, Date.now(), gid);
    return Number(r.changes) === 1;
  }

  estadoEnlace(linkId: string, estado: string): void {
    this.sql.prepare('UPDATE enlaces SET estado_qp = ? WHERE link_id = ?').run(estado, linkId);
  }

  dejarDeRevisar(gid: string): void {
    this.sql.prepare('UPDATE pedidos SET revisar = 0, actualizado = ? WHERE order_gid = ?').run(Date.now(), gid);
  }

  marcarConsulta(gid: string): void {
    this.sql.prepare('UPDATE pedidos SET ultima_consulta = ? WHERE order_gid = ?').run(Date.now(), gid);
  }

  /** Sin ventana de días: todo lo que siga con revisar=1, los consultados hace más tiempo primero. */
  porRevisar(limite: number, minEdadMs: number): FilaPedido[] {
    return this.sql.prepare("SELECT * FROM pedidos WHERE revisar = 1 AND estado_local = 'pendiente' AND ultima_consulta < ? ORDER BY ultima_consulta ASC LIMIT ?")
      .all(Date.now() - minEdadMs, limite) as unknown as FilaPedido[];
  }

  /** Deduplicación de eventos (p. ej. X-Shopify-Event-Id). Devuelve false si ya se había visto. */
  eventoNuevo(clave: string): boolean {
    const r = this.sql.prepare('INSERT OR IGNORE INTO eventos (clave, recibido) VALUES (?, ?)').run(clave, Date.now());
    return Number(r.changes) === 1;
  }

  olvidarEvento(clave: string): void {
    this.sql.prepare('DELETE FROM eventos WHERE clave = ?').run(clave);
  }
}
