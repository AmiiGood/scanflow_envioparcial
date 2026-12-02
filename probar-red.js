// Dice desde qué red estás y qué pasos del envío se pueden correr aquí.
// No manda nada a T4: solo hace el saludo TLS (que el firewall cortaba) y abre
// una conexión TCP a la BD.
//
//   node probar-red.js

require("./lib/comun"); // carga .env
const tls = require("tls");
const net = require("net");

function probarTLS(url) {
  const host = new URL(url).hostname;
  return new Promise((resolve) => {
    const t0 = Date.now();
    const s = tls.connect({ host, port: 443, servername: host, timeout: 10000 }, () => {
      resolve({ ok: true, detalle: `${host}: responde (${Date.now() - t0} ms)` });
      s.end();
    });
    s.on("error", (e) => resolve({ ok: false, detalle: `${host}: bloqueado (${e.code} a los ${Date.now() - t0} ms)` }));
    s.on("timeout", () => {
      resolve({ ok: false, detalle: `${host}: sin respuesta en 10 s` });
      s.destroy();
    });
  });
}

function probarBD() {
  const host = process.env.SRV_DB_HOST;
  const port = Number(process.env.SRV_DB_PORT || 5432);
  return new Promise((resolve) => {
    const s = net.connect({ host, port, timeout: 5000 }, () => {
      resolve({ ok: true, detalle: `BD ${host}:${port}: alcanzable` });
      s.end();
    });
    s.on("error", (e) => resolve({ ok: false, detalle: `BD ${host}:${port}: no alcanzable (${e.code})` }));
    s.on("timeout", () => {
      resolve({ ok: false, detalle: `BD ${host}:${port}: sin respuesta en 5 s` });
      s.destroy();
    });
  });
}

(async () => {
  const [t4, bd] = await Promise.all([probarTLS(process.env.T4_API_URL), probarBD()]);
  console.log(`  ${t4.ok ? "OK  " : "NO  "}${t4.detalle}`);
  console.log(`  ${bd.ok ? "OK  " : "NO  "}${bd.detalle}\n`);
  if (t4.ok && bd.ok) console.log("Desde esta red puedes hacer los 3 pasos seguidos, sin cambiar de red.");
  else if (bd.ok) console.log("Desde esta red: preparar/extraer y registrar. Para enviar, cámbiate a FOAM_GUEST.");
  else if (t4.ok) console.log("Desde esta red solo puedes enviar. Para preparar y registrar, cámbiate a la red interna.");
  else console.log("Desde esta red no puedes hacer ningún paso.");
})();
