import '@shopify/ui-extensions/preact';
import { render } from 'preact';
import { PagoQuickPay } from './PagoQuickPay.jsx';

// Página de estado del pedido (también es a donde vuelve el cliente desde QuickPay: success_url).
export default async () => {
  render(<Extension />, document.body);
};

function Extension() {
  const orderId = shopify.order.value?.id;
  return <PagoQuickPay orderId={orderId} checkoutToken={shopify.checkoutToken?.value} obtenerToken={() => shopify.sessionToken.get()} />;
}
