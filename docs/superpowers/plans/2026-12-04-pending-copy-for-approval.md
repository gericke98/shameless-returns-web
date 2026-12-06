# Customer and Amphora copy: APPROVED by Santi 2026-12-05 ("ok to all")

Decisions: (1) 3b drops the markdown asterisks (plain text); (2) 1c replaces the 'programada' email on normal collections. Applied on feat/change-method; see the copy commit after 839fcf2.

<!-- original page below -->
# (feat/change-method @ 15d05f6)

Every text below is marked `PENDING SANTI: copy not approved` in the source, and a test checks for that marker.
Approving the copy is a cutover gate. Reply per item with OK or the new wording; the marker is removed when the wording is final.

Facts checked against the code at 15d05f6:
- The pay link really expires after 24 hours (`PAY_LINK_LIFETIME_SECONDS`, lib/methodChange/payment.ts:56).
- "No necesitas imprimir nada" is the same promise the live collection emails already make (lib/emails.ts:178/180).
- Dates are written out in the customer's language, e.g. "jueves, 10 de diciembre" / "Thursday 10 December".

## 1. Emails (lib/emails.ts, ES and EN; same logo shell, greeting and sign-off as today's emails)

**1a. Pay link** (only sent when the collection costs more than we owe, so the extra cannot be deducted)
- Subject: "Completa el pago para que recojamos tu devolución"
- Body: "Como nos pediste, vamos a cambiar tu devolución para que un mensajero la recoja en tu dirección el **{fecha}** en lugar de enviarla tú. La recogida tiene un coste adicional de **{importe}**."
- Button: "Pagar y confirmar la recogida"
- Note: "El enlace caduca en 24 horas. Hasta que no completes el pago no cambiamos nada: si no lo haces, tu devolución sigue igual y puedes enviarla tú como hasta ahora."

**1b. "We're arranging it"** (change of method only: Amphora approved, the date is not confirmed yet)
- Subject: "Estamos organizando la recogida de tu devolución"
- Body: "Hemos cambiado tu devolución a **recogida a domicilio**: ya no tienes que enviarla tú. Hemos pedido al almacén que la recojan el **{fecha}**."
- Then: "Te escribiremos de nuevo en cuanto el almacén nos confirme el día. Mientras tanto, no envíes el paquete por tu cuenta."

**1c. "Your collection is confirmed"** (EVERY Amphora collection, normal or changed, and only after someone has read the date from Amphora's ticket reply)
- Subject: "Tu recogida está confirmada"
- Body: "El almacén nos ha confirmado la recogida de tu devolución para el **{fecha}**. El mensajero pasará por tu dirección — no necesitas imprimir nada."
- Optional lines: the tracking number (once Amphora has assigned one) and the exchange sentence the current email already uses.
- Close: "Ten el/los artículo(s) empaquetado(s) y listo(s) para la recogida."
- ⚠️ This **replaces** today's "recogida programada" email on the normal lane. Customers no longer get a date before Amphora has confirmed it.

The English versions are direct translations (same file, `METHOD_CHANGE_COPY.en`).

## 2. Return page status lines (lib/i18n/es.ts / en.ts, `success.*`)

- `collectionRequested` (normal lane, waiting for Amphora): "Estamos organizando la recogida de tu paquete con el almacén. Te escribiremos con la fecha en cuanto nos la confirmen."
- `collectionArranging` (change of method): "Hemos cambiado tu devolución a recogida a domicilio y estamos organizándola para el {date}. Te escribiremos en cuanto el almacén confirme el día. No envíes el paquete por tu cuenta."
- `collectionBookedFor`: "Tu recogida está confirmada para el {date}. El mensajero pasará por tu dirección; no necesitas imprimir nada."

## 3. Our message on Amphora's ticket (lib/lifecycle/providers/amphoraPickup.ts, Spanish only, read by Amphora's team)

**3a. Normal collection** (auto-approved return; Amphora picks the date):
> Buenos días,
>
> La devolución {RET id} (pedido {SHP id}) está aprobada con recogida en la dirección del cliente, que organizáis vosotros.
>
> ¿Nos confirmáis por escrito en este ticket la fecha de recogida que habéis reservado, por favor? No avisamos al cliente hasta tenerla.
>
> Gracias.

**3b. Change of method** (the customer chose the date):
> Buenos días,
>
> Hemos aprobado por API la devolución {RET id} (pedido {SHP id}) sin datos de transportista: la recogida en la dirección del cliente la organizáis vosotros.
>
> El cliente pide la recogida para el \*\*{jueves, 10 de diciembre de 2026} (2026-12-10)\*\*.
>
> Confirmadnos por escrito en este ticket la fecha de recogida, por favor, antes de que avisemos al cliente. Si ese día no fuera posible, decidnos la primera fecha que sí lo sea.
>
> Gracias.

## Questions for Santi

1. **3b uses markdown `**…**`.** We don't know whether Amphora's ticket view renders markdown. If it doesn't, their team sees literal asterisks. Recommendation: drop the asterisks (plain text).
2. **1c retires the "programada" email** on the normal lane. Confirm this is intended: it follows from "Ticket + confirm" (2026-12-04).
3. **Sign-off and contact line** are copied from the current emails. No change proposed.
