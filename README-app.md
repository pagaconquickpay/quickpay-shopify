# QuickPay para Shopify (app para una tienda)

Shopify sólo deja integrar pasarelas de pago en su caja a socios aprobados (Payments Apps). Mientras
QuickPay no lo sea, esta app usa un **método de pago manual** ("Paga con QuickPay") y hace el resto:

1. `orders/create` → si el pedido usa el método manual, crea un enlace de pago de QuickPay
   (`idempotency_key = shopify-<id del pedido>`) y guarda la relación pedido ↔ enlace en SQLite.
2. Una extensión en la **página de gracias** y en la **página de estado del pedido** muestra el botón
   "Pagar con QuickPay" (o el estado del pago). Consulta al servidor con el session token de Shopify.
3. Webhook `link.pagado` de QuickPay (firma v2) → `orderMarkAsPaid`, **una sola vez**, más metacampos
   `quickpay.*` (enlace, transacción, referencia) y la etiqueta `quickpay-pagado`.
4. Respaldo: cada 10 minutos consulta `GET /links/:id` de los pedidos abiertos.

Guía completa (instalación, prueba y limitaciones): [`../docs/shopify.md`](../docs/shopify.md).

```bash
npm install
npm test                      # compila y corre pruebas unitarias + integración (Shopify y QuickPay simulados)
(cd extensions/quickpay-pago && npm install) && npm run typecheck:extension   # verifica la extensión contra los tipos de @shopify/ui-extensions 2026.7
npm run build && npm start    # con las variables de .env.example
```

Requiere Node ≥ 22.13 (usa `node:sqlite`).
