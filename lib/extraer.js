// Lectura de una PO en el servidor y armado del BusinessData de genpoassociation.
// Solo lee de la BD; guardarExtraccion escribe el archivo local salidas/po_<PO>.json

const fs = require("fs");
const { archivoPO, leerJSON, escribirJSON } = require("./comun");

// Igual que scanFlowBackend/src/services/t4ApiService.js
const T4_CONSTANTS = {
  Brand: "Crocs",
  ShipToId: "2026",
  FacilitySite: "0000100315",
  ProductCategory: "Footwear",
  Gender: "Unisex",
};

// QRs escaneados en la PO, por caja o directo al cartón (misma lógica que enviarPOaT4)
const QRS_DE_LA_PO = `
  SELECT e.codigo_qr_id, c.id AS carton_pk FROM escaneos e
  JOIN cajas ca ON ca.id = e.caja_id
  JOIN cartones c ON c.id = ca.carton_id
  WHERE c.po_id = $1
  UNION
  SELECT e.codigo_qr_id, c.id AS carton_pk FROM escaneos e
  JOIN cartones c ON c.id = e.carton_id
  WHERE c.po_id = $1`;

// Un envío exitoso que no se registró bloquea volver a extraer la PO.
function envioSinRegistrar(poNumber) {
  const f = archivoPO(poNumber, "_respuesta");
  if (!fs.existsSync(f)) return false;
  const r = leerJSON(f);
  return r.ok && !r.registrado_at;
}

// POs ya enviadas que tienen QRs sin mandar a T4: se escanearon después de
// enviarlas o de cerrarlas sin QR. Son las candidatas al complemento.
const POS_CON_PENDIENTES = `
  WITH en_po AS (
    SELECT c.po_id, e.codigo_qr_id FROM escaneos e JOIN cartones c ON c.id = e.carton_id
    UNION
    SELECT c.po_id, e.codigo_qr_id FROM escaneos e JOIN cajas ca ON ca.id = e.caja_id
      JOIN cartones c ON c.id = ca.carton_id
  )
  SELECT po.po_number, to_char(po.cfm_xf_date, 'YYYY-MM-DD') AS cfm_xf_date, COUNT(*)::int AS pendientes
    FROM en_po
    JOIN purchase_orders po ON po.id = en_po.po_id
    JOIN codigos_qr q ON q.id = en_po.codigo_qr_id
   WHERE po.estado = 'enviado' AND q.estado <> 'enviado'
   GROUP BY po.po_number, po.cfm_xf_date
   ORDER BY po.cfm_xf_date, po.po_number`;

// Devuelve { poNumber, error } si la PO no se puede procesar,
// o { poNumber, po, cartones, qrs, yaEnviados, sinSku, aEnviar, businessData }.
// complemento: la PO ya se envió y solo se mandan los QRs que faltan, con su
// fecha XF original.
async function analizarPO(db, poNumber, { complemento = false } = {}) {
  if (envioSinRegistrar(poNumber))
    return { poNumber, error: "tiene un envío exitoso sin registrar; regístralo primero" };

  const { rows: poRows } = await db.query(
    // cliente por to_jsonb: así funciona aunque el servidor aún no tenga la columna
    `SELECT id, po_number, estado, cantidad_pares, cantidad_cartones,
            to_char(cfm_xf_date, 'YYYY-MM-DD') AS cfm_xf_date,
            to_jsonb(purchase_orders) ->> 'cliente' AS cliente
     FROM purchase_orders WHERE po_number = $1`,
    [poNumber],
  );
  const po = poRows[0];
  if (!po) return { poNumber, error: "no existe en el servidor" };
  if (complemento) {
    if (po.estado !== "enviado")
      return { poNumber, po, error: `está en '${po.estado}': el complemento es solo para POs ya enviadas` };
    if (!po.cfm_xf_date) return { poNumber, po, error: "está enviada pero no tiene fecha XF" };
  } else if (po.estado === "enviado" || po.estado === "cancelado")
    return { poNumber, po, error: `ya está en '${po.estado}'` };

  const { rows: cartones } = await db.query(
    `SELECT c.id, c.carton_id, c.tipo, c.estado,
            COALESCE(SUM(cd.cantidad_por_carton), 0)::int AS pares_esperados,
            (SELECT COUNT(DISTINCT q.codigo_qr_id) FROM (${QRS_DE_LA_PO}) q
              WHERE q.carton_pk = c.id)::int AS qrs_escaneados
     FROM cartones c
     LEFT JOIN carton_detalles cd ON cd.carton_id = c.id
     WHERE c.po_id = $1
     GROUP BY c.id
     ORDER BY c.carton_id`,
    [po.id],
  );

  const { rows: qrs } = await db.query(
    `SELECT cq.id, cq.codigo_qr, cq.estado, cq.upc,
            s.id AS sku_id, s.sku_number, s.style_no, s.style_name,
            s.color, s.color_name, s.size
     FROM codigos_qr cq
     LEFT JOIN skus s ON s.id = cq.sku_id
     WHERE cq.id IN (SELECT codigo_qr_id FROM (${QRS_DE_LA_PO}) q)
     ORDER BY s.sku_number, cq.codigo_qr`,
    [po.id],
  );

  const yaEnviados = qrs.filter((q) => q.estado === "enviado");
  const sinSku = qrs.filter((q) => q.estado !== "enviado" && !q.sku_id);
  const aEnviar = qrs.filter((q) => q.estado !== "enviado" && q.sku_id);

  const porSku = new Map();
  for (const q of aEnviar) {
    if (!porSku.has(q.sku_id)) porSku.set(q.sku_id, { sku: q, codes: [] });
    porSku.get(q.sku_id).codes.push(q.codigo_qr);
  }

  // CfmXfDate se pone al momento de enviar (paso 2), igual que ScanFlow.
  const businessData = [...porSku.values()].map(({ sku, codes }) => ({
    PoNo: po.po_number,
    // El cliente de la PO (columna Cliente del Excel de POs); sin cliente, "Crocs"
    Brand: po.cliente?.trim() || T4_CONSTANTS.Brand,
    ShipToId: T4_CONSTANTS.ShipToId,
    StyleNo: sku.style_no,
    StyleName: sku.style_name,
    Color: sku.color,
    SkuNumber: sku.sku_number,
    ColorName: sku.color_name,
    Size: sku.size,
    Quantity: codes.length,
    FacilitySite: T4_CONSTANTS.FacilitySite,
    ProductCategory: T4_CONSTANTS.ProductCategory,
    Gender: T4_CONSTANTS.Gender,
    CfmXfDate: null,
    Codes: codes.map((c) => c.split("/").pop()),
  }));

  return { poNumber, po, cartones, qrs, yaEnviados, sinSku, aEnviar, businessData, complemento };
}

function cartonesIncompletos(a) {
  return a.cartones.filter((c) => c.qrs_escaneados > 0 && c.qrs_escaneados !== c.pares_esperados);
}

function imprimirResumen(a) {
  const { po, cartones, qrs, yaEnviados, sinSku, aEnviar, businessData } = a;
  console.log(`\nPO ${po.po_number}  (estado: ${po.estado}, ${po.cantidad_cartones} cartones / ${po.cantidad_pares} pares)\n`);
  const conQR = cartones.filter((c) => c.qrs_escaneados > 0);
  console.log(`Cartones con QR: ${conQR.length}   sin QR: ${cartones.length - conQR.length}`);
  for (const c of conQR) {
    const marca = c.qrs_escaneados === c.pares_esperados ? "" : "  <- incompleto";
    console.log(
      `  ${c.carton_id.padEnd(28)} ${c.tipo.padEnd(9)} ${c.estado.padEnd(11)} ` +
        `${String(c.qrs_escaneados).padStart(4)} / ${String(c.pares_esperados).padEnd(4)} ${marca}`,
    );
  }
  console.log(`\nQRs escaneados en la PO: ${qrs.length}`);
  console.log(`  ya enviados antes (se omiten): ${yaEnviados.length}`);
  console.log(`  sin SKU (se omiten, revisar):   ${sinSku.length}`);
  console.log(`  a enviar ahora:                 ${aEnviar.length}\n`);
  console.log("Por SKU:");
  for (const b of businessData) {
    console.log(`  ${String(b.SkuNumber).padEnd(16)} ${String(b.StyleNo).padEnd(10)} talla ${String(b.Size).padEnd(6)} ${b.Quantity}`);
  }
  if (sinSku.length) {
    console.log("\nUPCs sin SKU:", [...new Set(sinSku.map((q) => q.upc))].join(", "));
  }
}

// Archiva la extracción y la respuesta anteriores de la PO (si las hay) y escribe la nueva.
function guardarExtraccion(a) {
  const file = archivoPO(a.po.po_number, "");
  const prevResp = archivoPO(a.po.po_number, "_respuesta");
  const sello = new Date().toISOString().replace(/[:.]/g, "-");
  for (const f of [file, prevResp]) {
    if (fs.existsSync(f)) fs.renameSync(f, f.replace(/\.json$/, `.${sello}.json`));
  }
  escribirJSON(file, {
    extraido_at: new Date().toISOString(),
    po: { id: a.po.id, po_number: a.po.po_number, estado: a.po.estado, cfm_xf_date: a.po.cfm_xf_date },
    complemento: !!a.complemento,
    cartones: a.cartones.map((c) => ({ carton_id: c.carton_id, estado: c.estado, qrs: c.qrs_escaneados, pares: c.pares_esperados })),
    qr_ids: a.aEnviar.map((q) => q.id),
    total_codigos: a.aEnviar.length,
    businessData: a.businessData,
  });
  return file;
}

module.exports = { QRS_DE_LA_PO, POS_CON_PENDIENTES, analizarPO, cartonesIncompletos, imprimirResumen, guardarExtraccion };
