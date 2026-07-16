/**
 * config.mjs — Carga .env y exporta la configuración de la aplicación.
 *
 * OPTIMIZACIONES APLICADAS:
 *  1. Ruta del .env pre-calculada una sola vez (no dos veces con join())
 *  2. Ambas regex extraídas como constantes → se compilan UNA vez al cargar el módulo
 *  3. Regex de quotes corregida: ahora exige comillas BALANCEADAS ('x' o "x")
 *  4. Valor del .env con .*? (lazy) para que \s*$ consuma el espacio final real
 *  5. apiOrigin con try/catch: si PAYZEN_API_URL llega malformada, no mata el servidor
 */

import { existsSync, readFileSync } from 'node:fs';
import { join }                     from 'node:path';

// ─────────────────────────────────────────────────────────────────────────────
// REGEX PRE-COMPILADAS
//
// Las regex en JavaScript se "compilan" (se convierte el patrón a código
// interno) cada vez que el motor las encuentra en el código.
// Si una regex está DENTRO de un bucle, se compila en cada vuelta.
// Aquí el bucle recorre todas las líneas del .env: si tiene 20 líneas,
// sin este cambio compilaría la regex 20 veces. Fuera del bucle: solo 1 vez.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Parsea una línea del .env.
 * Captura: (1) nombre de la variable  (2) valor sin espacios al inicio/final
 *
 * .*? en vez de .* → "lazy": cede los espacios del final a \s*$
 * Con .* (greedy) el grupo 2 se llevaría los espacios del final también.
 *
 * Ejemplo:  "  PORT = 3001  "  →  ["PORT", "3001"]
 */
const ENV_LINE_RE = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/;

/**
 * Detecta si un valor está envuelto en comillas BALANCEADAS.
 * (['"]): captura la comilla de apertura (simple o doble) en grupo 1
 * (.*):   captura el contenido en grupo 2
 * \1:     exige que la comilla de cierre sea IGUAL a la de apertura
 *
 * Corrección del original: /^['"]|['"]$/g eliminaba comillas de forma
 * independiente → 'hola" quedaba hola" (la " sobrante no se tocaba).
 * Con esta regex: 'hola" NO hace match → se devuelve tal cual, sin mutilar.
 *
 * Ejemplo válido:   "hola"  →  hola
 * Ejemplo inválido: 'hola"  →  'hola"  (sin cambios, es más seguro)
 */
const ENV_QUOTED_RE = /^(['"])(.*)\1$/;

// ─────────────────────────────────────────────────────────────────────────────
// CARGA DEL ARCHIVO .env
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Ruta al .env calculada UNA sola vez.
 * El original hacía join(root, '.env') en existsSync Y en readFileSync
 * → dos llamadas a join() y dos accesos a 'root' para el mismo resultado.
 */
const ENV_PATH = join(process.cwd(), '.env');

if (existsSync(ENV_PATH)) {
  for (const line of readFileSync(ENV_PATH, 'utf8').split(/\r?\n/)) {
    // .exec() es ligeramente más eficiente que .match() cuando hay grupos,
    // porque devuelve null en fallo sin crear array extra.
    const m = ENV_LINE_RE.exec(line);

    // Solo seteamos si la variable NO existe: el entorno del sistema (export X=y)
    // siempre tiene prioridad sobre el .env.
    if (!m || process.env[m[1]] !== undefined) continue;

    const quoted = ENV_QUOTED_RE.exec(m[2]);
    // Si el valor está entre comillas balanceadas, usamos el contenido (grupo 2).
    // Si no, usamos el valor tal cual (ya sin espacios gracias a .*? en ENV_LINE_RE).
    process.env[m[1]] = quoted ? quoted[2] : m[2];
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// OBJETO DE CONFIGURACIÓN
//
// Se construye UNA sola vez al importar el módulo.
// Todos los accesos a process.env ocurren aquí; el resto de la app
// usa solo `config.X`, nunca accede a process.env directamente.
// ─────────────────────────────────────────────────────────────────────────────

export const config = {
  // Puerto donde escucha el servidor HTTP
  port: Number(process.env.PORT || 3001),

  // ── PayZen / Lyra ─────────────────────────────────────────────────────────
  // Credenciales y URLs del gateway de pago con tarjeta.
  // || '' es correcto aquí: si la variable no está o es "", queremos "".
  siteId:    process.env.PAYZEN_SITE_ID      || '',
  restApiKey:process.env.PAYZEN_REST_API_KEY || '',
  publicKey: process.env.PAYZEN_PUBLIC_KEY   || '',
  apiUrl:    process.env.PAYZEN_API_URL      || 'https://api.payzen.lat/api-payment/V4/Charge/CreatePayment',
  staticUrl: process.env.PAYZEN_STATIC_URL   || 'https://static.payzen.lat',

  // ── URLs públicas y CORS ───────────────────────────────────────────────────
  // .replace(/\/$/, '') elimina la barra final si la hubiera:
  // "https://mi-app.com/" → "https://mi-app.com"
  // Así nunca hay doble barra en rutas construidas con concatenación.
  publicUrl:   (process.env.PUBLIC_URL    || '').replace(/\/$/, ''),
  frontendUrl: (process.env.FRONTEND_URL  || '').replace(/\/$/, ''),
  corsOrigin:   process.env.CORS_ORIGIN   || '*',

  // ── Atix (pagos QR) ────────────────────────────────────────────────────────
  atixApiKey:      process.env.ATIX_API_KEY      || '',
  atixBaseUrl:    (process.env.ATIX_BASE_URL      || 'https://gateway.atix.com.pe/PaymentGatewayJWS_Sandbox/Service1.svc').replace(/\/$/, ''),
  atixQrExpiresMin:Number(process.env.ATIX_QR_EXPIRES_MIN || 30),
  atixSecurityKey: process.env.ATIX_SECURITY_KEY  || '',
};

// ─────────────────────────────────────────────────────────────────────────────
// DERIVADOS
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Origin (protocolo + dominio + puerto) de la API de PayZen.
 * Se usa para construir cabeceras o validar respuestas.
 *
 * Ejemplo: "https://api.payzen.lat/api-payment/V4/..." → "https://api.payzen.lat"
 *
 * El try/catch protege el arranque del servidor: si PAYZEN_API_URL llega
 * malformada (sin protocolo, con espacios, etc.), new URL() lanza un error
 * que sin esto mataría el proceso entero antes de que el servidor escuche.
 * Con el catch, apiOrigin queda '' y el servidor arranca; el error se
 * detectará en el primer intento de pago real, no en el boot.
 */
export const apiOrigin = (() => {
  try {
    return new URL(config.apiUrl).origin;
  } catch {
    console.error(`[Config] PAYZEN_API_URL inválida: "${config.apiUrl}". apiOrigin quedará vacío.`);
    return '';
  }
})();