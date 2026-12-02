// RED INTERNA. Escribe en el servidor. Se corre una vez.
// Hasta el 2026-11-19 estos scripts se conectaban a la BD en GMT, así que lo que insertaron
// quedó con hora UTC (6 h adelante) mientras ScanFlow guarda hora de planta:
//   - envios_trysor de este proyecto (respuesta_api.origen = 'ScanflowEnvioParcial'):
//     enviado_at y created_at
//   - los escaneos que agregó 6-ligar-carton.js (según salidas/ligar_*.json): created_at
// Los pasa a hora de planta y los marca para no corregirlos dos veces.
//
//   node corregir-horas.js              -> muestra qué haría
//   node corregir-horas.js --confirmar  -> lo escribe (una sola transacción)

const fs = require("fs");
const path = require("path");
const { SALIDAS, ZONA_PLANTA, leerJSON, escribirJSON, poolServidor } = require("./lib/comun");

const A_LOCAL = (col) => `((${col} AT TIME ZONE 'UTC') AT TIME ZONE '${ZONA_PLANTA}')`;

const ENVIOS = `
  SELECT e.id, po.po_number,
         to_char(e.enviado_at, 'YYYY-MM-DD HH24:MI:SS') AS antes,
         to_char(${A_LOCAL("e.enviado_at")}, 'YYYY-MM-DD HH24:MI:SS') AS despues
    FROM envios_trysor e JOIN purchase_orders po ON po.id = e.po_id
   WHERE e.respuesta_api->>'origen' = 'ScanflowEnvioParcial'
     AND NOT (e.respuesta_api ? 'horas_local')
   ORDER BY e.id`;

function ligadosPendientes() {
  return fs
    .readdirSync(SALIDAS)
    .filter((f) => /^ligar_.*\.json$/.test(f))
    .map((f) => ({ f, j: leerJSON(path.join(SALIDAS, f)) }))
    .filter((x) => !x.j.horas_corregidas_at);
}

const ESCANEOS = `
  SELECT e.id, to_char(e.created_at, 'YYYY-MM-DD HH24:MI:SS') AS antes,
         to_char(${A_LOCAL("e.created_at")}, 'YYYY-MM-DD HH24:MI:SS') AS despues
    FROM escaneos e JOIN cartones c ON c.id = e.carton_id
   WHERE c.carton_id = $1 AND e.codigo_qr_id = ANY($2::int[])
   ORDER BY e.id`;

async function main() {
  const confirmar = process.argv.includes("--confirmar");
  const pool = poolServidor();
  try {
    const { rows: envios } = await pool.query(ENVIOS);
    console.log(`envios_trysor por corregir: ${envios.length}`);
    for (const e of envios.slice(0, 5)) console.log(`  id ${e.id} PO ${e.po_number}: ${e.antes} -> ${e.despues}`);
    if (envios.length > 5) console.log(`  ... y ${envios.length - 5} más`);

    const ligados = [];
    for (const x of ligadosPendientes()) {
      const { rows } = await pool.query(ESCANEOS, [x.j.carton, x.j.codigos.map((c) => c.qr_id)]);
      ligados.push({ ...x, rows });
      console.log(`\nEscaneos ligados al cartón ${x.j.carton} (${x.f}): ${rows.length}`);
      if (rows[0]) console.log(`  ${rows[0].antes} -> ${rows[0].despues}${rows.length > 1 ? `  (y ${rows.length - 1} más)` : ""}`);
    }

    const total = envios.length + ligados.reduce((s, l) => s + l.rows.length, 0);
    if (!total) {
      console.log("\nNo hay nada que corregir.");
      return;
    }
    if (!confirmar) {
      console.log("\nModo revisión: no se escribió nada. Agrega --confirmar para guardarlo.");
      return;
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rowCount: nEnvios } = await client.query(
        `UPDATE envios_trysor
            SET enviado_at = ${A_LOCAL("enviado_at")},
                created_at = ${A_LOCAL("created_at")},
                respuesta_api = respuesta_api || '{"horas_local": true}'::jsonb
          WHERE id = ANY($1::int[]) AND NOT (respuesta_api ? 'horas_local')`,
        [envios.map((e) => e.id)],
      );
      let nEsc = 0;
      for (const l of ligados) {
        const { rowCount } = await client.query(
          `UPDATE escaneos SET created_at = ${A_LOCAL("created_at")} WHERE id = ANY($1::int[])`,
          [l.rows.map((r) => r.id)],
        );
        nEsc += rowCount;
      }
      await client.query("COMMIT");
      // Se marca después del COMMIT: si algo falla antes, nada quedó a medias.
      for (const l of ligados)
        escribirJSON(path.join(SALIDAS, l.f), { ...l.j, horas_corregidas_at: new Date().toISOString() });
      console.log(`\nListo: ${nEnvios} envíos y ${nEsc} escaneos pasados a hora de planta.`);
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error("\nERROR:", e.message);
  process.exit(1);
});
