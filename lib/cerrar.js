// Cierre de POs embarcadas sin ningún QR: 'enviado' + cfm_xf_date, sin tocar envios_trysor.

const path = require("path");
const { SALIDAS, escribirJSON } = require("./comun");
const { QRS_DE_LA_PO } = require("./extraer");

// Devuelve { poNumber, error } si no se puede cerrar, o { poNumber, po, qrs, cartones }.
async function revisarCierre(db, poNumber, bloquear) {
  const { rows } = await db.query(
    `SELECT id, po_number, estado, cantidad_pares, cantidad_cartones,
            to_char(cfm_xf_date, 'YYYY-MM-DD') AS cfm_xf_date
     FROM purchase_orders WHERE po_number = $1 ${bloquear ? "FOR UPDATE" : ""}`,
    [poNumber],
  );
  const po = rows[0];
  if (!po) return { poNumber, error: "no existe en el servidor" };
  if (po.estado === "enviado" || po.estado === "cancelado")
    return { poNumber, po, error: `ya está en '${po.estado}'` };

  const { rows: q } = await db.query(
    `SELECT COUNT(DISTINCT codigo_qr_id)::int AS n FROM (${QRS_DE_LA_PO}) x`,
    [po.id],
  );
  const { rows: c } = await db.query(
    `SELECT COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE estado = 'completo')::int AS completos,
            (SELECT COUNT(*) FROM cajas ca JOIN cartones c2 ON c2.id = ca.carton_id
              WHERE c2.po_id = $1)::int AS cajas
     FROM cartones WHERE po_id = $1`,
    [po.id],
  );
  const info = { poNumber, po, qrs: q[0].n, cartones: c[0] };
  if (info.qrs > 0) return { ...info, error: `tiene ${info.qrs} QRs; va por el flujo de envío` };
  return info;
}

// Cierra las POs [{ poNumber, fecha }] en UNA transacción, revisando cada una con la PO bloqueada.
//   todoONada = true  -> si alguna cambió desde la revisión, no se cierra ninguna (lanza error)
//   todoONada = false -> la que cambió se salta y se reporta; las demás se cierran
// Guarda el estado anterior de cada PO en salidas/cerradas_sin_qr_<sello>.json
async function cerrarPOs(pool, lista, { todoONada }) {
  const client = await pool.connect();
  const cerradas = [];
  const saltadas = [];
  try {
    await client.query("BEGIN");
    for (const { poNumber, fecha } of lista) {
      const r = await revisarCierre(client, poNumber, true);
      if (r.error) {
        if (todoONada) throw new Error(`${poNumber}: ${r.error} (cambió desde la revisión; no se escribió nada)`);
        saltadas.push({ poNumber, error: r.error });
        continue;
      }
      await client.query(
        `UPDATE purchase_orders SET estado = 'enviado', cfm_xf_date = $2 WHERE id = $1`,
        [r.po.id, fecha],
      );
      cerradas.push({
        po_number: poNumber,
        id: r.po.id,
        cfm_xf_date: fecha,
        estado_anterior: r.po.estado,
        cfm_xf_date_anterior: r.po.cfm_xf_date,
      });
    }
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }

  let registro = null;
  if (cerradas.length) {
    const sello = new Date().toISOString().replace(/[:.]/g, "-");
    registro = path.join(SALIDAS, `cerradas_sin_qr_${sello}.json`);
    escribirJSON(registro, { cerrado_at: new Date().toISOString(), pos: cerradas });
  }
  return { cerradas, saltadas, registro };
}

module.exports = { revisarCierre, cerrarPOs };
