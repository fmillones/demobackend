/**
 * server.mjs — Router HTTP para la demo Lyra/PayZen + Atix QR.
 *
 * OPTIMIZACIONES APLICADAS:
 *  1. Tabla de rutas en Map  → búsqueda O(1) en vez de O(n) con if-chain
 *  2. Extracción de pathname sin construir un objeto URL completo
 *  3. Rutas dinámicas manejadas con slice() en vez de split().pop()
 *  4. Respuesta de /api/config pre-construida y congelada (no cambia en runtime)
 *
 * RUTAS:
 *  - GET /api/payments/:orderId              → un solo pago con tarjeta (payzen.getPayment)
 *  - GET /api/payments/qr/record/:txId       → registro local de un QR, sin llamar a Atix
 *  - POST /api/tokens                        → crea un token de tarjeta sin pago (payzen.createToken)
 *  - GET /api/tokens/:orderId                → un solo registro de token (payzen.getToken)
 */

import http from 'node:http';
import { config, apiOrigin } from './config.mjs';
import { publicCountries } from './countries.mjs';
import { payments, tokens, qrPayments } from './store.mjs';
import { cors, json } from './http-utils.mjs';
import { createPayment, receivePayzenEvent, clientResult, mobileResult, getPayment, createToken, getToken } from './payzen.mjs';
import { createQrPayment, queryQrPayment, receiveAtixWebhook, getQrPaymentRecord } from './atix.mjs';

// ─────────────────────────────────────────────────────────────────────────────
// CONSTANTES PRE-COMPUTADAS
// Se calculan UNA SOLA VEZ al arrancar el servidor, no en cada petición.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * La respuesta de /api/config nunca cambia mientras el servidor corre.
 * La construimos una vez y la congelamos (Object.freeze) para que nadie
 * la mute accidentalmente. Así no creamos un objeto nuevo en cada request.
 */
const CONFIG_PAYLOAD = Object.freeze({
  publicKey: config.publicKey ?? null,   // ?? evita falsamente reemplazar "" por null
  staticUrl: config.staticUrl,
  apiOrigin,
});

/**
 * Prefijos de rutas dinámicas. Tenerlos como constantes evita recrear
 * el string en cada petición y hace el código más fácil de cambiar
 * si alguna ruta cambia.
 *
 * ORDEN IMPORTA: QR_RECORD_PREFIX empieza igual que QR_PREFIX
 * ("/api/payments/qr/") pero es más largo/específico, así que debe
 * revisarse ANTES en el handler de abajo.
 */
const QR_RECORD_PREFIX = '/api/payments/qr/record/';
const QR_RECORD_PREFIX_LEN = QR_RECORD_PREFIX.length;

const QR_PREFIX = '/api/payments/qr/';
const QR_PREFIX_LEN = QR_PREFIX.length;

// Ruta para leer un solo pago con tarjeta por su orderId.
const PAYMENT_PREFIX = '/api/payments/';
const PAYMENT_PREFIX_LEN = PAYMENT_PREFIX.length;

// Ruta para leer un solo registro de token por su orderId.
const TOKEN_PREFIX = '/api/tokens/';
const TOKEN_PREFIX_LEN = TOKEN_PREFIX.length;

// ─────────────────────────────────────────────────────────────────────────────
// TABLA DE RUTAS ESTÁTICAS
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Un Map convierte "METHOD /ruta" → función handler.
 *
 * ¿Por qué Map y no un objeto {}?
 *  - Map garantiza orden de inserción y no tiene propiedades heredadas
 *    que podrían colisionar con nombres de rutas raras (ej: "constructor").
 *  - La búsqueda sigue siendo O(1) como un objeto.
 *
 * ¿Por qué esto es más rápido que una cadena de if?
 *  - Con if-chain, una petición a /api/payzen/ipn tiene que evaluar
 *    ~10 condiciones antes de llegar a la correcta → O(n).
 *  - Con Map, calcula el hash de la clave y va directo → O(1).
 *    No importa si tienes 10 rutas o 100, siempre es igual de rápido.
 */
const ROUTES = new Map([
  // ── Configuración pública ─────────────────────────────────────────────────
  // CONFIG_PAYLOAD ya está listo; solo lo pasamos, no lo construimos aquí.
  ['GET /api/config',                  (_req, res) => json(res, 200, CONFIG_PAYLOAD)],
  // publicCountries() puede ser dinámica (p.ej. filtrada por rol), se llama en cada request.
  ['GET /api/countries',               (_req, res) => json(res, 200, publicCountries())],
  // payments, tokens y qrPayments son referencias al store; si el store muta, la respuesta refleja el estado actual.
  ['GET /api/payments',                (_req, res) => json(res, 200, payments)],
  ['GET /api/payments/qr',             (_req, res) => json(res, 200, qrPayments)],
  ['GET /api/tokens',                  (_req, res) => json(res, 200, tokens)],

  // ── Pagos con tarjeta PayZen ──────────────────────────────────────────────
  ['POST /api/payments',               createPayment],
  ['POST /api/payments/client-result', clientResult],
  ['POST /api/payments/mobile-result', mobileResult],

  // ── Tokens de tarjeta sin pago (Charge/CreateToken) ───────────────────────
  ['POST /api/tokens',                 createToken],

  // ── Pagos QR Atix ─────────────────────────────────────────────────────────
  ['POST /api/payments/qr',            createQrPayment],
  ['POST /api/atix/webhook',           receiveAtixWebhook],

  // ── Callbacks de PayZen ───────────────────────────────────────────────────
  // Usamos arrow functions para "fijar" el tercer argumento (tipo de evento).
  // Alternativa: .bind(), pero la arrow es más legible aquí.
  ['POST /api/payzen/ipn',             (req, res) => receivePayzenEvent(req, res, 'IPN')],
  ['POST /success',                    (req, res) => receivePayzenEvent(req, res, 'SUCCESS_CALLBACK')],
  ['POST /refused',                    (req, res) => receivePayzenEvent(req, res, 'REFUSED_CALLBACK')],
]);

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS INTERNOS
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Extrae el pathname de req.url SIN construir un objeto URL completo.
 *
 * new URL() parsea absolutamente todo: protocolo, host, query string,
 * fragmentos, etc. Nosotros solo necesitamos la parte antes del "?".
 *
 * Ejemplo: "/api/payments?debug=1" → "/api/payments"
 *
 * indexOf devuelve -1 si no hay "?", en cuyo caso devolvemos la URL entera.
 * slice(0, -1) nunca se llama porque -1 != indexOf de un "?" real.
 */
function extractPathname(url) {
  const q = url.indexOf('?');
  return q === -1 ? url : url.slice(0, q);
}

// ─────────────────────────────────────────────────────────────────────────────
// SERVIDOR
// ─────────────────────────────────────────────────────────────────────────────

http.createServer(async (req, res) => {
  const { method, url } = req;

  // ── CORS preflight ────────────────────────────────────────────────────────
  // Lo primero que revisamos: si es OPTIONS salimos rápido.
  // Nunca llegamos a parsear pathname ni buscar en el Map.
  if (method === 'OPTIONS') {
    cors(res);
    res.writeHead(204);
    return res.end();
  }

  const pathname = extractPathname(url);

  // ── Ruta dinámica: GET /api/payments/qr/record/:id ────────────────────────
  // Debe revisarse ANTES que QR_PREFIX porque comparte el mismo inicio
  // de string pero es más específica ("record/" adicional).
  if (method === 'GET' && pathname.startsWith(QR_RECORD_PREFIX)) {
    return getQrPaymentRecord(req, res, pathname.slice(QR_RECORD_PREFIX_LEN));
  }

  // ── Ruta dinámica: GET /api/payments/qr/:id (consulta en vivo a Atix) ─────
  // startsWith es O(k) donde k = longitud del prefijo, muy rápido.
  // slice(QR_PREFIX_LEN) extrae el :id directamente, sin crear un array
  // innecesario como haría split('/').pop().
  if (method === 'GET' && pathname.startsWith(QR_PREFIX)) {
    return queryQrPayment(req, res, pathname.slice(QR_PREFIX_LEN));
  }

  // ── Rutas estáticas ───────────────────────────────────────────────────────
  // Construimos la clave "METHOD /ruta" y buscamos en el Map → O(1).
  // Si no existe, handler es undefined → seguimos revisando abajo.
  const handler = ROUTES.get(`${method} ${pathname}`);
  if (handler) return handler(req, res);

  // ── Ruta dinámica: GET /api/payments/:orderId ──────────────────────────────
  // Va DESPUÉS del Map porque "/api/payments" y "/api/payments/qr" exactos
  // ya se resolvieron ahí arriba; a este punto solo llegan orderIds reales.
  if (method === 'GET' && pathname.startsWith(PAYMENT_PREFIX)) {
    return getPayment(req, res, pathname.slice(PAYMENT_PREFIX_LEN));
  }

  // ── Ruta dinámica: GET /api/tokens/:orderId ────────────────────────────────
  // Va DESPUÉS del Map porque "/api/tokens" exacto ya se resolvió ahí arriba;
  // a este punto solo llegan orderIds reales de tokens.
  if (method === 'GET' && pathname.startsWith(TOKEN_PREFIX)) {
    return getToken(req, res, pathname.slice(TOKEN_PREFIX_LEN));
  }

  // ── 404 ───────────────────────────────────────────────────────────────────
  return json(res, 404, { error: 'Ruta no encontrada.' });

}).listen(config.port, () => {
  console.log(`[Server] Backend disponible en http://localhost:${config.port}`);
  console.log(`[Server] PayZen site: ${config.siteId || '⚠ no configurado'}`);
  console.log(`[Server] Atix sandbox: ${config.atixBaseUrl}`);
  console.log(`[Server] Webhook URL pública: ${
    config.publicUrl
      ? `${config.publicUrl}/api/atix/webhook`
      : '⚠ PUBLIC_URL no configurado'
  }`);
});