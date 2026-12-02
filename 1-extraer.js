// Paso 1 — RED INTERNA. Solo lee del servidor.
// Saca los QRs escaneados de una PO (aunque haya cartones incompletos o sin QR)
// y deja listo el BusinessData de genpoassociation en salidas/po_<PO>.json
//
//   node 1-extraer.js <po_number>
//
// Para varias POs a la vez (con y sin QR), usa lote.js

const { poolServidor } = require("./lib/comun");
const { analizarPO, imprimirResumen, guardarExtraccion } = require("./lib/extraer");

async function main() {
  const poNumber = process.argv[2];
  if (!poNumber) throw new Error("Uso: node 1-extraer.js <po_number>");

  const pool = poolServidor();
  try {
    const a = await analizarPO(pool, poNumber);
    if (a.error) throw new Error(`PO ${poNumber}: ${a.error}`);

    imprimirResumen(a);
    if (!a.aEnviar.length) {
      console.log("\nNo hay QRs pendientes de enviar. No se generó archivo.");
      if (!a.qrs.length) console.log("La PO no tiene ningún QR: ciérrala con  node 4-cerrar-sin-qr.js " + poNumber + " --fecha=YYYY-MM-DD");
      return;
    }

    const file = guardarExtraccion(a);
    console.log(`\nListo: ${file}`);
    console.log("Siguiente: conéctate a FOAM_GUEST y corre  node 2-enviar.js " + poNumber);
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error("\nERROR:", e.message);
  process.exit(1);
});
