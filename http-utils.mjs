/**
 * http-utils.mjs — Utilidades HTTP compartidas por todos los handlers.
 *
 * OPTIMIZACIONES APLICADAS:
 *  1. Cabeceras CORS + content-type pre-construidas como objetos congelados
 *     → un solo writeHead() en vez de 3×setHeader() + writeHead()
 *  2. cors() itera sobre las entradas pre-calculadas (evita acceder a config
 *     en cada llamada)
 *  3. readBody() usa Content-Length para pre-allocar un Buffer exacto
 *     → elimina el array de chunks y el Buffer.concat() cuando es posible
 */

import { config } from './config.mjs';

// ─────────────────────────────────────────────────────────────────────────────
// CABECERAS PRE-CONSTRUIDAS
//
// Las cabeceras CORS dependen solo de config.corsOrigin, que no cambia
// mientras el servidor corre. Construirlas una vez y reutilizarlas evita
// crear objetos nuevos (y presionar al garbage collector) en cada request.
//
// Object.freeze() impide mutaciones accidentales: si alguien escribiera
// JSON_HEADERS['content-type'] = 'otra/cosa' dentro de un handler,
// fallaría en silencio en vez de romper todas las respuestas siguientes.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Cabeceras CORS puras (sin content-type).
 * Se usan en cors() para el preflight OPTIONS y en el IPN de PayZen,
 * donde el content-type lo pone el caller.
 */
const CORS_HEADERS = Object.freeze({
  'access-control-allow-origin':  config.corsOrigin,
  'access-control-allow-methods': 'GET,POST,OPTIONS',
  'access-control-allow-headers': 'content-type',
});

/**
 * Entradas [clave, valor] del objeto CORS, pre-calculadas para cors().
 *
 * Object.entries() crea un array nuevo cada vez que se llama.
 * Calcularlo aquí una sola vez y guardarlo evita esa creación
 * en cada request que pase por cors() (OPTIONS y el IPN de PayZen).
 */
const CORS_ENTRIES = Object.entries(CORS_HEADERS);

/**
 * Cabeceras completas para respuestas JSON: CORS + content-type.
 * Un solo writeHead(status, JSON_HEADERS) reemplaza
 * 3×setHeader() + writeHead() del original → 4 ops → 1 op.
 */
const JSON_HEADERS = Object.freeze({
  ...CORS_HEADERS,
  'content-type': 'application/json; charset=utf-8',
});

/**
 * Cabeceras completas para respuestas HTML: CORS + content-type.
 * Mismo razonamiento que JSON_HEADERS.
 */
const HTML_HEADERS = Object.freeze({
  ...CORS_HEADERS,
  'content-type': 'text/html; charset=utf-8',
});

// ─────────────────────────────────────────────────────────────────────────────
// EXPORTS
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Aplica las cabeceras CORS al response.
 *
 * Se usa en dos sitios donde no podemos meter todo en un solo writeHead:
 *  - OPTIONS preflight (server.mjs llama cors() y luego writeHead(204))
 *  - IPN de PayZen (receivePayzenEvent llama cors() y luego writeHead(200, text/plain))
 *
 * Usamos un bucle for sobre CORS_ENTRIES en vez de 3 llamadas setHeader
 * separadas: mismas operaciones, código más fácil de mantener si
 * alguna vez agregamos una cabecera CORS nueva.
 */
export function cors(res) {
  for (const [k, v] of CORS_ENTRIES) res.setHeader(k, v);
}

/**
 * Envía una respuesta JSON con cabeceras CORS.
 *
 * Un solo writeHead() con el objeto pre-construido reemplaza las
 * 4 operaciones del original (3 setHeader + 1 writeHead).
 */
export function json(res, status, data) {
  res.writeHead(status, JSON_HEADERS);
  res.end(JSON.stringify(data));
}

/**
 * Envía una respuesta HTML con cabeceras CORS.
 * Mismo patrón que json().
 */
export function html(res, status, content) {
  res.writeHead(status, HTML_HEADERS);
  res.end(content);
}

/**
 * Lee el body completo de un request HTTP y lo devuelve como string UTF-8.
 *
 * OPTIMIZACIÓN con Content-Length:
 *
 * Cuando el cliente envía Content-Length (casi siempre en POST con JSON),
 * sabemos exactamente cuántos bytes van a llegar. En ese caso:
 *  - Asignamos un Buffer del tamaño exacto de una sola vez (Buffer.allocUnsafe)
 *  - Copiamos cada chunk directamente en su posición (chunk.copy)
 *  - Al final hacemos .toString() sobre ese único Buffer
 *
 * Esto evita:
 *  - Crear un array [] que crece dinámicamente
 *  - Buffer.concat() que crea un TERCER buffer copiando los dos anteriores
 *
 * Imagínalo así: sin Content-Length es como llenar un vaso con una jarra
 * sin saber cuánto cabe → vas agregando de a poco y luego unes todo.
 * Con Content-Length es como saber que caben exactamente 200ml → pones
 * el vaso y llenas de una sola vez.
 *
 * Si Content-Length no viene (chunked transfer encoding, streams sin tamaño),
 * caemos al path clásico de array + concat que siempre funciona.
 *
 * Buffer.allocUnsafe vs Buffer.alloc:
 *  - alloc(n)       → asigna n bytes y los inicializa a 0 (más lento)
 *  - allocUnsafe(n) → asigna n bytes con lo que haya en memoria (más rápido)
 * Es seguro aquí porque llenamos TODOS los bytes antes de leerlos.
 */
export async function readBody(req) {
  const contentLength = parseInt(req.headers['content-length'], 10);

  if (Number.isFinite(contentLength) && contentLength > 0) {
    // Path optimizado: sabemos el tamaño exacto → un buffer, sin array intermedio.
    const buf = Buffer.allocUnsafe(contentLength);
    let offset = 0;
    for await (const chunk of req) {
      chunk.copy(buf, offset);
      offset += chunk.length;
    }
    return buf.toString('utf8');
  }

  if (contentLength === 0) return '';

  // Path clásico: tamaño desconocido (chunked transfer encoding, etc.)
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return chunks.length ? Buffer.concat(chunks).toString('utf8') : '';
}

/**
 * Lee el body y lo parsea como JSON.
 * Si el body no es JSON válido, lanza un Error con mensaje claro
 * que el caller puede atrapar y convertir en un 400.
 */
export async function parseJsonBody(req) {
  const raw = await readBody(req);
  try   { return JSON.parse(raw); }
  catch { throw new Error('El cuerpo de la solicitud no es JSON válido.'); }
}