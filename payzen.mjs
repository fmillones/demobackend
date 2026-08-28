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
 *
 * NUEVO (IPN vs CLIENT_RESULT): receivePayzenEvent ahora guarda también
 * el body crudo (rawBody) y los campos de firma (kr-hash, kr-hash-algorithm,
 * kr-hash-key) dentro de `data`, porque esos campos SOLO existen en el IPN
 * (form-urlencoded, firmado por PayZen) y nunca en CLIENT_RESULT (JSON puro
 * que manda el navegador, sin firma). Así se puede comparar "en puro" un
 * evento contra el otro en el historial de `events`.
 */

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { config, apiOrigin } from './config.mjs';
import { COUNTRIES }       from './countries.mjs';
import { payments, tokens, addEvent } from './store.mjs';
import { cors, json, html, readBody, parseJsonBody } from './http-utils.mjs';

// ─────────────────────────────────────────────────────────────────────────────
// CONSTANTES PRE-CALCULADAS AL CARGAR EL MÓDULO
// ─────────────────────────────────────────────────────────────────────────────

const AUTH_HEADER = (config.siteId && config.restApiKey)
  ? `Basic ${Buffer.from(`${config.siteId}:${config.restApiKey}`).toString('base64')}`
  : null;

const TOKEN_API_URL = apiOrigin ? `${apiOrigin}/api-payment/V4/Charge/CreateToken` : '';

const CB_IPN     = config.publicUrl ? `${config.publicUrl}/api/payzen/ipn` : undefined;
const CB_SUCCESS = config.publicUrl ? `${config.publicUrl}/success`         : undefined;
const CB_REFUSED = config.publicUrl ? `${config.publicUrl}/refused`         : undefined;

const BACK_LINK = config.frontendUrl
  ? `<p><a href="${config.frontendUrl}">Volver a la aplicación</a></p>`
  : '<p>Ya puedes volver a la aplicación.</p>';

const DNI_RE = /^\d{8}$/;

// ─────────────────────────────────────────────────────────────────────────────
// ÍNDICES (O(1) en vez de O(n))
// ─────────────────────────────────────────────────────────────────────────────

const paymentIndex = new Map(payments.map(p => [p.orderId, p]));
const tokenIndex = new Map(tokens.map(t => [t.orderId, t]));

function findPayment(orderId) {
  return orderId ? paymentIndex.get(orderId) : undefined;
}

function findToken(orderId) {
  return orderId ? tokenIndex.get(orderId) : undefined;
}

function findOrderRecord(orderId) {
  return findPayment(orderId) || findToken(orderId);
}

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS PRIVADOS
// ─────────────────────────────────────────────────────────────────────────────

function buildPayzenPayload(input, orderId, country, acquirer) {
  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('El monto debe ser un número mayor que cero.');
  }

  const multiplier  = 10 ** (country.decimals ?? 2);
  const amountMinor = Math.round(amount * multiplier);
  if (!Number.isSafeInteger(amountMinor)) throw new Error('El monto no es válido.');

  const dni = String(input.dni || '').trim();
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

  if (CB_IPN) {
    payload.ipnTargetUrl = CB_IPN;
    payload.urlSuccess   = CB_SUCCESS;
    payload.urlRefused   = CB_REFUSED;
  }

  return payload;
}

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

  if (CB_IPN) {
    payload.ipnTargetUrl = CB_IPN;
    payload.urlSuccess   = CB_SUCCESS;
    payload.urlRefused   = CB_REFUSED;
  }

  return payload;
}

function verifyPayzenSignature(answer, hash) {
  if (!answer || !hash || !config.restApiKey) return false;

  const expectedHex = createHmac('sha256', config.restApiKey).update(answer).digest('hex');

  if (hash.length !== expectedHex.length) return false;

  return timingSafeEqual(
    Buffer.from(hash,        'hex'),
    Buffer.from(expectedHex, 'hex'),
  );
}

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

    paymentIndex.set(orderId, payment);

    return json(res, 201, { orderId, formToken: result.answer.formToken });
  } catch (error) {
    return json(res, 400, { error: error.message || 'Solicitud inválida.' });
  }
}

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

    tokenIndex.set(orderId, token);

    return json(res, 201, { orderId, formToken: result.answer.formToken });
  } catch (error) {
    return json(res, 400, { error: error.message || 'Solicitud inválida.' });
  }
}

export function getPayment(req, res, orderId) {
  const payment = findPayment(orderId);
  if (!payment) return json(res, 404, { error: 'Pago no encontrado.' });
  return json(res, 200, payment);
}

export function getToken(req, res, orderId) {
  const token = findToken(orderId);
  if (!token) return json(res, 404, { error: 'Token no encontrado.' });
  return json(res, 200, token);
}

/**
 * POST /api/payzen/ipn, POST /success, POST /refused
 *
 * Estos SIEMPRE llegan como application/x-www-form-urlencoded, con
 * kr-answer + kr-hash + kr-hash-algorithm + kr-hash-key.
 * Guardamos el crudo (rawBody) y los campos de firma junto al answer
 * ya parseado, para poder distinguir este evento de un CLIENT_RESULT
 * (que es JSON directo del navegador, sin firma).
 */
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
  const record   = findOrderRecord(answer?.orderDetails?.orderId);

  applyAnswerToRecord(record, answer);

  // Evita duplicados: si ya guardamos un IPN con el mismo kr-hash, no lo repitas.
  if (eventType === 'IPN' && record?.events?.some(e => e.type === 'IPN' && e.data?.krHash === krHash)) {
    cors(res);
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end('OK');
  }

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

  const title = answer?.orderStatus === 'PAID' ? 'Pago aprobado' : 'Resultado del pago';
  html(res, 200, `<!doctype html><meta charset="utf-8"><title>${title}</title><h1>${title}</h1>${BACK_LINK}`);
}

/**
 * POST /api/payments/client-result
 *
 * Este es JSON puro que manda el navegador (KR.onSubmit/KR.onError).
 * Nunca trae kr-hash porque el cliente no conoce PAYZEN_REST_API_KEY
 * (la clave que firma el IPN). Por eso se guarda envuelto en
 * { answer } sin los campos de firma, a diferencia de receivePayzenEvent.
 */
export async function clientResult(req, res) {
  try {
    const answer = await parseJsonBody(req);
    const record = findOrderRecord(answer?.orderDetails?.orderId);
    applyAnswerToRecord(record, answer);
    addEvent(record, 'CLIENT_RESULT', { answer }, false);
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
    addEvent(record, 'MOBILE_RESULT', { answer }, verified);

    return json(res, 200, { verified, orderStatus: answer?.orderStatus ?? null });
  } catch {
    return json(res, 400, { error: 'Resultado móvil inválido.' });
  }
}