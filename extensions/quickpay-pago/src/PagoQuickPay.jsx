import { useEffect, useState } from 'preact/hooks';
import { APP_URL } from './config.js';

/**
 * Muestra el estado del cobro de QuickPay de un pedido y, si falta pagar, el botón al enlace.
 * El estado lo decide el servidor de la app (que consulta a QuickPay), nunca la URL de regreso.
 *
 * @param {{ orderId: string | undefined, checkoutToken?: string | null, obtenerToken: () => Promise<string> }} props
 */
export function PagoQuickPay({ orderId, checkoutToken, obtenerToken }) {
  const [r, setR] = useState(/** @type {{estado: string, url?: string, monto?: number, prueba?: boolean}} */ ({ estado: 'cargando' }));

  useEffect(() => {
    if (!orderId) return undefined;
    let vivo = true;
    let vueltas = 0;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    const consultar = async () => {
      try {
        const token = await obtenerToken();
        const ct = checkoutToken ? `&checkout_token=${encodeURIComponent(checkoutToken)}` : '';
        const resp = await fetch(`${APP_URL}/api/pago?order_id=${encodeURIComponent(orderId)}${ct}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const d = resp.ok ? await resp.json() : { estado: resp.status === 403 ? 'no_aplica' : 'error' };
        if (!vivo) return;
        setR(d);
        // Mientras el estado pueda cambiar, se vuelve a consultar (más seguido si el pedido aún se está creando).
        if (['preparando', 'pendiente', 'procesando'].includes(d.estado) && vueltas++ < 40) {
          timer = setTimeout(consultar, d.estado === 'preparando' ? 3000 : 15000);
        }
      } catch {
        if (vivo) setR({ estado: 'error' });
      }
    };
    consultar();
    return () => {
      vivo = false;
      if (timer) clearTimeout(timer);
    };
  }, [orderId]);

  const bs = (n = 0) => 'Bs ' + new Intl.NumberFormat('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n);

  switch (r.estado) {
    case 'pendiente':
      return (
        <s-banner heading="Falta pagar tu pedido" tone="warning">
          <s-stack gap="base">
            <s-text>
              {`Total a pagar: ${bs(r.monto)}. Paga en bolívares desde tu banco en la página segura de QuickPay: eliges tu banco y autorizas con la clave que te envía tu banco.`}
            </s-text>
            {r.prueba ? <s-text tone="neutral">Modo prueba: este pago no mueve dinero.</s-text> : null}
            <s-button href={r.url} target="_blank" variant="primary">Pagar con QuickPay</s-button>
          </s-stack>
        </s-banner>
      );
    case 'procesando':
      return (
        <s-banner heading="Tu banco está confirmando el pago" tone="info">
          <s-text>Te avisaremos. No hace falta que pagues otra vez.</s-text>
        </s-banner>
      );
    case 'pagado':
      return <s-banner heading="¡Gracias! Tu pago fue confirmado." tone="success" />;
    case 'revision':
      return (
        <s-banner heading="Recibimos tu pago" tone="info">
          <s-text>La tienda lo está revisando y te contactará.</s-text>
        </s-banner>
      );
    case 'preparando':
      return (
        <s-banner heading="Preparando tu pago" tone="info">
          <s-spinner accessibilityLabel="Cargando" />
        </s-banner>
      );
    case 'cancelado':
      return <s-banner heading="Este pedido fue cancelado." tone="critical" />;
    case 'error':
      return (
        <s-banner heading="No pudimos cargar tu pago" tone="critical">
          <s-text>Recarga esta página en unos segundos.</s-text>
        </s-banner>
      );
    default:
      return null; // cargando, o pedido que no se paga con QuickPay
  }
}
