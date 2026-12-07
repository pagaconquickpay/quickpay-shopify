# QuickPay para Shopify

Cobra en bolívares en tu tienda Shopify con los enlaces de pago de QuickPay.

## Antes de empezar: cómo es esta integración

Shopify sólo permite integrar una pasarela **dentro** de su caja a socios de pagos aprobados por Shopify. QuickPay todavía no lo es. Por eso esta integración funciona así:

1. En tu caja aparece un **método de pago manual** llamado "Paga con QuickPay".
2. Tu cliente finaliza la compra. Shopify crea el pedido con **pago pendiente**.
3. En la página de gracias y en la página de estado del pedido aparece el botón **"Pagar con QuickPay"**. Tu cliente paga en la página segura de QuickPay: elige su banco y autoriza con la clave que le envía su banco.
4. Cuando QuickPay confirma el pago, la app marca el pedido como **pagado** en Shopify.

Tu cliente paga **después** de finalizar la compra, no dentro de la caja.

El pedido se marca pagado sólo cuando QuickPay lo confirma: por el aviso firmado de QuickPay (webhook) o por una consulta a QuickPay (cada 10 minutos y cuando tu cliente abre la página de su pedido). Volver desde QuickPay con `?estado=pagado` en la dirección no marca nada. Cada pedido se marca pagado una sola vez.

## Requisitos

- Una tienda Shopify. Las extensiones de la página de gracias y de estado del pedido están disponibles en todos los planes.
- Un servidor con Node.js 22.13 o superior y una dirección `https://` donde correr la app. Cada instalación atiende **una** tienda.
- La app se crea en el **Dev Dashboard** de Shopify, en la misma organización que tu tienda.
- Shopify CLI, para publicar la configuración y la extensión de la app.
- Una cuenta de comercio en QuickPay con su llave de API.

## 1. Crea el método de pago manual

1. En tu admin de Shopify, ve a **Configuración › Pagos**.
2. En **Métodos de pago manuales**, elige **Crear método de pago personalizado**.
3. Nombre: `Paga con QuickPay`. Tiene que coincidir con `SHOPIFY_METODO_MANUAL` (paso 3).
4. En **Detalles adicionales**, por ejemplo: "Paga en bolívares desde tu banco al finalizar la compra."
5. En **Instrucciones de pago**, por ejemplo: "Pulsa «Pagar con QuickPay» en esta página para completar tu pago."
6. Pulsa **Activar**.

## 2. Crea la app en el Dev Dashboard

1. Entra al [Dev Dashboard](https://dev.shopify.com/dashboard/) con la cuenta de la organización de tu tienda y crea una app:
   - **URL de la app:** tu `APP_URL` (paso 3).
   - **Incrustar app en el panel de Shopify:** desmarcado. La app no tiene pantallas dentro de Shopify.
   - **Alcances (scopes):** `read_orders,write_orders,read_customers`. `read_customers` sólo se usa para leer el `id` del cliente del pedido, para que un comprador no vea el estado del pago de otro.
2. En **Configuración › Solicitudes de acceso**:
   - **Datos protegidos de clientes › Gestionar:** solicita el **nivel 1** con el motivo **Funcionalidad de la app**. Los campos del nivel 2 (nombre, correo, teléfono, dirección) déjalos en «No solicitado»: la app no los usa. Sin el nivel 1, `shopify app deploy` falla con «This app is not approved to subscribe to webhook topics containing protected customer data».
   - **Acceso a la red › Habilitar acceso a la red:** el botón de la página de gracias lo necesita para consultar el estado del pago a tu servidor.
3. Instala la app en tu tienda desde el cuadro **Instalaciones** del panel de la app.
4. En **Configuración**, copia el **ID de cliente** y el **secreto del cliente**.

La app pide su token de acceso con esas credenciales (client credentials); los tokens vencen a las 24 horas y se renuevan solos. Si ya tenías una app personalizada creada en el admin antes del 1 de enero de 2026, puedes usar su token en `SHOPIFY_ADMIN_TOKEN`.

## 3. Pon en marcha el servidor

```bash
npm install
npm run build
cp .env.example .env    # y complétalo
npm start
```

| Variable | Qué es |
|---|---|
| `APP_URL` | Dirección pública `https://` de este servidor. |
| `SHOPIFY_SHOP` | Tu tienda: `mitienda.myshopify.com`. |
| `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET` | Del paso 2. |
| `SHOPIFY_METODO_MANUAL` | El nombre exacto del método del paso 1. |
| `QUICKPAY_API_KEY` | `tu-comercio:sk_test_…` para probar o `tu-comercio:sk_live_…` para cobrar. |
| `QUICKPAY_WEBHOOK_SECRET` | Del paso 5. |
| `QUICKPAY_MONEDA_MODO` | `ves` si tu tienda vende en bolívares; `bcv` si vende en dólares o euros (QuickPay convierte con la tasa oficial del BCV); `tasa_fija` si quieres fijar tú la tasa. |
| `QUICKPAY_TASA` | Bolívares por 1 unidad de la moneda de tu tienda. Sólo con `tasa_fija`. |
| `QUICKPAY_EXPIRA_HORAS` | Vigencia del enlace, de 1 a 720. Por omisión, 24. |
| `DB_PATH` | Archivo SQLite donde se guarda la relación pedido ↔ enlace. Respáldalo. |

La app no guarda datos de tus clientes: sólo el número del pedido, el enlace, la referencia bancaria y los montos.

## 4. Publica la configuración y la extensión

1. En `shopify.app.toml`, escribe tu `client_id` y cambia `quickpay-app.example.com` por tu `APP_URL` (también en `[auth]`).
2. En `extensions/quickpay-pago/src/config.js`, escribe tu `APP_URL`.
3. Ejecuta `npx @shopify/cli@latest app deploy` (Shopify CLI 5). La primera vez te pide iniciar sesión en Shopify desde el navegador. Esto registra el webhook `orders/create` y publica la extensión.
4. Si la versión pide permisos nuevos (por ejemplo, `read_customers`), acéptalos en tu tienda. Al aceptar, Shopify te lleva a tu `APP_URL`, que muestra «QuickPay para Shopify — Instalada».
5. En tu admin, ve a **Configuración › Pago › Personalizar**. Con el selector de página de arriba elige **Agradecimiento** y, en **Principal**, usa **Agregar bloque › Paga con QuickPay**. Haz lo mismo en **Estado del pedido**. Guarda. En el editor el bloque dice «Preparando tu pago»: el pedido de ejemplo no existe, es normal.

## 5. Registra el webhook de QuickPay

1. En tu portal de QuickPay, ve a **Integraciones › Webhooks › Agregar URL**.
2. Dirección: `https://<tu APP_URL>/webhooks/quickpay`. Evento: `link.pagado`.
3. Copia el **secreto** (se muestra una sola vez) en `QUICKPAY_WEBHOOK_SECRET` y reinicia la app.

## 6. El correo de confirmación

El correo de confirmación de pedido sale apenas se crea el pedido, antes de que exista el enlace. Por eso el enlace no va en el correo: tu cliente lo encuentra en la página de estado de su pedido.

Para llevarlo ahí desde el correo, agrega este aviso en **Configuración › Notificaciones › Confirmación del pedido**:

```liquid
{% for t in transactions %}
  {% if t.gateway_display_name == 'Paga con QuickPay' %}
    <p>Tu pedido está pendiente de pago. Ábrelo y pulsa «Pagar con QuickPay»: {{ order_status_url }}</p>
    {% break %}
  {% endif %}
{% endfor %}
```

Comprueba con un pedido de prueba que el aviso aparece: el nombre que Shopify le da al método en `gateway_display_name` puede variar.

## 7. Prueba sin mover dinero

1. Usa una llave `sk_test_`.
2. Haz una compra con "Paga con QuickPay" y finaliza el pedido.
3. En la página de gracias, pulsa **Pagar con QuickPay**. La página de pago dice **"Modo prueba"**: elige cualquier banco, escribe un teléfono y una cédula de ejemplo, y cualquier clave de 8 dígitos para aprobar el pago. Con `11111111` el banco lo rechaza y con `22222222` queda procesando y se confirma solo en unos 30 segundos.
4. Al confirmarse el pago, la página de QuickPay dice «Volviendo a …» y a los 3 segundos lleva a tu cliente a la página de su pedido en Shopify. Si el enlace venció o tu cliente elige **Cancelar y volver** después de un rechazo, también vuelve a su pedido, donde puede volver a pagar.
5. El pedido pasa a **Pagado** en Shopify con la etiqueta `quickpay-pagado-prueba`.

Si tu tienda vende en dólares con `QUICKPAY_MONEDA_MODO=bcv`, el botón muestra el total en bolívares a la tasa BCV del momento y la página de pago muestra el precio en dólares y la tasa debajo del monto.

## Qué verás en tus pedidos

| Etiqueta | Qué pasó |
|---|---|
| `quickpay-pagado` | QuickPay confirmó el pago y el pedido se marcó pagado. |
| `quickpay-pagado-prueba` | Igual, con una llave de prueba: no se movió dinero. |
| `quickpay-revisar` | El monto pagado no coincide con el saldo del pedido. No se marcó pagado: revísalo a mano. |
| `quickpay-pago-duplicado` | Tu cliente pagó dos veces el mismo pedido. Devuelve el excedente. |
| `quickpay-pago-prueba` | Llegó un pago de prueba con la tienda ya en producción. No se marcó pagado. |

Los datos del pago quedan en los metacampos del pedido, en el espacio `quickpay`: `link_id`, `txn_id`, `referencia`, `monto_ves`, `modo` y `confirmado_por`.

## Limitaciones

- **No es una pasarela dentro de la caja.** Tu cliente paga después de finalizar la compra. Para estar dentro de la caja, QuickPay tiene que ser aprobado como socio de pagos de Shopify.
- **Pedidos sin pagar.** El pedido se crea antes del pago y reserva inventario. Si tu cliente nunca paga, cancélalo tú: la app no cancela pedidos.
- **Una tienda por instalación.** Las credenciales client credentials sólo sirven para tiendas de la misma organización que la app. Atender a muchas tiendas con una sola app requiere otra forma de autorización y, para la tienda de apps, la revisión de Shopify.
- **Moneda:** bolívares, o dólares y euros con `bcv`: QuickPay convierte al crear el enlace con la tasa oficial del BCV de ese momento y esa tasa queda fija en el enlace. Si en ese momento QuickPay no tiene una tasa confiable, no se crea el enlace (nunca se cobra con una tasa vieja): la página del pedido muestra «No pudimos cargar tu pago» y el enlace se crea cuando tu cliente vuelve a abrirla con una tasa disponible. Otras monedas sólo con `tasa_fija`.
- **Vuelta a Shopify:** después de pagar, tu cliente vuelve a la página de estado de su pedido. Si Shopify no le da esa dirección a la app (es un dato protegido), vuelve a su pedido en su cuenta de cliente, donde Shopify puede pedirle un código por correo para entrar.
- **Reembolsos:** la app no hace reembolsos.
- **Pedido editado después de crear el enlace:** si cambia el saldo, la página del pedido ofrece un enlace nuevo. Si tu cliente paga el enlace viejo, el pedido queda con la etiqueta `quickpay-revisar`.
- **Registro del pago en Shopify:** se usa "marcar como pagado" por el saldo pendiente. La referencia bancaria queda en los metacampos, no en la transacción.
- **Probado** con pruebas automáticas contra un Shopify y un QuickPay simulados, y de punta a punta en una tienda de desarrollo de Shopify el 7 de diciembre de 2026 con una llave de prueba: compra, botón en la página del pedido, pago de prueba y pedido marcado pagado una sola vez.
