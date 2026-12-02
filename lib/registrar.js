// Registro en el servidor de un envío aceptado por T4:
// envios_trysor + QRs en 'enviado' + PO en 'enviado' con cfm_xf_date, en una transacción.
// Un complemento (la PO ya estaba enviada) no toca la PO: conserva su fecha XF.

const { ZONA_PLANTA, archivoPO, leerJSON, escribirJSON } = require("./comun");

// Lee la extracción y la respuesta, y cuenta los QRs en la BD. No escribe.
async function revisarRegistro(db, poNumber) {
  const paquete = leerJSON(archivoPO(poNumber, ""));
  const resp = leerJSON(archivoPO(poNumber, "_respuesta"));
  if (!resp.ok) throw new Error("La respuesta de T4 no fue exitosa; no hay nada que registrar.");
  if (resp.registrado_at) throw new Error(`Ya se registró el ${resp.registrado_at}.`);
  const { rows: qrs } = await db.query(
    "SELECT id, estado FROM codigos_qr WHERE id = ANY($1::int[])",
    [paquete.qr_ids],
  );
  const yaEnviados = qrs.filter((q) => q.estado === "enviado").length;
  return { poNumber, paquete, resp, encontrados: qrs.length, yaEnviados };
}

// Escribe el registro con su propia transacción. Devuelve { envioId, marcados }.
async function registrarEnvio(pool, r) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: ins } = await client.query(
      // enviado_at llega como ISO en UTC; se guarda en hora de planta, como el resto de ScanFlow.
      `INSERT INTO envios_trysor (po_id, estado, respuesta_api, enviado_at)
       VALUES ($1, 'enviado', $2, ($3::timestamptz AT TIME ZONE '${ZONA_PLANTA}')) RETURNING id`,
      [
        r.paquete.po.id,
        JSON.stringify({
          parcial: true,
          origen: "ScanflowEnvioParcial",
          complemento: !!r.paquete.complemento,
          horas_local: true, // enviado_at/created_at ya en hora de planta (ver corregir-horas.js)
          total_codigos: r.paquete.total_codigos,
          cfm_xf_date: r.resp.cfm_xf_date,
          ya_en_t4: !!r.resp.ya_en_t4,
          nota: r.resp.nota ?? null,
          respuesta: r.resp.respuesta,
        }),
        r.resp.enviado_at,
      ],
    );
    const { rowCount } = await client.query(
      `UPDATE codigos_qr SET estado = 'enviado'
       WHERE id = ANY($1::int[]) AND estado <> 'enviado'`,
      [r.paquete.qr_ids],
    );
    if (!r.paquete.complemento)
      await client.query(
        `UPDATE purchase_orders SET estado = 'enviado', cfm_xf_date = $2 WHERE id = $1`,
        [r.paquete.po.id, r.resp.cfm_xf_date],
      );
    await client.query("COMMIT");

    escribirJSON(archivoPO(r.poNumber, "_respuesta"), {
      ...r.resp,
      registrado_at: new Date().toISOString(),
      envios_trysor_id: ins[0].id,
    });
    return { envioId: ins[0].id, marcados: rowCount };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

module.exports = { revisarRegistro, registrarEnvio };
