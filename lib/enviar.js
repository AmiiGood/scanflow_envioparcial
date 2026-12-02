// Envío de una extracción (salidas/po_<PO>.json) a T4. No toca la BD.

const fs = require("fs");
const axios = require("axios");
const { archivoPO, leerJSON, escribirJSON, buildSign } = require("./comun");

function fechaHoy() {
  const hoy = new Date();
  return `${hoy.getFullYear()}-${String(hoy.getMonth() + 1).padStart(2, "0")}-${String(hoy.getDate()).padStart(2, "0")}`;
}

function fechaValida(f) {
  return /^\d{4}-\d{2}-\d{2}$/.test(f) && !isNaN(Date.parse(f));
}

// Lee la extracción y arma el envío; falla si esa extracción ya se envió con éxito.
function prepararEnvio(poNumber, fecha) {
  if (!fechaValida(fecha)) throw new Error("Fecha inválida, usa YYYY-MM-DD");
  const respFile = archivoPO(poNumber, "_respuesta");
  if (fs.existsSync(respFile)) {
    const prev = leerJSON(respFile);
    if (prev.ok) throw new Error(`Esta extracción ya se envió con éxito (${prev.enviado_at}). Regístrala; no la reenvíes.`);
  }
  const paquete = leerJSON(archivoPO(poNumber, ""));
  const businessDataObj = paquete.businessData.map((b) => ({ ...b, CfmXfDate: fecha }));
  return { poNumber, fecha, respFile, paquete, businessDataObj };
}

// T4 rechaza con ERR_INVALID_DATA y "T4系统QR<n>个已经被扫描，已经扫描QR为：a,b,c..." cuando
// los códigos ya están asociados. Pasa cuando un intento anterior sí se procesó aunque la
// respuesta llegara con error (p. ej. el 404 de nginx del 2026-10-19 con 6432 códigos).
// Devuelve cuántos de nuestros códigos lista T4 como ya escaneados.
function codigosYaEnT4(data, codes) {
  const msg = String(data?.message ?? data?.Message ?? "");
  if (!msg.includes("已经被扫描")) return null;
  const listados = new Set((msg.split(/[：:]/).pop() || "").split(",").map((s) => s.trim()).filter(Boolean));
  const nuestros = codes.filter((c) => listados.has(c)).length;
  return { nuestros, listados: listados.size };
}

// Llamada firmada a T4 (misma firma que trysorService.callApi). Devuelve { ok, status, error, data }.
//   method: "genpoassociation" (asociar códigos a una PO) | "cancelpoassociation" (desasociar códigos)
async function llamarT4(method, businessDataObj) {
  const url = process.env.T4_API_URL;
  const appKey = process.env.T4_APP_KEY;
  const appSecret = process.env.T4_APP_SECRET;
  if (!url || !appKey || !appSecret) throw new Error("Faltan T4_API_URL / T4_APP_KEY / T4_APP_SECRET en .env");

  const businessData = JSON.stringify(businessDataObj);
  const sign = buildSign(method, appSecret, businessData);

  let status, data, error;
  try {
    const r = await axios.post(
      url,
      { BusinessData: businessData },
      { headers: { "Content-Type": "application/json", method, appKey, sign }, timeout: 10 * 60 * 1000 },
    );
    status = r.status;
    data = r.data;
  } catch (e) {
    status = e.response?.status;
    data = e.response?.data;
    error = e.code || e.message;
  }

  // T4 responde en camelCase; por si acaso aceptamos PascalCase también.
  const success = String(data?.success ?? data?.Success ?? "").toLowerCase() === "true";
  const errorCode = data?.errorCode ?? data?.ErrorCode;
  return { ok: !error && success && !errorCode, status, error, data };
}

// Manda el envío preparado y guarda la respuesta. Devuelve { ok, status, error, data, yaEnT4, nota }.
async function mandarAT4(envio) {
  const r = await llamarT4("genpoassociation", envio.businessDataObj);
  const { status, error, data } = r;
  let ok = r.ok;

  // Si T4 dice que TODOS nuestros códigos (y solo esos) ya están, el envío ya había entrado.
  let yaEnT4 = false;
  let nota = null;
  let respuesta = data ?? null;
  const codes = envio.businessDataObj.flatMap((b) => b.Codes);
  const dup = !ok ? codigosYaEnT4(data, codes) : null;
  if (dup) {
    if (dup.nuestros === codes.length && dup.listados === codes.length) {
      ok = true;
      yaEnT4 = true;
      nota = `T4 ya tenía los ${codes.length} códigos: un intento anterior sí se procesó`;
    } else {
      nota = `T4 ya tenía ${dup.nuestros} de nuestros ${codes.length} códigos (lista ${dup.listados}); revisar a mano`;
    }
    // El mensaje trae todos los códigos; se guarda solo el encabezado.
    const msg = String(data?.message ?? data?.Message ?? "");
    respuesta = { ...data, message: msg.split(/[：:]/)[0] + ` … (${dup.listados} códigos listados)` };
  }

  // Si ya había una respuesta (un intento fallido), se archiva en vez de sobrescribirla.
  if (fs.existsSync(envio.respFile)) {
    const sello = new Date().toISOString().replace(/[:.]/g, "-");
    fs.renameSync(envio.respFile, envio.respFile.replace(/\.json$/, `.intento-${sello}.json`));
  }
  escribirJSON(envio.respFile, {
    ok,
    ya_en_t4: yaEnT4,
    nota,
    enviado_at: new Date().toISOString(),
    cfm_xf_date: envio.fecha,
    total_codigos: envio.paquete.total_codigos,
    http_status: status ?? null,
    error: error ?? null,
    respuesta,
  });
  return { ok, status, error, data, yaEnT4, nota };
}

module.exports = { fechaHoy, fechaValida, prepararEnvio, mandarAT4, llamarT4, codigosYaEnT4 };
