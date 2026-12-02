// Mueve códigos QR de una PO a otra EN T4, cuando físicamente se embarcaron en otra PO.
// Solo habla con T4 (necesita la red que llega a T4); la BD de ScanFlow NO se toca:
// ahí los códigos siguen en la PO original.
//
//   node 5-mover-codigos.js --de=<PO origen> --a=<PO destino> --codigos=<archivo.txt | c1,c2,...> [--fecha=YYYY-MM-DD]
//   ... --enviar   -> hace las dos llamadas
//
// 1. cancelpoassociation con esos códigos (los desasocia de la PO origen; la llamada no lleva PO)
// 2. genpoassociation a la PO destino con esos códigos, con los datos de SKU con que se
//    enviaron en la PO origen (de salidas/po_<origen>.json)
//
// Sin --de: ASIGNA a la PO destino códigos que no se enviaron en ninguna PO (p. ej. la mitad
// de una caja de 24 cuyo segundo cartón no se escaneó en embarque). No hay cancelación; hace
// falta --sku=<SkuNumber>, y se rechaza si algún código aparece en un envío nuestro.
//   node 5-mover-codigos.js --a=<PO destino> --sku=<SKU> --codigos=<...> [--fecha=YYYY-MM-DD] [--enviar]
//
// Los códigos pueden venir como URL completa o solo el token tras /Q/.
// --fecha (CfmXfDate) por defecto es la misma con que se envió la PO destino.
// El avance queda en salidas/mover_<origen>_a_<destino>.json (o asignar_a_<destino>_<1er código>.json):
// si la cancelación salió y la asociación falló, volver a correr el comando reintenta solo la asociación.

const fs = require("fs");
const path = require("path");
const { SALIDAS, archivoPO, leerJSON, escribirJSON } = require("./lib/comun");
const { fechaValida, llamarT4, codigosYaEnT4 } = require("./lib/enviar");

const args = process.argv.slice(2);
const opcion = (n) => args.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const token = (c) => c.trim().split("/").pop();

function leerCodigos(valor) {
  const texto = fs.existsSync(valor) ? fs.readFileSync(valor, "utf8") : valor;
  return [...new Set(texto.split(/[\s,;]+/).map(token).filter(Boolean))];
}

// Extracciones locales (salidas/po_<PO>[.<sello>].json), es decir, lo que se armó para T4.
function extraccionesLocales() {
  return fs
    .readdirSync(SALIDAS)
    .filter((f) => /^po_\d+(\..+)?\.json$/.test(f) && !f.includes("_respuesta"))
    .map((f) => ({ f, j: leerJSON(path.join(SALIDAS, f)) }));
}

// Dónde aparece cada código en los envíos y movimientos locales.
function buscarEnEnvios(codigos) {
  const donde = new Map();
  const anotar = (c, f) => donde.set(c, [...(donde.get(c) || []), f]);
  for (const { f, j } of extraccionesLocales())
    for (const b of j.businessData || []) for (const c of b.Codes) if (codigos.includes(c)) anotar(c, f);
  for (const f of fs.readdirSync(SALIDAS).filter((x) => /^(mover|asignar)_.*\.json$/.test(x))) {
    const j = leerJSON(path.join(SALIDAS, f));
    if (j.asociado?.ok) for (const c of j.codigos || []) if (codigos.includes(c)) anotar(c, f);
  }
  return donde;
}

function resumenRespuesta(r) {
  return `HTTP ${r.status ?? "-"}${r.error ? " " + r.error : ""}: ${JSON.stringify(r.data)?.substring(0, 300)}`;
}

async function main() {
  const de = opcion("de");
  const a = opcion("a");
  const codigosArg = opcion("codigos");
  const sku = opcion("sku");
  const enviar = args.includes("--enviar");
  if (!a || !codigosArg || (!de && !sku))
    throw new Error(
      "Uso: node 5-mover-codigos.js --de=<PO> --a=<PO> --codigos=<archivo.txt | c1,c2,...> [--fecha=YYYY-MM-DD] [--enviar]\n" +
        "  o, para códigos que no están en ninguna PO:  --a=<PO> --sku=<SKU> --codigos=<...>",
    );
  if (de === a) throw new Error("La PO origen y la destino son la misma");

  const codigos = leerCodigos(codigosArg);
  if (!codigos.length) throw new Error("No se leyó ningún código");

  const estadoFile = path.join(SALIDAS, de ? `mover_${de}_a_${a}.json` : `asignar_a_${a}_${codigos[0]}.json`);
  const estado = fs.existsSync(estadoFile) ? leerJSON(estadoFile) : null;
  if (estado && estado.codigos.join(",") !== codigos.join(","))
    throw new Error(`Ya hay un movimiento de ${de ?? "(sin origen)"} a ${a} con otros códigos (${path.basename(estadoFile)}); revísalo antes de seguir`);
  if (estado?.asociado?.ok) {
    console.log(`Este movimiento ya se completó el ${estado.asociado.at}. No hay nada que hacer.`);
    return;
  }

  const porSku = new Map();
  if (de) {
    // La PO origen debe haberse enviado con estos códigos; de ahí salen los datos del SKU.
    const respOrigen = leerJSON(archivoPO(de, "_respuesta"));
    if (!respOrigen.ok) throw new Error(`La PO ${de} no tiene un envío exitoso registrado aquí`);
    const paqueteOrigen = leerJSON(archivoPO(de, ""));
    const faltan = [];
    for (const c of codigos) {
      const b = paqueteOrigen.businessData.find((x) => x.Codes.includes(c));
      if (!b) {
        faltan.push(c);
        continue;
      }
      if (!porSku.has(b.SkuNumber)) porSku.set(b.SkuNumber, { base: b, codes: [] });
      porSku.get(b.SkuNumber).codes.push(c);
    }
    if (faltan.length) throw new Error(`Estos códigos no están en el envío de la PO ${de}: ${faltan.join(", ")}`);
  } else {
    // Sin origen: ningún código puede estar ya en un envío (T4 rechazaría todo el lote).
    const donde = buscarEnEnvios(codigos);
    if (donde.size)
      throw new Error(
        `Estos códigos ya aparecen en envíos; quítalos o usa --de:\n` +
          [...donde].map(([c, fs_]) => `  ${c}: ${fs_.join(", ")}`).join("\n"),
      );
    // Datos del SKU tal como se mandaron antes: primero de la PO destino, si no, de cualquier envío.
    const extr = extraccionesLocales();
    const destinoPrimero = [...extr.filter((x) => x.f === `po_${a}.json`), ...extr];
    const base = destinoPrimero.flatMap((x) => x.j.businessData || []).find((b) => b.SkuNumber === sku);
    if (!base) throw new Error(`No encontré el SKU ${sku} en ningún envío anterior para tomar sus datos`);
    porSku.set(sku, { base, codes: codigos });
  }

  // Fecha: la indicada, o la misma con que se envió la PO destino.
  const fArchivoDestino = archivoPO(a, "_respuesta");
  const respDestino = fs.existsSync(fArchivoDestino) ? leerJSON(fArchivoDestino) : null;
  const fecha = opcion("fecha") || (respDestino?.ok ? respDestino.cfm_xf_date : null);
  if (!fecha) throw new Error(`No sé con qué fecha se envió la PO ${a}; indícala con --fecha=YYYY-MM-DD`);
  if (!fechaValida(fecha)) throw new Error("Fecha inválida, usa YYYY-MM-DD");

  const cancelar = { Codes: codigos };
  const asociar = [...porSku.values()].map(({ base, codes }) => ({
    ...base,
    PoNo: a,
    Quantity: codes.length,
    CfmXfDate: fecha,
    Codes: codes,
  }));

  const agrega = respDestino?.ok ? ` (${a} ya se había enviado el ${respDestino.cfm_xf_date}; esto le agrega códigos)` : "";
  if (de) {
    console.log(`Mover ${codigos.length} códigos de la PO ${de} a la PO ${a} en T4 (ScanFlow no se toca)\n`);
    console.log(`1. cancelpoassociation: ${codigos.length} códigos${estado?.cancelado?.ok ? "  (YA HECHO el " + estado.cancelado.at + ")" : ""}`);
    console.log(`2. genpoassociation a ${a}, CfmXfDate ${fecha}${agrega}:`);
  } else {
    console.log(`Asignar ${codigos.length} códigos que no están en ninguna PO a la PO ${a} en T4 (ScanFlow no se toca)\n`);
    console.log(`genpoassociation a ${a}, CfmXfDate ${fecha}${agrega}:`);
  }
  for (const b of asociar)
    console.log(`     ${b.SkuNumber}  ${b.StyleNo} ${b.StyleName} ${b.ColorName} talla ${b.Size}: ${b.Quantity}`);

  if (!enviar) {
    console.log(`\nModo revisión: no se mandó nada. Agrega --enviar para ${de ? "hacer las dos llamadas" : "mandarlo"}.`);
    return;
  }

  const nuevo = estado || { de: de ?? null, a, codigos, fecha, creado_at: new Date().toISOString() };
  const guardar = () => escribirJSON(estadoFile, nuevo);

  if (de && !nuevo.cancelado?.ok) {
    console.log(`\nCancelando ${codigos.length} códigos ...`);
    const r = await llamarT4("cancelpoassociation", cancelar);
    nuevo.cancelado = { ok: r.ok, at: new Date().toISOString(), http_status: r.status ?? null, error: r.error ?? null, respuesta: r.data ?? null };
    guardar();
    console.log(`  ${r.ok ? "OK" : "FALLÓ"}  ${resumenRespuesta(r)}`);
    if (!r.ok) {
      console.log("\nNo se canceló; los códigos siguen en la PO " + de + ". No se intentó asociarlos a " + a + ".");
      process.exitCode = 1;
      return;
    }
  }

  console.log(`\nAsociando a la PO ${a} ...`);
  const reintento = !!nuevo.asociado;
  const r = await llamarT4("genpoassociation", asociar);
  let ok = r.ok;
  let nota = null;
  // En un reintento, "ya escaneados" con exactamente estos códigos = el intento anterior sí entró.
  const dup = !ok && reintento ? codigosYaEnT4(r.data, codigos) : null;
  if (dup && dup.nuestros === codigos.length && dup.listados === codigos.length) {
    ok = true;
    nota = "T4 ya tenía estos códigos: el intento anterior de asociar sí se procesó";
  }
  nuevo.asociado = { ok, nota, at: new Date().toISOString(), http_status: r.status ?? null, error: r.error ?? null, respuesta: r.data ?? null };
  guardar();
  console.log(`  ${ok ? "OK" : "FALLÓ"}  ${nota ?? resumenRespuesta(r)}`);
  if (ok) console.log(`\nListo: los ${codigos.length} códigos quedaron en la PO ${a}. Registro en ${path.basename(estadoFile)}`);
  else {
    if (de) console.log(`\nOJO: los códigos ya se CANCELARON de ${de} pero NO quedaron en ${a}. Vuelve a correr el mismo comando`);
    else console.log(`\nLos códigos NO quedaron en ${a}. Vuelve a correr el mismo comando`);
    console.log("con --enviar para reintentar solo la asociación; si sigue fallando, mándame la respuesta.");
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error("\nERROR:", e.message);
  process.exit(1);
});
