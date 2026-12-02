// RED INTERNA. Escribe en el servidor.
// Liga en ScanFlow los pares de una caja que quedaron sin cartón a un cartón vacío,
// igual que el "split" de embarque (embarqueService.asignarCajaACarton, caja 24 -> cartón 12):
// un escaneo (carton_id, qr) por cada par de la caja que ningún cartón ha tomado, los
// últimos escaneados primero, y el cartón queda 'completo'.
// Si esos QRs ya se mandaron a T4 desde aquí (asignar_/mover_/po_ en salidas), también
// quedan en 'enviado'. La PO no se toca si ya está en 'enviado'.
//
//   node 6-ligar-carton.js --carton=<carton_id> --caja=<codigo_caja> [--codigos=<archivo.txt>]              -> revisa
//   node 6-ligar-carton.js --carton=<carton_id> --caja=<codigo_caja> [--codigos=<archivo.txt>] --confirmar  -> escribe
//
// --codigos: los QRs que se espera ligar; si los que le quedan a la caja no son exactamente
// esos, no se escribe nada.

const fs = require("fs");
const path = require("path");
const { SALIDAS, leerJSON, escribirJSON, poolServidor } = require("./lib/comun");

const args = process.argv.slice(2);
const opcion = (n) => args.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const token = (c) => c.trim().split("/").pop();

// Códigos que T4 aceptó según los registros locales.
function enviadosAT4() {
  const set = new Set();
  for (const f of fs.readdirSync(SALIDAS)) {
    const full = path.join(SALIDAS, f);
    if (/^(mover|asignar)_.*\.json$/.test(f) && !f.endsWith("_codigos.txt")) {
      const j = leerJSON(full);
      if (j.asociado?.ok) (j.codigos || []).forEach((c) => set.add(c));
    } else if (/^po_\d+\.json$/.test(f)) {
      const resp = path.join(SALIDAS, f.replace(".json", "_respuesta.json"));
      if (fs.existsSync(resp) && leerJSON(resp).ok)
        for (const b of leerJSON(full).businessData || []) b.Codes.forEach((c) => set.add(c));
    }
  }
  return set;
}

// Lee todo con la caja y el cartón bloqueados (si bloquear) y devuelve el plan o { error }.
async function revisar(db, cartonId, codigoCaja, esperados, bloquear) {
  const lock = bloquear ? "FOR UPDATE" : "";
  const { rows: cajaRows } = await db.query(
    `SELECT ca.*, s.sku_number FROM cajas ca JOIN skus s ON s.id = ca.sku_id WHERE ca.codigo_caja = $1 ${lock && "FOR UPDATE OF ca"}`,
    [codigoCaja.toUpperCase()],
  );
  const caja = cajaRows[0];
  if (!caja) return { error: `La caja ${codigoCaja} no existe` };

  const { rows: cartonRows } = await db.query(
    `SELECT c.*, po.po_number, po.estado AS po_estado FROM cartones c
       JOIN purchase_orders po ON po.id = c.po_id
      WHERE c.carton_id = $1 ${lock && "FOR UPDATE OF c"}`,
    [cartonId],
  );
  const carton = cartonRows[0];
  if (!carton) return { error: `El cartón ${cartonId} no existe` };

  const { rows: det } = await db.query(
    `SELECT cd.sku_id, cd.cantidad_por_carton, s.sku_number FROM carton_detalles cd
       JOIN skus s ON s.id = cd.sku_id WHERE cd.carton_id = $1`,
    [carton.id],
  );
  const { rows: ocup } = await db.query(
    `SELECT (SELECT COUNT(*) FROM escaneos WHERE carton_id = $1)::int AS escaneos,
            (SELECT COUNT(*) FROM cajas WHERE carton_id = $1)::int AS cajas`,
    [carton.id],
  );
  // Pares de la caja que ningún cartón ha tomado (los últimos escaneados primero, como embarque).
  const { rows: disponibles } = await db.query(
    `SELECT e.codigo_qr_id, q.codigo_qr, q.estado
       FROM escaneos e JOIN codigos_qr q ON q.id = e.codigo_qr_id
      WHERE e.caja_id = $1
        AND NOT EXISTS (SELECT 1 FROM escaneos e2 WHERE e2.codigo_qr_id = e.codigo_qr_id AND e2.carton_id IS NOT NULL)
      ORDER BY e.created_at DESC`,
    [caja.id],
  );
  // Dónde quedaron los demás pares de la caja.
  const { rows: otros } = await db.query(
    `SELECT c.carton_id, po.po_number, COUNT(*)::int AS pares
       FROM escaneos e
       JOIN escaneos e2 ON e2.codigo_qr_id = e.codigo_qr_id AND e2.carton_id IS NOT NULL
       JOIN cartones c ON c.id = e2.carton_id
       JOIN purchase_orders po ON po.id = c.po_id
      WHERE e.caja_id = $1
      GROUP BY c.carton_id, po.po_number`,
    [caja.id],
  );

  const plan = { caja, carton, det: det[0], ocup: ocup[0], disponibles, otros };
  const errores = [];
  if (carton.tipo !== "mono_sku") errores.push(`el cartón es ${carton.tipo}, no mono_sku`);
  if (!det.length) errores.push("el cartón no tiene detalle de SKU");
  else {
    if (det.length > 1) errores.push("el cartón tiene más de un SKU");
    if (det[0].sku_id !== caja.sku_id) errores.push(`SKU distinto: cartón ${det[0].sku_number}, caja ${caja.sku_number}`);
  }
  if (carton.estado === "completo") errores.push("el cartón ya está completo");
  if (ocup[0].escaneos || ocup[0].cajas) errores.push(`el cartón no está vacío (${ocup[0].escaneos} escaneos, ${ocup[0].cajas} cajas)`);
  if (caja.carton_id) errores.push("la caja ya está ligada completa a un cartón (caso 1:1); no se divide");
  if (caja.estado !== "empacada") errores.push(`la caja está '${caja.estado}', no empacada`);
  const n = det[0]?.cantidad_por_carton;
  if (n && disponibles.length < n) errores.push(`a la caja le quedan ${disponibles.length} pares sin cartón y el cartón pide ${n}`);
  if (n && caja.cantidad_pares % n !== 0) errores.push(`la caja (${caja.cantidad_pares}) no se divide exacto en cartones de ${n}`);
  const otrasPOs = otros.filter((o) => o.po_number !== carton.po_number);
  if (otrasPOs.length) errores.push(`pares de la caja ya están en otra PO: ${otrasPOs.map((o) => o.po_number).join(", ")}`);

  plan.aLigar = n ? disponibles.slice(0, n) : [];
  if (esperados) {
    const tomados = plan.aLigar.map((d) => token(d.codigo_qr));
    const sobran = tomados.filter((c) => !esperados.includes(c));
    const faltan = esperados.filter((c) => !tomados.includes(c));
    if (sobran.length || faltan.length)
      errores.push(`los pares a ligar no son los esperados (no esperados: ${sobran.join(", ") || "-"}; faltan: ${faltan.join(", ") || "-"})`);
  }
  if (errores.length) return { ...plan, error: errores.join("; ") };
  return plan;
}

async function main() {
  const cartonId = opcion("carton");
  const codigoCaja = opcion("caja");
  const codigosArg = opcion("codigos");
  const confirmar = args.includes("--confirmar");
  if (!cartonId || !codigoCaja)
    throw new Error("Uso: node 6-ligar-carton.js --carton=<carton_id> --caja=<codigo_caja> [--codigos=<archivo.txt>] [--confirmar]");
  const esperados = codigosArg
    ? [...new Set((fs.existsSync(codigosArg) ? fs.readFileSync(codigosArg, "utf8") : codigosArg).split(/[\s,;]+/).map(token).filter(Boolean))]
    : null;

  const t4 = enviadosAT4();
  const pool = poolServidor();
  try {
    const p = await revisar(pool, cartonId, codigoCaja, esperados, false);
    if (p.caja && p.carton) {
      console.log(`Caja   ${p.caja.codigo_caja}  (${p.caja.sku_number}, ${p.caja.cantidad_pares} pares, ${p.caja.estado})`);
      console.log(`Cartón ${p.carton.carton_id}  PO ${p.carton.po_number} (${p.carton.po_estado}), ${p.carton.tipo}, ${p.det?.sku_number ?? "?"} x ${p.det?.cantidad_por_carton ?? "?"}, ${p.carton.estado}, ${p.ocup.escaneos} escaneos / ${p.ocup.cajas} cajas`);
      for (const o of p.otros) console.log(`  Ya en cartón ${o.carton_id} (PO ${o.po_number}): ${o.pares} pares de esta caja`);
      console.log(`  Pares de la caja sin cartón: ${p.disponibles.length}`);
      for (const d of p.aLigar)
        console.log(`    ${token(d.codigo_qr)}  ${d.estado}${t4.has(token(d.codigo_qr)) ? "  (ya en T4)" : "  (NO enviado a T4 desde aquí)"}`);
    }
    if (p.error) {
      console.log(`\nNO se puede: ${p.error}. No se escribió nada.`);
      process.exitCode = 1;
      return;
    }
    const enT4 = p.aLigar.filter((d) => t4.has(token(d.codigo_qr)));
    console.log(`\nSe agregarán ${p.aLigar.length} escaneos ligados al cartón y el cartón quedará 'completo'.`);
    console.log(`${enT4.length} QRs pasarán a 'enviado' (los que T4 ya tiene). La PO ${p.carton.po_estado === "enviado" ? "sigue en 'enviado'" : "se recalcula como en embarque"}.`);
    if (!confirmar) {
      console.log("Modo revisión: no se escribió nada. Agrega --confirmar para guardarlo.");
      return;
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const r = await revisar(client, cartonId, codigoCaja, esperados, true);
      if (r.error) throw new Error(`${r.error} (cambió desde la revisión; no se escribió nada)`);
      for (const d of r.aLigar)
        await client.query("INSERT INTO escaneos (carton_id, codigo_qr_id, created_by) VALUES ($1, $2, $3)", [
          r.carton.id,
          d.codigo_qr_id,
          r.caja.created_by,
        ]);
      await client.query("UPDATE cartones SET estado = 'completo' WHERE id = $1", [r.carton.id]);
      const ids = r.aLigar.filter((d) => t4.has(token(d.codigo_qr))).map((d) => d.codigo_qr_id);
      if (ids.length) await client.query("UPDATE codigos_qr SET estado = 'enviado' WHERE id = ANY($1::int[])", [ids]);
      // Igual que actualizarEstadoPO: no toca POs en 'enviado' o 'cancelado'.
      if (!["enviado", "cancelado"].includes(r.carton.po_estado)) {
        await client.query(
          `UPDATE purchase_orders po SET estado = CASE
              WHEN (SELECT COUNT(*) FROM cartones WHERE po_id = po.id) = (SELECT COUNT(*) FROM cartones WHERE po_id = po.id AND estado = 'completo') THEN 'completo'
              ELSE 'en_proceso' END
            WHERE po.id = $1`,
          [r.carton.po_id],
        );
      }
      await client.query("COMMIT");
      const sello = new Date().toISOString().replace(/[:.]/g, "-");
      const file = path.join(SALIDAS, `ligar_${cartonId}_${sello}.json`);
      escribirJSON(file, {
        ligado_at: new Date().toISOString(),
        carton: cartonId,
        po: r.carton.po_number,
        caja: r.caja.codigo_caja,
        carton_estado_anterior: r.carton.estado,
        codigos: r.aLigar.map((d) => ({ qr_id: d.codigo_qr_id, token: token(d.codigo_qr), estado_anterior: d.estado })),
      });
      console.log(`\nListo: ${r.aLigar.length} pares ligados al cartón ${cartonId}, cartón completo. Registro en ${path.basename(file)}`);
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
