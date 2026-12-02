// RED INTERNA. Escribe en el servidor.
// Cierra POs que ya se embarcaron SIN ningún código QR: las deja en 'enviado'
// con cfm_xf_date = la fecha de embarque. No se manda nada a T4 y no se toca
// envios_trysor, así que en su historial no aparece ningún envío.
// Si la PO tiene aunque sea un QR, se rechaza: esa va por el flujo de 3 pasos.
//
//   node 4-cerrar-sin-qr.js <po> [<po> ...] --fecha=YYYY-MM-DD              -> muestra qué haría
//   node 4-cerrar-sin-qr.js <po> [<po> ...] --fecha=YYYY-MM-DD --confirmar  -> lo escribe
//
// Si alguna PO de la lista no se puede cerrar, no se escribe ninguna.
// Para mezclar POs con y sin QR, usa lote.js

const { poolServidor } = require("./lib/comun");
const { fechaValida } = require("./lib/enviar");
const { revisarCierre, cerrarPOs } = require("./lib/cerrar");

async function main() {
  const args = process.argv.slice(2);
  const confirmar = args.includes("--confirmar");
  const fechaArg = args.find((a) => a.startsWith("--fecha="));
  const pos = [...new Set(args.filter((a) => !a.startsWith("--")))];
  if (!pos.length || !fechaArg)
    throw new Error("Uso: node 4-cerrar-sin-qr.js <po> [<po> ...] --fecha=YYYY-MM-DD [--confirmar]");
  const fecha = fechaArg.split("=")[1];
  if (!fechaValida(fecha)) throw new Error("Fecha inválida, usa YYYY-MM-DD");

  const pool = poolServidor();
  try {
    const revisadas = [];
    for (const p of pos) revisadas.push(await revisarCierre(pool, p, false));

    console.log(`Fecha de embarque (cfm_xf_date): ${fecha}\n`);
    for (const r of revisadas) {
      if (!r.po) {
        console.log(`  ${r.poNumber}  NO: ${r.error}`);
        continue;
      }
      const c = r.cartones;
      const detalle = c
        ? `${r.po.estado}, ${c.total} cartones (${c.completos} completos), ${c.cajas} cajas ligadas, ${r.qrs} QRs`
        : r.po.estado;
      console.log(`  ${r.poNumber}  ${r.error ? "NO: " + r.error : "OK"}  [${detalle}]`);
    }

    const malas = revisadas.filter((r) => r.error);
    if (malas.length) {
      console.log(`\n${malas.length} de ${revisadas.length} POs no se pueden cerrar. Quítalas de la lista; no se escribió nada.`);
      process.exitCode = 1;
      return;
    }
    console.log(`\nSe pasarán ${revisadas.length} POs a 'enviado' con cfm_xf_date ${fecha}. Cartones, cajas y envios_trysor no se tocan.`);
    if (!confirmar) {
      console.log("Modo revisión: no se escribió nada. Agrega --confirmar para guardarlo.");
      return;
    }

    const { cerradas, registro } = await cerrarPOs(
      pool,
      pos.map((poNumber) => ({ poNumber, fecha })),
      { todoONada: true },
    );
    console.log(`\nListo: ${cerradas.length} POs cerradas. Registro (con el estado anterior de cada una) en ${registro}`);
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error("\nERROR:", e.message);
  process.exit(1);
});
