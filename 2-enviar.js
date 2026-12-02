// Paso 2 — RED DE INVITADOS (FOAM_GUEST). No toca la BD.
// Lee salidas/po_<PO>.json, firma y manda genpoassociation a T4.
// Guarda la respuesta en salidas/po_<PO>_respuesta.json
//
//   node 2-enviar.js <po_number>            -> muestra qué se va a mandar, no envía
//   node 2-enviar.js <po_number> --enviar   -> envía de verdad
//   --fecha=YYYY-MM-DD                      -> CfmXfDate (por defecto hoy, como ScanFlow)

const { fechaHoy, prepararEnvio, mandarAT4 } = require("./lib/enviar");

async function main() {
  const poNumber = process.argv[2];
  const enviar = process.argv.includes("--enviar");
  const fechaArg = process.argv.find((a) => a.startsWith("--fecha="));
  if (!poNumber) throw new Error("Uso: node 2-enviar.js <po_number> [--enviar] [--fecha=YYYY-MM-DD]");

  const envio = prepararEnvio(poNumber, fechaArg ? fechaArg.split("=")[1] : fechaHoy());
  console.log(`PO ${envio.paquete.po.po_number}: ${envio.paquete.total_codigos} códigos en ${envio.businessDataObj.length} SKUs, CfmXfDate ${envio.fecha}`);
  console.log(`Extraído: ${envio.paquete.extraido_at}`);
  if (!enviar) {
    console.log("\nModo revisión: no se envió nada. Agrega --enviar para mandarlo a T4.");
    return;
  }

  console.log(`\nEnviando a ${process.env.T4_API_URL} ...`);
  const r = await mandarAT4(envio);
  console.log(`HTTP ${r.status ?? "-"}  ${r.error ? "error de red: " + r.error : ""}`);
  console.log("Respuesta:", JSON.stringify(r.data)?.substring(0, 500));
  if (r.nota) console.log("Nota:", r.nota);
  console.log(`\nGuardado en ${envio.respFile}`);
  if (r.ok) console.log("OK. Regresa a la red interna y corre  node 3-registrar.js " + poNumber);
  else {
    console.log("T4 NO aceptó el envío. No registres nada; revisa la respuesta.");
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error("\nERROR:", e.message);
  process.exit(1);
});
