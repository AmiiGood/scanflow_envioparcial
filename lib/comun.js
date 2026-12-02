const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
require("dotenv").config({ path: path.join(__dirname, "..", ".env"), quiet: true });

// ENVIO_SALIDAS permite apuntar a otra carpeta (pruebas); por defecto, ./salidas
const SALIDAS = process.env.ENVIO_SALIDAS || path.join(__dirname, "..", "salidas");

function archivoPO(poNumber, sufijo) {
  return path.join(SALIDAS, `po_${poNumber}${sufijo}.json`);
}

function leerJSON(file) {
  if (!fs.existsSync(file)) throw new Error(`No existe ${file}`);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function escribirJSON(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), "utf8");
}

// Zona de planta. ScanFlow guarda sus TIMESTAMP en hora local de planta, pero la sesión
// de la BD es GMT: sin esto, un DEFAULT CURRENT_TIMESTAMP de estos scripts queda 6 h adelante.
const ZONA_PLANTA = "America/Mexico_City";

// Conexión de solo lectura/escritura al servidor de producción (red interna).
function poolServidor() {
  const { Pool } = require("pg");
  const ssl = String(process.env.SRV_DB_SSL || "").toLowerCase() === "true";
  const pool = new Pool({
    host: process.env.SRV_DB_HOST,
    port: process.env.SRV_DB_PORT || 5432,
    database: process.env.SRV_DB_NAME,
    user: process.env.SRV_DB_USER,
    password: process.env.SRV_DB_PASSWORD,
    ssl: ssl ? { rejectUnauthorized: false } : false,
    connectionTimeoutMillis: 8000,
    options: `-c timezone=${ZONA_PLANTA}`,
  });
  return pool;
}

// Misma firma que scanFlowBackend/src/services/trysorService.js
function buildSign(method, appSecret, businessData) {
  let str = method + appSecret + businessData;
  const first5 = str.substring(0, 5);
  const last5 = str.substring(str.length - 5);
  str = str + first5 + last5;
  return crypto.createHash("md5").update(str).digest("hex").toLowerCase();
}

module.exports = { SALIDAS, ZONA_PLANTA, archivoPO, leerJSON, escribirJSON, poolServidor, buildSign };
