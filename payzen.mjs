/**
 * payzen.mjs — Lógica de pagos con tarjeta y tokens vía PayZen/Lyra.
 *
 * OPTIMIZACIONES APLICADAS:
 *  1. AUTH_HEADER  → pre-calculado una vez; no más Buffer+base64 por request
 *  2. CB_*         → URLs de callback pre-construidas; no más concatenación por request
 *  3. BACK_LINK    → fragmento HTML pre-construido; no más ternario por evento
 *  4. DNI_RE       → regex compilada una vez al cargar el módulo
 *  5. paymentIndex / tokenIndex → Map para lookup O(1) en vez de array.find() O(n)
 *  6. verifyPayzenSignature → Buffer con encoding 'hex' (32 bytes vs 64)
 *  7. Multiplicador de decimales con 10 ** n (correcto para 0, 2 y 3 decimales)
 *
 * NUEVO: Charge/CreateToken — permite registrar una tarjeta sin cobrar
 * (transacción de tipo VERIFICATION, monto 0). El alias resultante
 * (paymentMethodToken) queda guardado en el registro del token.
 */

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { config, apiOrigin } from './config.mjs';
import { COUNTRIES }       from './countries.mjs';
import { payments, tokens, addEvent } from './store.mjs';
import { cors, json, html, readBody, parseJsonBody } from './http-utils.mjs';

// ─────────────────────────────────────────────────────────────────────────────
// CONSTANTES PRE-CALCULADAS AL CARGAR EL MÓDULO
//
// Todo lo que depende únicamente de `config` (que se fija en el arranque
// y no cambia) se calcula aquí: UNA sola vez, sin importar cuántos
// requests lleguen después.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Cabecera de autorización HTTP Basic para la API de PayZen.
 *
 * El original llamaba a Buffer.from().toString('base64') en CADA petición.
 * Como siteId y restApiKey no cambian, el resultado siempre es idéntico.
 * Pre-calcularlo aquí evita esa operación para siempre.
 *
 * Si las credenciales están vacías dejamos null: createPayment lo detecta
 * antes de intentar usarlo.
 */
const AUTH_HEADER = (config.siteId && config.restApiKey)
  ? `Basic ${Buffer.from(`${config.siteId}:${config.restApiKey}`).toString('base64')}`
  : null;

/**
 * URL de la API de Charge/CreateToken.
 *
 * Vive en el mismo host que Charge/CreatePayment (config.apiUrl), así que
 * la construimos a partir de apiOrigin en vez de pedir otra variable de
 * entorno: si algún día cambia el dominio de PayZen, solo se toca
 * PAYZEN_API_URL en el .env y esta URL se actualiza sola.
 *
 * Si apiOrigin quedó vacío (PAYZEN_API_URL malformada), TOKEN_API_URL
 * también queda vacío y createToken lo detecta antes de llamar a fetch().
 */
const TOKEN_API_URL = apiOrigin ? `${apiOrigin}/api-payment/V4/Charge/CreateToken` : '';

/**
 * URLs de callback que PayZen necesita para notificarnos el resultado del pago.
 * Dependen solo de config.publicUrl que no cambia → las construimos una vez.
 *
 * Si publicUrl no está configurado, los callbacks quedan undefined y PayZen
 * simplemente no intentará notificar (comportamiento idéntico al original).
 */
const CB_IPN     = config.publicUrl ? `${config.publicUrl}/api/payzen/ipn` : undefined;
const CB_SUCCESS = config.publicUrl ? `${config.publicUrl}/success`         : undefined;
const CB_REFUSED = config.publicUrl ? `${config.publicUrl}/refused`         : undefined;

/**
 * Fragmento HTML que aparece en la página de resultado (/success, /refused).
 * El original lo reconstruía en cada evento POST. Siempre es el mismo string.
 */
const BACK_LINK = config.frontendUrl
  ? `<p><a href="${config.frontendUrl}">Volver a la aplicación</a></p>`
  : '<p>Ya puedes volver a la aplicación.</p>';

/**
 * Regex del DNI peruano: exactamente 8 dígitos.
 * El original la compilaba dentro de buildPayzenPayload → una compilación
 * por cada pago creado. Aquí se compila una vez al cargar el módulo.
 */
const DNI_RE = /^\d{8}$/;

// ─────────────────────────────────────────────────────────────────────────────
// ÍNDICES (O(1) en vez de O(n))
//
// payments/tokens son arrays → payments.find(p => p.orderId === id) escanea
// todo el array cada vez. Con 500 registros en memoria, cada IPN o resultado
// de cliente hace 500 comparaciones en el peor caso.
//
// paymentIndex/tokenIndex son Map de orderId → registro. La búsqueda siempre
// es O(1) sin importar cuántos registros haya.
//
// IMPORTANTE: cualquier lugar que haga payments.unshift(p) o tokens.unshift(t)
// debe también actualizar el Map correspondiente. Aquí lo hacemos en
// createPayment y createToken.
// ─────────────────────────────────────────────────────────────────────────────

/** Índice orderId → objeto payment para búsquedas instantáneas. */
const paymentIndex = new Map(payments.map(p => [p.orderId, p]));

/** Índice orderId → objeto token para búsquedas instantáneas. */
const tokenIndex = new Map(tokens.map(t => [t.orderId, t]));

/** Busca un pago por orderId en O(1). Devuelve undefined si no existe. */
function findPayment(orderId) {
  return orderId ? paymentIndex.get(orderId) : undefined;
}

/** Busca un token por orderId en O(1). Devuelve undefined si no existe. */
function findToken(orderId) {
  return orderId ? tokenIndex.get(orderId) : undefined;
}

/**
 * Busca un orderId en AMBOS índices (pagos y tokens), porque los callbacks
 * de PayZen (IPN, /success, /refused, mobile-result) llegan al mismo sitio
 * sin importar si el orderId original vino de Charge/CreatePayment o de
 * Charge/CreateToken.
 */
function findOrderRecord(orderId) {
  return findPayment(orderId) || findToken(orderId);
}

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS PRIVADOS
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Construye el payload que se envía a la API de PayZen para crear un pago.
 *
 * @param {object} input    - Datos del formulario (amount, email, dni…)
 * @param {string} orderId  - ID único de la orden generado antes de llamar esto
 * @param {object} country  - Objeto del país desde COUNTRIES
 * @param {object} acquirer - Objeto del adquirente del país
 */
function buildPayzenPayload(input, orderId, country, acquirer) {
  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('El monto debe ser un número mayor que cero.');
  }

  /**
   * Convierte el monto a "unidades menores" que exige PayZen.
   * Ejemplos: S/ 10.50 → 1050  |  $ 5 (0 decimales) → 5
   *
   * El original usaba: decimals === 0 ? 1 : 100
   * Esto falla para monedas con 3 decimales (KWD, BHD = × 1000).
   * Con 10 ** n el cálculo es correcto para cualquier cantidad de decimales.
   *
   * ?? 2 → si decimals no está definido en el objeto país, asumimos 2 (lo más común).
   */
  const multiplier  = 10 ** (country.decimals ?? 2);
  const amountMinor = Math.round(amount * multiplier);
  if (!Number.isSafeInteger(amountMinor)) throw new Error('El monto no es válido.');

  const dni = String(input.dni || '').trim();
  // DNI_RE es la constante compilada arriba; no se recompila aquí.
  if (dni && !DNI_RE.test(dni)) throw new Error('El DNI debe tener exactamente 8 dígitos.');

  const payload = {
    amount: amountMinor,
    currency: country.currency,
    orderId,
    formAction: 'PAYMENT',
    customer: { email: String(input.email || 'cliente@test.com').trim() },
    transactionOptions: {
      cardOptions: { mid: acquirer.mid || '' },
    },
  };

  if (dni) {
    payload.customer.billingDetails = { identityCode: dni, identityType: 'DNI' };
  }

  // CB_IPN ya es undefined si publicUrl no está: no hay rama extra aquí.
  if (CB_IPN) {
    payload.ipnTargetUrl = CB_IPN;
    payload.urlSuccess   = CB_SUCCESS;
    payload.urlRefused   = CB_REFUSED;
  }

  return payload;
}

/**
 * Construye el payload para Charge/CreateToken (registro de tarjeta SIN pago).
 *
 * Según la documentación de PayZen, los campos obligatorios son:
 *  - currency
 *  - customer.email
 * y los recomendados:
 *  - orderId (ya lo generamos antes de llamar esto)
 *  - customer.reference
 *
 * A diferencia de buildPayzenPayload, aquí NO se envía `amount`: al no
 * mandar monto, PayZen crea una transacción de tipo VERIFICATION (monto 0)
 * en vez de una de tipo DEBIT.
 */
function buildTokenPayload(input, orderId, country, acquirer) {
  const email = String(input.email || '').trim();
  if (!email) throw new Error('El correo es obligatorio para crear un token.');

  const reference = String(input.reference || '').trim();

  const payload = {
    currency: country.currency,
    orderId,
    customer: { email },
    transactionOptions: {
      cardOptions: { mid: acquirer.mid || '' },
    },
  };

  if (reference) payload.customer.reference = reference;

  // Mismos callbacks que un pago normal: si llega un IPN o un
  // /success /refused, receivePayzenEvent lo va a poder ubicar
  // porque findOrderRecord() busca en pagos Y en tokens.
  if (CB_IPN) {
    payload.ipnTargetUrl = CB_IPN;
    payload.urlSuccess   = CB_SUCCESS;
    payload.urlRefused   = CB_REFUSED;
  }

  return payload;
}

/**
 * Verifica que la firma HMAC-SHA256 que envía PayZen sea legítima.
 *
 * ¿Por qué timingSafeEqual en vez de ===?
 * Con === el tiempo de comparación varía según cuántos caracteres coinciden
 * antes del primer fallo → un atacante podría medir microsegundos y adivinar
 * la firma byte a byte (timing attack). timingSafeEqual siempre tarda lo mismo
 * sin importar el resultado.
 *
 * OPTIMIZACIÓN: usamos Buffer.from(str, 'hex') en vez de Buffer.from(str).
 *  - Buffer.from(str)         → crea un buffer con los caracteres UTF-8 del hex: 64 bytes
 *  - Buffer.from(str, 'hex')  → decodifica el hex a bytes reales:              32 bytes
 * Misma comparación, la mitad de memoria. timingSafeEqual exige igual longitud,
 * y como ambos son SHA-256 siempre producen 32 bytes: la condición se cumple.
 *
 * Mantenemos el check de longitud de string como guarda rápida (evita
 * decodificar hex inválido si el hash que llega tiene un tamaño raro).
 */
function verifyPayzenSignature(answer, hash) {
  if (!answer || !hash || !config.restApiKey) return false;

  const expectedHex = createHmac('sha256', config.restApiKey).update(answer).digest('hex');

  // Guarda rápida: si las longitudes de string no coinciden, imposible que sea válido.
  // Ambos son SHA-256 en hex → siempre 64 chars; si hash tiene otro largo, es inválido.
  if (hash.length !== expectedHex.length) return false;

  return timingSafeEqual(
    Buffer.from(hash,        'hex'), // 32 bytes
    Buffer.from(expectedHex, 'hex'), // 32 bytes
  );
}

/**
 * Aplica al registro (pago o token) el resultado que trae un `answer` de
 * PayZen: el estado de la orden y, si vino, el alias de la tarjeta
 * (transactions[0].paymentMethodToken). Esto último aplica tanto a pagos
 * con REGISTER_PAY/ASK_REGISTER_PAY como a Charge/CreateToken.
 */
function applyAnswerToRecord(record, answer) {
  if (!record || !answer) return;
  if (answer.orderStatus) record.status = answer.orderStatus;
  const alias = answer.transactions?.[0]?.paymentMethodToken;
  if (alias) record.paymentMethodToken = alias;
}

// ─────────────────────────────────────────────────────────────────────────────
// HANDLERS EXPORTADOS
// ─────────────────────────────────────────────────────────────────────────────

export async function createPayment(req, res) {
  // AUTH_HEADER es null si las credenciales no están configuradas.
  if (!AUTH_HEADER) {
    return json(res, 503, { error: 'Configura PAYZEN_SITE_ID y PAYZEN_REST_API_KEY en .env.' });
  }

  try {
    const input    = await parseJsonBody(req);
    const country  = COUNTRIES[input.country];
    if (!country) throw new Error('País no válido.');

    const acquirer = country.acquirers[input.acquirer];
    if (!acquirer) throw new Error('Adquirente no válido para este país.');

    const orderId = `${country.orderPrefix}-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const payload = buildPayzenPayload(input, orderId, country, acquirer);

    const response = await fetch(config.apiUrl, {
      method: 'POST',
      // AUTH_HEADER ya está listo; no se recalcula aquí.
      headers: { authorization: AUTH_HEADER, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const result = await response.json().catch(() => null);

    if (!response.ok || !result?.answer?.formToken) {
      const message = result?.answer?.errorMessage || result?.answer?.errorCode
        || 'PayZen no devolvió un formToken.';
      console.error('[PayZen] CreatePayment rechazado', { httpStatus: response.status, message });
      return json(res, 502, { error: message });
    }

    const payment = {
      orderId,
      amount:    payload.amount,
      currency:  country.currency,
      country:   input.country,
      acquirer:  input.acquirer,
      dni:       input.dni || null,
      status:    'CREATED',
      paymentMethodToken: null,
      createdAt: new Date().toISOString(),
      events:    [],
    };
    addEvent(payment, 'CREATE_PAYMENT', { orderStatus: 'CREATED' });
    payments.unshift(payment);

    // Registramos en el índice para que los lookups futuros sean O(1).
    paymentIndex.set(orderId, payment);

    return json(res, 201, { orderId, formToken: result.answer.formToken });
  } catch (error) {
    return json(res, 400, { error: error.message || 'Solicitud inválida.' });
  }
}

/**
 * POST /api/tokens
 *
 * Crea un token de tarjeta SIN cobrar nada (Charge/CreateToken).
 * PayZen genera igualmente un formToken para mostrar el formulario
 * seguro; al terminar, la transacción es de tipo VERIFICATION
 * (monto 0) y el alias queda en transactions[0].paymentMethodToken.
 */
export async function createToken(req, res) {
  if (!AUTH_HEADER) {
    return json(res, 503, { error: 'Configura PAYZEN_SITE_ID y PAYZEN_REST_API_KEY en .env.' });
  }
  if (!TOKEN_API_URL) {
    return json(res, 503, { error: 'PAYZEN_API_URL inválida: no se pudo construir la URL de Charge/CreateToken.' });
  }

  try {
    const input    = await parseJsonBody(req);
    const country  = COUNTRIES[input.country];
    if (!country) throw new Error('País no válido.');

    const acquirer = country.acquirers[input.acquirer];
    if (!acquirer) throw new Error('Adquirente no válido para este país.');

    const orderId = `${country.orderPrefix}-TOKEN-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const payload = buildTokenPayload(input, orderId, country, acquirer);

    const response = await fetch(TOKEN_API_URL, {
      method: 'POST',
      headers: { authorization: AUTH_HEADER, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const result = await response.json().catch(() => null);

    if (!response.ok || !result?.answer?.formToken) {
      const message = result?.answer?.errorMessage || result?.answer?.errorCode
        || 'PayZen no devolvió un formToken.';
      console.error('[PayZen] CreateToken rechazado', { httpStatus: response.status, message });
      return json(res, 502, { error: message });
    }

    const token = {
      orderId,
      currency:  country.currency,
      country:   input.country,
      acquirer:  input.acquirer,
      email:     payload.customer.email,
      reference: payload.customer.reference || null,
      status:    'CREATED',
      paymentMethodToken: null,
      createdAt: new Date().toISOString(),
      events:    [],
    };
    addEvent(token, 'CREATE_TOKEN', { orderStatus: 'CREATED' });
    tokens.unshift(token);

    // Registramos en el índice para que los lookups futuros sean O(1).
    tokenIndex.set(orderId, token);

    return json(res, 201, { orderId, formToken: result.answer.formToken });
  } catch (error) {
    return json(res, 400, { error: error.message || 'Solicitud inválida.' });
  }
}

/**
 * GET /api/payments/:orderId
 *
 * Devuelve UN SOLO pago con tarjeta (con su historial de `events`,
 * incluido el IPN si ya llegó). El frontend usa esto para mostrar
 * exactamente lo que pasó con ESTE pago, en vez de traer la lista
 * completa de todos los pagos hechos desde que el servidor arrancó
 * (eso era lo que hacía parecer que los datos "no se limpiaban").
 */
export function getPayment(req, res, orderId) {
  const payment = findPayment(orderId);
  if (!payment) return json(res, 404, { error: 'Pago no encontrado.' });
  return json(res, 200, payment);
}

/**
 * GET /api/tokens/:orderId
 *
 * Igual que getPayment, pero para tokens: devuelve el registro
 * completo (incluye events, y paymentMethodToken una vez que
 * el formulario Krypton termine la verificación).
 */
export function getToken(req, res, orderId) {
  const token = findToken(orderId);
  if (!token) return json(res, 404, { error: 'Token no encontrado.' });
  return json(res, 200, token);
}

export async function receivePayzenEvent(req, res, eventType) {
  const raw    = await readBody(req);
  const params = new URLSearchParams(raw);
  const answerText = params.get('kr-answer');

  let answer;
  try {
    answer = answerText ? JSON.parse(answerText) : JSON.parse(raw);
  } catch {
    answer = { raw };
  }

  const verified = verifyPayzenSignature(answerText, params.get('kr-hash'));
  // findOrderRecord busca en pagos Y tokens → O(1) en vez de array.find() → O(n).
  const record   = findOrderRecord(answer?.orderDetails?.orderId);

  applyAnswerToRecord(record, answer);
  addEvent(record, eventType, answer, verified);

  if (eventType === 'IPN') {
    cors(res);
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end('OK');
  }

  // BACK_LINK ya está construido; no hay concatenación aquí.
  const title = answer?.orderStatus === 'PAID' ? 'Pago aprobado' : 'Resultado del pago';
  html(res, 200, `<!doctype html><meta charset="utf-8"><title>${title}</title><h1>${title}</h1>${BACK_LINK}`);
}

export async function clientResult(req, res) {
  try {
    const answer = await parseJsonBody(req);
    const record = findOrderRecord(answer?.orderDetails?.orderId);
    applyAnswerToRecord(record, answer);
    addEvent(record, 'CLIENT_RESULT', answer, false);
    return json(res, 202, { received: true });
  } catch {
    return json(res, 400, { error: 'Resultado de cliente inválido.' });
  }
}

export async function mobileResult(req, res) {
  try {
    const body       = await parseJsonBody(req);
    const answerText = body.krAnswer || body['kr-answer'];
    const hash       = body.krHash   || body['kr-hash'];

    if (!answerText) return json(res, 400, { error: 'Falta kr-answer en el payload.' });

    let answer;
    try { answer = JSON.parse(answerText); }
    catch { return json(res, 400, { error: 'kr-answer no es JSON válido.' }); }

    const verified = verifyPayzenSignature(answerText, hash);
    const record   = findOrderRecord(answer?.orderDetails?.orderId);
    applyAnswerToRecord(record, answer);
    addEvent(record, 'MOBILE_RESULT', answer, verified);

    return json(res, 200, { verified, orderStatus: answer?.orderStatus ?? null });
  } catch {
    return json(res, 400, { error: 'Resultado móvil inválido.' });
  }
}

export async function receivePayzenEvent(req, res, eventType) {
  const raw    = await readBody(req);
  const params = new URLSearchParams(raw);
  const answerText = params.get('kr-answer');

  let answer;
  try {
    answer = answerText ? JSON.parse(answerText) : JSON.parse(raw);
  } catch {
    answer = { raw };
  }

  const krHash          = params.get('kr-hash');
  const krHashAlgorithm = params.get('kr-hash-algorithm');
  const krHashKey       = params.get('kr-hash-key');

  const verified = verifyPayzenSignature(answerText, krHash);
  // findOrderRecord busca en pagos Y tokens → O(1) en vez de array.find() → O(n).
  const record   = findOrderRecord(answer?.orderDetails?.orderId);

  applyAnswerToRecord(record, answer);

  // Guardamos el answer parseado (para que el resto del código siga
  // funcionando igual) PERO además guardamos el body crudo tal cual
  // llegó y los campos de firma (kr-hash, kr-hash-algorithm,
  // kr-hash-key), que SOLO vienen en el IPN — nunca en CLIENT_RESULT.
  // Esto es lo que te permite comparar "en puro" un evento del otro.
  addEvent(record, eventType, {
    answer,
    rawBody: raw,
    krHash,
    krHashAlgorithm,
    krHashKey,
  }, verified);

  if (eventType === 'IPN') {
    cors(res);
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end('OK');
  }

  // BACK_LINK ya está construido; no hay concatenación aquí.
  const title = answer?.orderStatus === 'PAID' ? 'Pago aprobado' : 'Resultado del pago';
  html(res, 200, `<!doctype html><meta charset="utf-8"><title>${title}</title><h1>${title}</h1>${BACK_LINK}`);
}

export async function clientResult(req, res) {
  try {
    const answer = await parseJsonBody(req);
    const record = findOrderRecord(answer?.orderDetails?.orderId);
    applyAnswerToRecord(record, answer);
    // Mismo formato { answer, ... } que IPN, pero sin rawBody de form
    // ni campos de firma — porque este SÍ es JSON puro del navegador,
    // sin kr-hash (el cliente nunca conoce la clave de firma).
    addEvent(record, 'CLIENT_RESULT', { answer }, false);
    return json(res, 202, { received: true });
  } catch {
    return json(res, 400, { error: 'Resultado de cliente inválido.' });
  }
}