# ScanFlow — envío parcial de POs a T4

Para POs con cajas con QR y cajas sin QR. ScanFlow no deja enviarlas porque hay
cartones sin completar, y el servidor tampoco llega a T4 (el firewall lo bloquea).
Aquí se manda solo lo escaneado, alternando de red: la BD solo se alcanza desde la
red interna y T4 solo desde FOAM_GUEST.

Para saber qué pasos se pueden hacer desde la red en la que estás: `node probar-red.js`
(no manda nada a T4). Desde el 2026-10-15, la red de empleados ya llega a T4 y a la BD.

## Varias POs a la vez (lo normal)

`lote.js` clasifica cada PO y la manda por su camino:

- **sin ningún QR** → se cierra en ScanFlow (`enviado` + `cfm_xf_date`), sin mandar nada a T4
- **con QRs** → se extrae, se envía a T4 y se registra
- **no se puede** (no existe, ya está en `enviado`/`cancelado`, solo tiene QRs sin SKU, envío
  sin registrar) → queda fuera del lote con el motivo; no frena a las demás

| Momento | Red | Comando |
|---|---|---|
| 1 | interna | `node lote.js preparar <po> <po> <po>=2026-10-13 ... --fecha=YYYY-MM-DD --confirmar` |
| 2 | FOAM_GUEST | `node lote.js enviar --enviar` |
| 3 | interna | `node lote.js registrar --confirmar` |
| cuando sea | cualquiera | `node lote.js estado` |

- `--fecha` es la fecha de embarque de todas; una PO que salió otro día va como `<po>=YYYY-MM-DD`.
- Sin `--confirmar` / `--enviar`, cada comando solo muestra lo que haría.
- `preparar --confirmar` cierra de inmediato las POs sin QR y extrae las demás.
- Si T4 rechaza alguna, las aceptadas se registran igual; vuelve a correr `enviar --enviar`
  y solo reintenta las rechazadas.
- `enviar`, `registrar` y `estado` usan el lote más reciente (`salidas/lote_<fecha>.json`);
  otro con `--lote=<archivo>`.

## Complemento: pares escaneados después de enviar

El lote manda lo que está escaneado en ese momento. Si Embarque sigue escaneando en la PO
después (o la PO se cerró sin QR y luego le escanearon pares), esos códigos quedan en ScanFlow
pero no en T4, y el escáner de Trysor no los reconoce. ScanFlow los marca en Purchase Orders
("N sin mandar a Trysor", filtro «sin mandar a Trysor»). El 2026-11-20 había 14,348 en 30 POs.

| Momento | Red | Comando |
|---|---|---|
| 1 | interna | `node lote.js complemento [<po> ...] --confirmar` |
| 2 | la que llegue a T4 | `node lote.js enviar --enviar` |
| 3 | interna | `node lote.js registrar --confirmar` |

- Sin POs, toma todas las enviadas que tienen QRs sin mandar.
- Solo manda los códigos que faltan, con la **fecha XF original** de cada PO.
- Al registrar, los QRs pasan a `enviado` y queda una fila en `envios_trysor` con
  `complemento: true`. La PO no cambia: sigue enviada con su fecha.
- Sin `--confirmar` solo muestra lo que haría. Se puede correr cada que haga falta: si no hay
  nada pendiente, no hace nada.

## Una sola PO

| Paso | Red | Qué hace |
|---|---|---|
| `node 1-extraer.js <PO>` | interna | Lee del servidor los QRs escaneados que no se han enviado → `salidas/po_<PO>.json` |
| `node 2-enviar.js <PO> --enviar [--fecha=YYYY-MM-DD]` | FOAM_GUEST | Manda `genpoassociation` a T4 → `salidas/po_<PO>_respuesta.json` |
| `node 3-registrar.js <PO> --confirmar` | interna | Inserta en `envios_trysor`, marca esos QRs como `enviado` y cierra la PO |
| `node 4-cerrar-sin-qr.js <po> [<po> ...] --fecha=YYYY-MM-DD --confirmar` | interna | Cierra POs embarcadas sin ningún QR; si una no se puede, no cierra ninguna |

## Códigos enviados en la PO equivocada

Cuando una caja se mandó a T4 en una PO pero físicamente salió en otra:

```
node 5-mover-codigos.js --de=<PO origen> --a=<PO destino> --codigos=<archivo.txt> [--fecha=YYYY-MM-DD] --enviar
```

Hace `cancelpoassociation` de esos códigos y luego `genpoassociation` a la PO destino con
los datos de SKU del envío original. Solo habla con T4: en ScanFlow los códigos siguen en
la PO origen. El archivo lleva un código por línea (URL completa o token). Si la cancelación
sale y la asociación falla, el mismo comando reintenta solo la asociación. El avance queda en
`salidas/mover_<origen>_a_<destino>.json`.

Si los códigos **no se enviaron en ninguna PO** (p. ej. la mitad de una caja de 24 cuyo segundo
cartón no se escaneó en embarque), se asignan sin cancelar nada:

```
node 5-mover-codigos.js --a=<PO destino> --sku=<SKU> --codigos=<archivo.txt> [--fecha=YYYY-MM-DD] --enviar
```

Se niega si algún código ya aparece en un envío nuestro (T4 rechazaría todo); los datos del SKU
salen de un envío anterior y la fecha, del envío de la PO destino.

## Ligar en ScanFlow los pares de una caja que quedaron sin cartón

Cuando de una caja de 24 solo se escaneó un cartón en embarque, el resto se liga a su cartón
igual que lo haría embarque (escaneo por par + cartón `completo`):

```
node 6-ligar-carton.js --carton=<carton_id> --caja=<codigo_caja> --codigos=<archivo.txt> [--confirmar]
```

Revisa que el cartón esté vacío, sea del mismo SKU y de la misma PO que el resto de la caja, y
que los pares sin cartón sean exactamente los de `--codigos`. Los QRs que ya están en T4 quedan
en `enviado`. Registro en `salidas/ligar_<cartón>_<fecha>.json`.

## Notas

- Cada PO se manda completa el mismo día y una sola vez. Al registrar o cerrar, la PO queda
  en `enviado` con `cfm_xf_date` = la fecha de embarque (igual que ScanFlow), y ya no se
  vuelve a extraer.
- Una PO cerrada sin QR no tiene ningún envío en `envios_trysor`; así se distingue de una
  enviada a T4. Su estado anterior queda en `salidas/cerradas_sin_qr_<fecha>.json`.
- En `2-enviar.js`, `CfmXfDate` es la fecha de hoy si no se pasa `--fecha`; en `lote.js`
  la fecha es obligatoria.
- Horas: ScanFlow guarda sus TIMESTAMP en hora de planta aunque la sesión de la BD sea GMT.
  Desde el 2026-11-19 los scripts se conectan con `timezone=America/Mexico_City`; lo que
  insertaron antes quedó 6 h adelante y se corrige una vez con `node corregir-horas.js --confirmar`.
- Credenciales en `.env` (BD del servidor `SRV_DB_*` + `T4_*`), ignorado por git.
- La lógica vive en `lib/` (extraer, enviar, registrar, cerrar); los scripts solo la llaman.
