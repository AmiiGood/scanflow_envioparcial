// Varias POs a la vez. Clasifica cada PO y la manda por su camino:
//   - sin ningún QR          -> se cierra en ScanFlow (como 4-cerrar-sin-qr.js)
//   - con QRs para enviar    -> se extrae, se envía a T4 y se registra (pasos 1 a 3)
//   - no se puede procesar   -> se reporta y se deja fuera; no frena a las demás
//
// Tres momentos, por el cambio de red:
//   1) RED INTERNA   node lote.js preparar <po> [<po>=YYYY-MM-DD ...] --fecha=YYYY-MM-DD [--confirmar]
//   2) FOAM_GUEST    node lote.js enviar [--enviar]
//   3) RED INTERNA   node lote.js registrar [--confirmar]
//   en cualquier red: node lote.js estado
//
// Complemento (POs ya enviadas a las que Embarque les siguió escaneando pares):
//   1) RED INTERNA   node lote.js complemento [<po> ...] [--confirmar]
//      sin POs, toma todas las enviadas con QRs pendientes; cada una va con su
//      fecha XF original y al registrar la PO no cambia.
//   2) y 3) igual que arriba: enviar y registrar.
//
// --fecha es la fecha de embarque (cfm_xf_date / CfmXfDate) de todas las POs;
// una PO que salió otro día se escribe como 4500000001=2026-10-13.
// Sin --confirmar / --enviar solo muestra lo que haría.
// enviar, registrar y estado trabajan sobre el lote más reciente (o --lote=<archivo>).

const fs = require("fs");
const path = require("path");
const { SALIDAS, archivoPO, leerJSON, escribirJSON, poolServidor } = require("./lib/comun");
const { POS_CON_PENDIENTES, analizarPO, cartonesIncompletos, guardarExtraccion } = require("./lib/extraer");
const { fechaValida, prepararEnvio, mandarAT4 } = require("./lib/enviar");
const { revisarRegistro, registrarEnvio } = require("./lib/registrar");
const { cerrarPOs } = require("./lib/cerrar");

const args = process.argv.slice(2);
const comando = args[0];
const flag = (f) => args.includes(f);
const opcion = (n) => args.find((a) => a.startsWith(`--${n}=`))?.split("=")[1];

function tabla(filas, columnas) {
  const anchos = columnas.map((c) => Math.max(c.length, ...filas.map((f) => String(f[c] ?? "").length)));
  const linea = (f) => "  " + columnas.map((c, i) => String(f[c] ?? "").padEnd(anchos[i])).join("  ");
  console.log(linea(Object.fromEntries(columnas.map((c) => [c, c]))));
  for (const f of filas) console.log(linea(f));
}

// Lote más reciente, o el que se pase con --lote=
function archivoLote() {
  const elegido = opcion("lote");
  if (elegido) return path.isAbsolute(elegido) ? elegido : path.join(SALIDAS, path.basename(elegido));
  const lotes = fs.existsSync(SALIDAS) ? fs.readdirSync(SALIDAS).filter((f) => /^lote_.*\.json$/.test(f)).sort() : [];
  if (!lotes.length) throw new Error("No hay ningún lote. Empieza con  node lote.js preparar ...");
  return path.join(SALIDAS, lotes.at(-1));
}

// Estado de una PO del lote según sus archivos (no guarda estado propio, para no desfasarse).
function estadoPO(p) {
  if (p.accion === "cerrar") return p.cerrada_at ? "cerrada sin QR" : "sin cerrar";
  if (p.accion !== "enviar") return "fuera del lote";
  const f = archivoPO(p.po_number, "_respuesta");
  if (!fs.existsSync(f)) return "por enviar";
  const r = leerJSON(f);
  if (r.registrado_at) return "registrada";
  return r.ok ? "enviada, por registrar" : "T4 rechazó el envío";
}

// ---------- 1) preparar (red interna) ----------
async function preparar() {
  const fechaGeneral = opcion("fecha");
  const confirmar = flag("--confirmar");
  const entradas = args.slice(1).filter((a) => !a.startsWith("--"));
  if (!entradas.length || !fechaGeneral)
    throw new Error("Uso: node lote.js preparar <po> [<po>=YYYY-MM-DD ...] --fecha=YYYY-MM-DD [--confirmar]");

  const fechas = new Map();
  for (const e of entradas) {
    const [po, fecha = fechaGeneral] = e.split("=");
    if (!fechaValida(fecha)) throw new Error(`Fecha inválida para ${po}: ${fecha} (usa YYYY-MM-DD)`);
    fechas.set(po, fecha);
  }

  const pool = poolServidor();
  try {
    const pos = [];
    for (const [poNumber, fecha] of fechas) {
      const a = await analizarPO(pool, poNumber);
      const p = { po_number: poNumber, fecha, analisis: a };
      if (a.error) {
        p.accion = "fuera";
        p.motivo = a.error;
      } else if (!a.qrs.length) {
        p.accion = "cerrar";
      } else if (a.aEnviar.length) {
        p.accion = "enviar";
        const avisos = [];
        if (a.sinSku.length) avisos.push(`${a.sinSku.length} QRs sin SKU no se envían`);
        const inc = cartonesIncompletos(a);
        if (inc.length) avisos.push(`${inc.length} cartones con QR incompletos`);
        p.motivo = avisos.join("; ");
      } else {
        p.accion = "fuera";
        p.motivo = `tiene ${a.qrs.length} QRs pero ninguno se puede enviar (${a.sinSku.length} sin SKU, ${a.yaEnviados.length} ya enviados)`;
      }
      pos.push(p);
    }

    const etiqueta = { enviar: "enviar a T4", cerrar: "cerrar sin QR", fuera: "FUERA" };
    tabla(
      pos.map((p) => ({
        PO: p.po_number,
        Fecha: p.fecha,
        Estado: p.analisis.po?.estado ?? "-",
        "QRs a enviar": p.accion === "enviar" ? p.analisis.aEnviar.length : p.accion === "cerrar" ? 0 : "-",
        Acción: etiqueta[p.accion],
        Nota: p.motivo || "",
      })),
      ["PO", "Fecha", "Estado", "QRs a enviar", "Acción", "Nota"],
    );

    const aEnviar = pos.filter((p) => p.accion === "enviar");
    const aCerrar = pos.filter((p) => p.accion === "cerrar");
    const fuera = pos.filter((p) => p.accion === "fuera");
    console.log(`\n${aEnviar.length} para enviar a T4, ${aCerrar.length} para cerrar sin QR, ${fuera.length} fuera del lote.`);
    if (!aEnviar.length && !aCerrar.length) {
      console.log("No hay nada que hacer.");
      return;
    }
    if (!confirmar) {
      console.log("Modo revisión: no se escribió nada. Agrega --confirmar para cerrar las POs sin QR y extraer las demás.");
      return;
    }

    // Cerrar las POs sin QR (una transacción; la que haya cambiado se salta y se reporta).
    const cerradasAt = new Map();
    if (aCerrar.length) {
      const { cerradas, saltadas, registro } = await cerrarPOs(
        pool,
        aCerrar.map((p) => ({ poNumber: p.po_number, fecha: p.fecha })),
        { todoONada: false },
      );
      const ahora = new Date().toISOString();
      for (const c of cerradas) cerradasAt.set(c.po_number, ahora);
      for (const s of saltadas) {
        const p = pos.find((x) => x.po_number === s.poNumber);
        p.accion = "fuera";
        p.motivo = `no se cerró: ${s.error}`;
      }
      console.log(`\nCerradas sin QR: ${cerradas.length}${registro ? ` (estado anterior en ${path.basename(registro)})` : ""}`);
      for (const s of saltadas) console.log(`  ${s.poNumber} no se cerró: ${s.error}`);
    }

    // Extraer las POs con QR.
    for (const p of aEnviar) guardarExtraccion(p.analisis);
    if (aEnviar.length) console.log(`Extraídas para enviar: ${aEnviar.length}`);

    const sello = new Date().toISOString().replace(/[:.]/g, "-");
    const file = path.join(SALIDAS, `lote_${sello}.json`);
    escribirJSON(file, {
      creado_at: new Date().toISOString(),
      pos: pos.map((p) => ({
        po_number: p.po_number,
        fecha: p.fecha,
        accion: p.accion,
        motivo: p.motivo || null,
        total_codigos: p.accion === "enviar" ? p.analisis.aEnviar.length : 0,
        cerrada_at: cerradasAt.get(p.po_number) ?? null,
      })),
    });
    console.log(`\nLote guardado en ${path.basename(file)}`);
    if (aEnviar.length) console.log("Siguiente: conéctate a FOAM_GUEST y corre  node lote.js enviar");
  } finally {
    await pool.end();
  }
}

// ---------- 1b) complemento (red interna) ----------
async function complemento() {
  const confirmar = flag("--confirmar");
  let entradas = args.slice(1).filter((a) => !a.startsWith("--"));

  const pool = poolServidor();
  try {
    if (!entradas.length) {
      const { rows } = await pool.query(POS_CON_PENDIENTES);
      entradas = rows.map((r) => r.po_number);
      console.log(`POs enviadas con QRs sin mandar a T4: ${rows.length} (${rows.reduce((a, r) => a + r.pendientes, 0)} QRs)\n`);
      if (!entradas.length) {
        console.log("No hay nada pendiente.");
        return;
      }
    }

    const pos = [];
    for (const poNumber of entradas) {
      const a = await analizarPO(pool, poNumber, { complemento: true });
      const p = { po_number: poNumber, fecha: a.po?.cfm_xf_date ?? null, analisis: a, complemento: true };
      if (a.error) {
        p.accion = "fuera";
        p.motivo = a.error;
      } else if (a.aEnviar.length) {
        p.accion = "enviar";
        p.motivo = a.sinSku.length ? `${a.sinSku.length} QRs sin SKU no se envían` : "";
      } else {
        p.accion = "fuera";
        p.motivo = a.sinSku.length ? `solo tiene ${a.sinSku.length} QRs sin SKU pendientes` : "no tiene QRs pendientes";
      }
      pos.push(p);
    }

    tabla(
      pos.map((p) => ({
        PO: p.po_number,
        XF: p.fecha ?? "-",
        "Ya en T4": p.analisis.yaEnviados?.length ?? "-",
        "A enviar": p.accion === "enviar" ? p.analisis.aEnviar.length : "-",
        Acción: p.accion === "enviar" ? "complemento" : "FUERA",
        Nota: p.motivo || "",
      })),
      ["PO", "XF", "Ya en T4", "A enviar", "Acción", "Nota"],
    );

    const aEnviar = pos.filter((p) => p.accion === "enviar");
    const total = aEnviar.reduce((s, p) => s + p.analisis.aEnviar.length, 0);
    console.log(`\n${aEnviar.length} POs con complemento (${total} QRs), ${pos.length - aEnviar.length} fuera.`);
    if (!aEnviar.length) return;
    if (!confirmar) {
      console.log("Modo revisión: no se escribió nada. Agrega --confirmar para extraerlas.");
      return;
    }

    for (const p of aEnviar) guardarExtraccion(p.analisis);
    const sello = new Date().toISOString().replace(/[:.]/g, "-");
    const file = path.join(SALIDAS, `lote_${sello}.json`);
    escribirJSON(file, {
      creado_at: new Date().toISOString(),
      complemento: true,
      pos: pos.map((p) => ({
        po_number: p.po_number,
        fecha: p.fecha,
        accion: p.accion,
        complemento: true,
        motivo: p.motivo || null,
        total_codigos: p.accion === "enviar" ? p.analisis.aEnviar.length : 0,
        cerrada_at: null,
      })),
    });
    console.log(`Extraídas: ${aEnviar.length}. Lote guardado en ${path.basename(file)}`);
    console.log("Siguiente: node lote.js enviar  (desde una red que llegue a T4)");
  } finally {
    await pool.end();
  }
}

// ---------- 2) enviar (FOAM_GUEST) ----------
async function enviar() {
  const file = archivoLote();
  const lote = leerJSON(file);
  const enviarDeVerdad = flag("--enviar");
  const pendientes = lote.pos.filter((p) => p.accion === "enviar" && estadoPO(p) !== "registrada" && estadoPO(p) !== "enviada, por registrar");
  console.log(`Lote ${path.basename(file)}: ${pendientes.length} POs por enviar.\n`);
  if (!pendientes.length) return;

  const envios = [];
  for (const p of pendientes) {
    try {
      const e = prepararEnvio(p.po_number, p.fecha);
      envios.push(e);
      console.log(`  ${p.po_number}  ${e.paquete.total_codigos} códigos, ${e.businessDataObj.length} SKUs, CfmXfDate ${p.fecha}`);
    } catch (err) {
      console.log(`  ${p.po_number}  NO se puede enviar: ${err.message}`);
    }
  }
  if (!enviarDeVerdad) {
    console.log("\nModo revisión: no se envió nada. Agrega --enviar para mandarlas a T4.");
    return;
  }

  console.log(`\nEnviando a ${process.env.T4_API_URL} ...`);
  let fallas = 0;
  for (const e of envios) {
    const r = await mandarAT4(e);
    if (!r.ok) fallas++;
    const detalle = r.yaEnT4 ? `OK (${r.nota})` : r.ok ? "OK" : r.nota ? `FALLÓ: ${r.nota}` : `FALLÓ (HTTP ${r.status ?? "-"}${r.error ? ", " + r.error : ""}): ${JSON.stringify(r.data)?.substring(0, 200)}`;
    console.log(`  ${e.poNumber}  ${detalle}`);
  }
  console.log(`\n${envios.length - fallas} aceptadas por T4, ${fallas} con error.`);
  if (fallas) {
    console.log("Las que fallaron no se registran. Puedes volver a correr  node lote.js enviar --enviar  para reintentarlas.");
    process.exitCode = 1;
  }
  if (envios.length - fallas) console.log("Siguiente: regresa a la red interna y corre  node lote.js registrar");
}

// ---------- 3) registrar (red interna) ----------
async function registrar() {
  const file = archivoLote();
  const lote = leerJSON(file);
  const confirmar = flag("--confirmar");
  const listas = lote.pos.filter((p) => p.accion === "enviar" && estadoPO(p) === "enviada, por registrar");
  console.log(`Lote ${path.basename(file)}: ${listas.length} POs aceptadas por T4 por registrar.\n`);
  if (!listas.length) return;

  const pool = poolServidor();
  try {
    const revisadas = [];
    for (const p of listas) {
      const r = await revisarRegistro(pool, p.po_number);
      revisadas.push(r);
      console.log(`  ${p.po_number}  ${r.paquete.qr_ids.length} QRs (ya marcados enviado ${r.yaEnviados}), cfm_xf_date ${r.resp.cfm_xf_date}`);
    }
    console.log(
      lote.complemento
        ? "\nComplemento: 1 fila en envios_trysor y sus QRs a 'enviado'. La PO no cambia (sigue enviada, con su fecha XF)."
        : "\nCada PO: 1 fila en envios_trysor, sus QRs a 'enviado' y la PO a 'enviado'. Los cartones no se tocan.",
    );
    if (!confirmar) {
      console.log("Modo revisión: no se escribió nada. Agrega --confirmar para guardarlo.");
      return;
    }

    let fallas = 0;
    for (const r of revisadas) {
      try {
        const { envioId, marcados } = await registrarEnvio(pool, r);
        console.log(`  ${r.poNumber}  registrada (envios_trysor.id ${envioId}, ${marcados} QRs)`);
      } catch (err) {
        fallas++;
        console.log(`  ${r.poNumber}  NO se registró: ${err.message}`);
      }
    }
    console.log(`\n${revisadas.length - fallas} registradas, ${fallas} con error.`);
    if (fallas) process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

// ---------- estado (cualquier red) ----------
function estado() {
  const file = archivoLote();
  const lote = leerJSON(file);
  console.log(`Lote ${path.basename(file)} (creado ${lote.creado_at})${lote.complemento ? " · complemento" : ""}\n`);
  tabla(
    lote.pos.map((p) => ({
      PO: p.po_number,
      Fecha: p.fecha,
      QRs: p.total_codigos,
      Estado: estadoPO(p),
      Nota: p.motivo || "",
    })),
    ["PO", "Fecha", "QRs", "Estado", "Nota"],
  );
}

const comandos = { preparar, complemento, enviar, registrar, estado };

(async () => {
  if (!comandos[comando]) throw new Error("Uso: node lote.js preparar | complemento | enviar | registrar | estado   (ver el encabezado de lote.js)");
  await comandos[comando]();
})().catch((e) => {
  console.error("\nERROR:", e.message);
  process.exit(1);
});
