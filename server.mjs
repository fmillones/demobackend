/**
 * server.mjs — Backend unificado para demo Lyra/PayZen + Atix QR
 *
 * Responsabilidades:
 *  - Crear pagos con tarjeta vía PayZen (Charge/CreatePayment)
 *  - Crear y consultar pagos QR vía Atix
 *  - Recibir IPN/callbacks de PayZen y webhooks de Atix
 *  - Exponer configuración pública al frontend
 *
 * Almacenamiento: en memoria (arrays). En producción reemplazar por base de datos.
 */

import http from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { createHmac, createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { COUNTRIES, publicCountries } from './countries.mjs';

// ─── Carga de variables de entorno ───────────────────────────────────────────
// Solo se usa en desarrollo local. En producción (Render, Railway, etc.)
// las variables se configuran directamente en el panel del proveedor.
const root = process.cwd();
if (existsSync(join(root, '.env'))) {
  for (const line of readFileSync(join(root, '.env'), 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    // No sobreescribir variables ya definidas en el entorno del sistema
    if (match && !process.env[match[1]]) {
      process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
    }
  }
}

// ─── Configuración central ────────────────────────────────────────────────────
// Todas las variables de entorno se leen aquí una sola vez.
// Nunca leer process.env directamente fuera de este bloque.
const config = {
  port:             Number(process.env.PORT || 3001),

  // PayZen / Lyra
  siteId:           process.env.PAYZEN_SITE_ID        || '',
  restApiKey:       process.env.PAYZEN_REST_API_KEY   || '',
  publicKey:        process.env.PAYZEN_PUBLIC_KEY     || '',
  apiUrl:           process.env.PAYZEN_API_URL        || 'https://api.payzen.lat/api-payment/V4/Charge/CreatePayment',
  staticUrl:        process.env.PAYZEN_STATIC_URL     || 'https://static.payzen.lat',

  // URLs públicas de este backend (necesarias para IPN y callbacks de PayZen)
  publicUrl:        (process.env.PUBLIC_URL    || '').replace(/\/$/, ''),
  frontendUrl:      (process.env.FRONTEND_URL  || '').replace(/\/$/, ''),
  corsOrigin:       process.env.CORS_ORIGIN           || '*',

  // Atix (pagos QR)
  atixApiKey:       process.env.ATIX_API_KEY          || '',
  atixBaseUrl:      (process.env.ATIX_BASE_URL || 'https://gateway.atix.com.pe/PaymentGatewayJWS_Sandbox/Service1.svc').replace(/\/$/, ''),
  atixQrExpiresMin: Number(process.env.ATIX_QR_EXPIRES_MIN || 30),
  atixSecurityKey:  process.env.ATIX_SECURITY_KEY     || '',
};

// El SDK móvil de Lyra necesita solo el origen (sin path).
// Lo derivamos de PAYZEN_API_URL para no duplicar configuración.
const apiOrigin = new URL(config.apiUrl).origin;

// ─── Almacenamiento en memoria ────────────────────────────────────────────────
// Los arrays crecen sin límite durante la vida del proceso — aceptable para demo.
const payments   = []; // Pagos con tarjeta PayZen
const qrPayments = []; // Pagos QR Atix

// ─── Utilidades HTTP ──────────────────────────────────────────────────────────

/** Agrega las cabeceras CORS a la respuesta. */
function cors(res) {
  res.setHeader('Access-Control-Allow-Origin',  config.corsOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

/** Envía una respuesta JSON con las cabeceras correctas. */
function json(res, status, data) {
  cors(res);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

/** Envía una respuesta HTML (usada en los callbacks de PayZen). */
function html(res, status, content) {
  cors(res);
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
  res.end(content);
}

/** Lee el body completo del request como string UTF-8. */
async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

/** Parsea el body JSON del request. Lanza si el JSON es inválido. */
async function parseJsonBody(req) {
  const raw = await readBody(req);
  try { return JSON.parse(raw); }
  catch { throw new Error('El cuerpo de la solicitud no es JSON válido.'); }
}

// ─── Auditoría de eventos ─────────────────────────────────────────────────────

/**
 * Registra un evento en el historial del pago y en los logs del servidor.
 * Funciona tanto para pagos con tarjeta (orderId) como para QR (reference/transactionId).
 */
function addEvent(payment, type, data, verified = null) {
  const entry = { at: new Date().toISOString(), type, verified, data };
  if (payment) payment.events.push(entry);

  const id = payment?.orderId || payment?.reference || payment?.transactionId || '?';
  const status = data?.orderStatus || data?.resultCode || data?.status || '-';
  console.log(`[Event] ${type} | id: ${id} | status: ${status} | verified: ${verified}`);
  return entry;
}

// ─── Helpers de autenticación ─────────────────────────────────────────────────

/** Cabecera Basic Auth para la API REST de PayZen. */
function payzenAuthHeader() {
  return `Basic ${Buffer.from(`${config.siteId}:${config.restApiKey}`).toString('base64')}`;
}

/** Cabecera Bearer para la API de Atix. */
function atixAuthHeader() {
  return `Bearer ${config.atixApiKey}`;
}

/** URL pública absoluta para callbacks de PayZen (IPN, success, refused). */
function publicCallback(path) {
  return config.publicUrl ? `${config.publicUrl}${path}` : undefined;
}

// ─── PayZen: pago con tarjeta ─────────────────────────────────────────────────

/**
 * Construye el payload para Charge/CreatePayment de PayZen.
 * Convierte el monto a unidades menores (centavos) según el país.
 */
function buildPayzenPayload(input, orderId, country, acquirer) {
  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('El monto debe ser un número mayor que cero.');
  }

  // CLP y otras monedas sin decimales usan multiplicador 1; el resto usa 100.
  const multiplier = country.decimals === 0 ? 1 : 100;
  const amountMinor = Math.round(amount * multiplier);
  if (!Number.isSafeInteger(amountMinor)) throw new Error('El monto no es válido.');

  const dni = String(input.dni || '').trim();
  if (dni && !/^\d{8}$/.test(dni)) throw new Error('El DNI debe tener exactamente 8 dígitos.');

  const payload = {
    amount:      amountMinor,
    currency:    country.currency,
    orderId,
    formAction:  'REGISTER_PAY', //mejorar
    customer:    { email: String(input.email || 'cliente@test.com').trim() },
    transactionOptions: {
      cardOptions: { mid: acquirer.mid || '' },
    },
  };

  if (dni) {
    payload.customer.billingDetails = { identityCode: dni, identityType: 'DNI' };
  }

  // Solo se incluyen los callbacks si PUBLIC_URL está configurado.
  const ipn = publicCallback('/api/payzen/ipn');
  if (ipn) {
    payload.ipnTargetUrl = ipn;
    payload.urlSuccess   = publicCallback('/success');
    payload.urlRefused   = publicCallback('/refused');
  }

  return payload;
}

/**
 * POST /api/payments
 * Crea un pago con tarjeta en PayZen y devuelve el formToken al frontend.
 */
async function createPayment(req, res) {
  if (!config.siteId || !config.restApiKey) {
    return json(res, 503, { error: 'Configura PAYZEN_SITE_ID y PAYZEN_REST_API_KEY en .env.' });
  }

  try {
    const input   = await parseJsonBody(req);
    const country = COUNTRIES[input.country];
    if (!country) throw new Error('País no válido.');

    const acquirer = country.acquirers[input.acquirer];
    if (!acquirer) throw new Error('Adquirente no válido para este país.');

    const orderId = `${country.orderPrefix}-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const payload = buildPayzenPayload(input, orderId, country, acquirer);

    const response = await fetch(config.apiUrl, {
      method:  'POST',
      headers: { authorization: payzenAuthHeader(), 'content-type': 'application/json' },
      body:    JSON.stringify(payload),
    });
    const result = await response.json().catch(() => null);

    if (!response.ok || !result?.answer?.formToken) {
      const message = result?.answer?.errorMessage || result?.answer?.errorCode || 'PayZen no devolvió un formToken.';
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
      createdAt: new Date().toISOString(),
      events:    [],
    };
    addEvent(payment, 'CREATE_PAYMENT', { orderStatus: 'CREATED' });
    payments.unshift(payment);

    return json(res, 201, { orderId, formToken: result.answer.formToken });
  } catch (error) {
    return json(res, 400, { error: error.message || 'Solicitud inválida.' });
  }
}

// ─── Atix: pagos QR ───────────────────────────────────────────────────────────

/**
 * POST /api/payments/qr
 * Solicita a Atix la generación de un código QR de pago.
 * Devuelve transactionId, reference, expiresAt y qrHash al frontend.
 */
async function createQrPayment(req, res) {
  if (!config.atixApiKey) {
    return json(res, 503, { error: 'Configura ATIX_API_KEY en .env.' });
  }

  try {
    const input   = await parseJsonBody(req);
    const country = COUNTRIES[input.country];
    if (!country) throw new Error('País no válido.');

    const acquirer = country.acquirers[input.acquirer];
    if (!acquirer) throw new Error('Adquirente no válido para este país.');

    const amount = Number(input.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error('El monto debe ser un número mayor que cero.');
    }

    const dni = String(input.dni || '').trim();
    if (dni && !/^\d{8}$/.test(dni)) throw new Error('El DNI debe tener exactamente 8 dígitos.');

    // La referencia debe ser única por transacción
    const reference = `${country.orderPrefix}-QR-${Date.now()}-${randomUUID().slice(0, 8)}`;

    const response = await fetch(`${config.atixBaseUrl}/transactions/qr`, {
      method:  'POST',
      headers: { authorization: atixAuthHeader(), 'content-type': 'application/json' },
      body:    JSON.stringify({ amount, reference, expiresIn: config.atixQrExpiresMin }),
    });
    const result = await response.json().catch(() => null);

    if (!response.ok || !result?.transactionId || !result?.qrHash) {
      const message = result?.message || result?.error || 'Atix no devolvió un QR válido.';
      console.error('[Atix] QR rechazado', { httpStatus: response.status, message });
      return json(res, 502, { error: message });
    }

    const qrPayment = {
      reference,
      transactionId: result.transactionId,
      amount,
      currency:  country.currency,
      country:   input.country,
      acquirer:  input.acquirer,
      dni:       dni || null,
      status:    'PENDING',
      expiresAt: result.expiresAt,
      createdAt: new Date().toISOString(),
      events:    [],
    };
    addEvent(qrPayment, 'CREATE_QR', { status: 'PENDING' });
    qrPayments.unshift(qrPayment);

    return json(res, 201, {
      transactionId: result.transactionId,
      reference,
      expiresAt:     result.expiresAt,
      qrHash:        result.qrHash,
    });
  } catch (error) {
    return json(res, 400, { error: error.message || 'Solicitud inválida.' });
  }
}

/**
 * GET /api/payments/qr/:transactionId
 * Consulta el estado de un pago QR directamente en Atix.
 * El frontend llama este endpoint manualmente (sin polling automático).
 */
async function queryQrPayment(req, res, transactionId) {
  if (!config.atixApiKey) {
    return json(res, 503, { error: 'Configura ATIX_API_KEY en .env.' });
  }
  if (!/^\d+$/.test(String(transactionId))) {
    return json(res, 400, { error: 'transactionId debe ser numérico.' });
  }

  try {
    const response = await fetch(`${config.atixBaseUrl}/transactions/${transactionId}`, {
      method:  'GET',
      headers: { authorization: atixAuthHeader() },
    });
    const result = await response.json().catch(() => null);

    if (!response.ok || !result) {
      return json(res, 502, { error: 'No se pudo consultar la transacción en Atix.' });
    }

    // Actualizar estado local si la transacción existe en memoria
    const qrPayment = qrPayments.find(p => String(p.transactionId) === String(transactionId));
    if (qrPayment) {
      qrPayment.status = result.resultCode === '00' ? 'PAID'
        : result.resultCode ? 'REJECTED'
        : 'PENDING';
      addEvent(qrPayment, 'QUERY_QR', result);
    }

    return json(res, 200, {
      transactionId: result.transactionId,
      reference:     result.reference,
      resultCode:    result.resultCode || null,
      expiresAt:     result.expiresAt,
      qrHash:        result.qrHash    || null,
      approved:      result.resultCode === '00',
    });
  } catch (error) {
    return json(res, 400, { error: error.message || 'Solicitud inválida.' });
  }
}

// ─── Atix: webhook ────────────────────────────────────────────────────────────

/**
 * Verifica la firma HMAC-SHA256 del webhook de Atix.
 * Fórmula: SHA256(event + reference + result_transaction_code + security_key)
 * Se usa timingSafeEqual para evitar ataques de timing.
 */
function verifyAtixSignature(event, reference, resultCode, receivedSignature) {
  if (!config.atixSecurityKey || !receivedSignature) return false;
  const raw      = `${event}${reference}${resultCode}${config.atixSecurityKey}`;
  const expected = createHash('sha256').update(raw).digest('hex');
  try {
    return timingSafeEqual(Buffer.from(expected), Buffer.from(receivedSignature));
  } catch {
    // timingSafeEqual lanza si los buffers tienen distinto tamaño
    return false;
  }
}

/**
 * POST /api/atix/webhook
 * Recibe notificaciones de pago de Atix. Atix llama este endpoint
 * cuando un usuario completa o falla un pago QR.
 * Requiere que la URL esté registrada en el dashboard de Atix.
 */
async function receiveAtixWebhook(req, res) {
  let payload;
  try {
    payload = JSON.parse(await readBody(req));
  } catch {
    return json(res, 400, { error: 'Body no es JSON válido.' });
  }

  const { event, signature, data: wData } = payload;
  const reference  = wData?.reference;
  const resultCode = wData?.result_transaction_code;

  console.log('[Atix Webhook] Recibido', { event, reference, resultCode });

  // Rechazar si la firma no es válida — posible intento de spoofing
  const verified = verifyAtixSignature(event, reference, resultCode, signature || '');
  if (!verified) {
    console.warn('[Atix Webhook] Firma inválida — solicitud rechazada');
    return json(res, 401, { error: 'Firma inválida.' });
  }

  // Buscar y actualizar el pago en memoria
  const qrPayment = qrPayments.find(p => p.reference === reference);
  if (qrPayment) {
    qrPayment.status = resultCode === '00' ? 'PAID' : 'REJECTED';
    addEvent(qrPayment, 'ATIX_WEBHOOK', { event, resultCode, reference }, true);
    console.log(`[Atix Webhook] Pago actualizado | ref: ${reference} | status: ${qrPayment.status}`);
  } else {
    // Puede ocurrir si el backend se reinició y perdió el estado en memoria
    console.warn('[Atix Webhook] Referencia no encontrada en memoria', { reference });
  }

  // Atix espera HTTP 200 para confirmar recepción
  return json(res, 200, { received: true });
}

// ─── PayZen: callbacks y resultados ──────────────────────────────────────────

/**
 * Verifica la firma HMAC-SHA256 de los eventos de PayZen (IPN y callbacks).
 * Se compara con timingSafeEqual para evitar ataques de timing.
 */
function verifyPayzenSignature(answer, hash) {
  if (!answer || !hash || !config.restApiKey) return false;
  const expected = createHmac('sha256', config.restApiKey).update(answer).digest('hex');
  return hash.length === expected.length &&
    timingSafeEqual(Buffer.from(hash), Buffer.from(expected));
}

/**
 * POST /api/payzen/ipn  →  eventType = 'IPN'
 * POST /success         →  eventType = 'SUCCESS_CALLBACK'
 * POST /refused         →  eventType = 'REFUSED_CALLBACK'
 *
 * PayZen envía el resultado del pago como form-urlencoded con kr-answer y kr-hash.
 * IPN responde text/plain 'OK'; los callbacks responden HTML para el navegador del usuario.
 */
async function receivePayzenEvent(req, res, eventType) {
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
  const orderId  = answer?.orderDetails?.orderId;
  const payment  = payments.find(p => p.orderId === orderId);

  if (payment && answer?.orderStatus) payment.status = answer.orderStatus;
  addEvent(payment, eventType, answer, verified);

  if (eventType === 'IPN') {
    cors(res);
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end('OK');
  }

  // Para los callbacks HTTP (success/refused), renderizar página HTML mínima
  const backLink = config.frontendUrl
    ? `<p><a href="${config.frontendUrl}">Volver a la aplicación</a></p>`
    : '<p>Ya puedes volver a la aplicación.</p>';
  const title = answer?.orderStatus === 'PAID' ? 'Pago aprobado' : 'Resultado del pago';
  html(res, 200, `<!doctype html><meta charset="utf-8"><title>${title}</title><h1>${title}</h1>${backLink}`);
}

/**
 * POST /api/payments/client-result
 * El frontend envía el resultado del pago que recibió directamente de KR.onSubmit/onError.
 * Permite registrar en el backend lo que ocurrió en el browser, incluso sin IPN.
 */
async function clientResult(req, res) {
  try {
    const answer  = await parseJsonBody(req);
    const payment = payments.find(p => p.orderId === answer?.orderDetails?.orderId);
    if (payment && answer?.orderStatus) payment.status = answer.orderStatus;
    addEvent(payment, 'CLIENT_RESULT', answer, false);
    return json(res, 202, { received: true });
  } catch {
    return json(res, 400, { error: 'Resultado de cliente inválido.' });
  }
}

/**
 * POST /api/payments/mobile-result
 * El SDK móvil de Lyra envía kr-answer y kr-hash como JSON.
 * Verifica la firma y registra el resultado igual que un IPN.
 */
async function mobileResult(req, res) {
  try {
    const payload    = await parseJsonBody(req);
    const answerText = payload.krAnswer || payload['kr-answer'];
    const hash       = payload.krHash   || payload['kr-hash'];

    if (!answerText) return json(res, 400, { error: 'Falta kr-answer en el payload.' });

    let answer;
    try { answer = JSON.parse(answerText); }
    catch { return json(res, 400, { error: 'kr-answer no es JSON válido.' }); }

    const verified = verifyPayzenSignature(answerText, hash);
    const payment  = payments.find(p => p.orderId === answer?.orderDetails?.orderId);
    if (payment && answer?.orderStatus) payment.status = answer.orderStatus;
    addEvent(payment, 'MOBILE_RESULT', answer, verified);

    return json(res, 200, { verified, orderStatus: answer?.orderStatus || null });
  } catch {
    return json(res, 400, { error: 'Resultado móvil inválido.' });
  }
}

// ─── Router ───────────────────────────────────────────────────────────────────

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const { method } = req;
  const { pathname } = url;

  // Preflight CORS — los navegadores lo envían antes de POST cross-origin
  if (method === 'OPTIONS') {
    cors(res);
    res.writeHead(204);
    return res.end();
  }

  // ── Configuración pública (frontend la necesita para inicializar KR) ────────
  if (method === 'GET'  && pathname === '/api/config')    return json(res, 200, { publicKey: config.publicKey || null, staticUrl: config.staticUrl, apiOrigin });
  if (method === 'GET'  && pathname === '/api/countries') return json(res, 200, publicCountries());
  if (method === 'GET'  && pathname === '/api/payments')  return json(res, 200, payments);
  if (req.method === 'GET' && url.pathname === '/api/payments/qr') return json(res, 200, qrPayments);

  // ── Pagos con tarjeta PayZen ────────────────────────────────────────────────
  if (method === 'POST' && pathname === '/api/payments')               return createPayment(req, res);
  if (method === 'POST' && pathname === '/api/payments/client-result') return clientResult(req, res);
  if (method === 'POST' && pathname === '/api/payments/mobile-result') return mobileResult(req, res);

  // ── Pagos QR Atix ───────────────────────────────────────────────────────────
  if (method === 'POST' && pathname === '/api/payments/qr')            return createQrPayment(req, res);
  if (method === 'POST' && pathname === '/api/atix/webhook')           return receiveAtixWebhook(req, res);
  if (method === 'GET'  && pathname.startsWith('/api/payments/qr/'))   return queryQrPayment(req, res, pathname.split('/').pop());

  // ── Callbacks de PayZen (IPN server-to-server y redirects del navegador) ────
  if (method === 'POST' && pathname === '/api/payzen/ipn') return receivePayzenEvent(req, res, 'IPN');
  if (method === 'POST' && pathname === '/success')        return receivePayzenEvent(req, res, 'SUCCESS_CALLBACK');
  if (method === 'POST' && pathname === '/refused')        return receivePayzenEvent(req, res, 'REFUSED_CALLBACK');

  return json(res, 404, { error: 'Ruta no encontrada.' });

}).listen(config.port, () => {
  console.log(`[Server] Backend disponible en http://localhost:${config.port}`);
  console.log(`[Server] PayZen site: ${config.siteId || '⚠ no configurado'}`);
  console.log(`[Server] Atix sandbox: ${config.atixBaseUrl}`);
  console.log(`[Server] Webhook URL pública: ${config.publicUrl}/api/atix/webhook` || '⚠ PUBLIC_URL no configurado');
});