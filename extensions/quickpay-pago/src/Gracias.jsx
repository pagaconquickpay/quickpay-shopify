import '@shopify/ui-extensions/preact';
import { render } from 'preact';
import { PagoQuickPay } from './PagoQuickPay.jsx';

// Página de gracias: el pedido puede no existir todavía en el Admin API (Shopify lo crea en segundo
// plano). El id de orderConfirmation es el que tendrá; el servidor responde "preparando" hasta entonces.
export default async () => {
  render(<Extension />, document.body);
};

function Extension() {
  const orderId = shopify.orderConfirmation.value?.order?.id;
  return <PagoQuickPay orderId={orderId} checkoutToken={shopify.checkoutToken?.value} obtenerToken={() => shopify.sessionToken.get()} />;
}
