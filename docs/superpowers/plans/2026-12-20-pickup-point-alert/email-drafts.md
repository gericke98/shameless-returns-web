# Drafts, not sent (20 Dec 2026)

## 1. To Amphora (Spanish)

**Asunto:** Envíos en punto de recogida: estados y datos que necesitamos

Hola,

Queremos avisar a nuestros clientes cuando un pedido les espera en un punto de recogida, y recordarles el plazo antes de
que vuelva. Con lo que nos llega hoy no podemos hacerlo bien, y hay dos casos que nos preocupan:

1. **CTT Portugal (pedido #314503).** El pedido figura como FULFILLED desde el 4 de diciembre, y Shopify lo marcó
   entregado ese día. En realidad CTT Express lo entregó a CTT Portugal, que lo dejó en un Ponto CTT hasta el 14 de
   diciembre. La clienta no lo recogió y el 15 empezó la devolución. Es decir, el "Entregado" de CTT Express es el
   traspaso a CTT Portugal, no la entrega a la clienta.
2. **SHIPPED_PUDO no se actualiza.** #313865 (GLS, recogido el 11 de dic.) y #313779 (DHL, entregado el 3 de dic.)
   siguen en SHIPPED_PUDO.

¿Nos podéis decir si es posible lo siguiente?
- Que un envío no pase a FULFILLED hasta la entrega final al cliente, y que los envíos en punto de recogida queden en
  SHIPPED_PUDO también para CTT Portugal.
- Que SHIPPED_PUDO pase a entregado o devuelto cuando el cliente recoge o el envío vuelve.
- Recibir los eventos del transportista final con estado codificado, el punto (nombre y dirección) y la fecha límite de
  recogida como campos, por la API o por webhook. Hoy solo nos llegan `carrier_url` y el número.
- Un webhook cuando cambia el estado del envío (por ejemplo `fulfillment_to_shipped` y los de PUDO).

Gracias,
Santi

## 2. To CTT Portugal business support (English)

**Subject:** Tracking data for parcels we ship to Portugal

Hello,

We are an online shop. Our logistics partner sends our orders to Portugal through CTT Express, and CTT delivers them,
often to a Ponto CTT. We would like to tell our customers when a parcel is waiting for them and until which date.

Could you tell us:
- Whether CTT offers a tracking API or webhook for business senders, with coded event states, the pickup point and the
  last pickup date as fields, and what contract it needs.
- Whether automated reads of the public tracking page (appserver.ctt.pt) are allowed for senders. We will not do this
  without your permission.

Thank you,
Santi
