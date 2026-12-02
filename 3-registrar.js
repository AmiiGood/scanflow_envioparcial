// Paso 3 — RED INTERNA. Escribe en el servidor.
// Con una respuesta OK de T4: inserta en envios_trysor, marca los QRs enviados
// y cierra la PO (estado 'enviado', cfm_xf_date = la fecha mandada a T4), como ScanFlow.
//
//   node 3-registrar.js <po_number>              -> muestra qué haría
//   node 3-registrar.js <po_number> --confirmar  -> lo escribe

const { poolServidor } = require("./lib/comun");
const { revisarRegistro, registrarEnvio } = require("./lib/registrar");

async function main() {
  const poNumber = process.argv[2];
  const confirmar = process.argv.includes("--confirmar");
  if (!poNumber) throw new Error("Uso: node 3-registrar.js <po_number> [--confirmar]");

  const pool = poolServidor();
  try {
    const r = await revisarRegistro(pool, poNumber);
    console.log(`PO ${poNumber} (id ${r.paquete.po.id})`);
    console.log(`  QRs en el envío: ${r.paquete.qr_ids.length}  (encontrados ${r.encontrados}, ya marcados enviado ${r.yaEnviados})`);
    console.log("  Se insertará 1 fila en envios_trysor (estado 'enviado', con la respuesta de T4).");
    console.log(`  Se marcarán ${r.encontrados - r.yaEnviados} QRs como 'enviado'.`);
    console.log(`  La PO pasará a 'enviado' con cfm_xf_date ${r.resp.cfm_xf_date}. Los cartones no se tocan.`);

    if (!confirmar) {
      console.log("\nModo revisión: no se escribió nada. Agrega --confirmar para guardarlo.");
      return;
    }

    const { envioId, marcados } = await registrarEnvio(pool, r);
    console.log(`\nRegistrado: envios_trysor.id = ${envioId}, ${marcados} QRs marcados como enviado, PO cerrada.`);
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error("\nERROR:", e.message);
  process.exit(1);
});
