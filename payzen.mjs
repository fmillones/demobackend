import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { config } from './config.mjs';
import { COUNTRIES } from './countries.mjs';
import { payments, addEvent } from './store.mjs';
import { cors, json, html, readBody, parseJsonBody } from './http-utils.mjs';

function payzenAuthHeader() {
  return `Basic ${Buffer.from(`${config.siteId}:${config.restApiKey}`).toString('base64')}`;
}

function publicCallback(path) {
  return config.publicUrl ? `${config.publicUrl}${path}` : undefined;
}

function buildPayzenPayload(input, orderId, country, acquirer) {
  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('El monto debe ser un número mayor que cero.');
  }

  const multiplier = country.decimals === 0 ? 1 : 100;
  const amountMinor = Math.round(amount * multiplier);
  if (!Number.isSafeInteger(amountMinor)) throw new Error('El monto no es válido.');

  const dni = String(input.dni || '').trim();
  if (dni && !/^\d{8}$/.test(dni)) throw new Error('El DNI debe tener exactamente 8 dígitos.');

  const payload = {
    amount: amountMinor,
    currency: country.currency,
    orderId,
    formAction: 'REGISTER_PAY',
    customer: { email: String(input.email || 'cliente@test.com').trim() },
    transactionOptions: {
      cardOptions: { mid: acquirer.mid || '' },
    },
  };

  if (dni) {
    payload.customer.billingDetails = { identityCode: dni, identityType: 'DNI' };
  }

  const ipn = publicCallback('/api/payzen/ipn');
  if (ipn) {
    payload.ipnTargetUrl = ipn;
    payload.urlSuccess = publicCallback('/success');
    payload.urlRefused = publicCallback('/refused');
  }

  return payload;
}

export async function createPayment(req, res) {
  if (!config.siteId || !config.restApiKey) {
    return json(res, 503, { error: 'Configura PAYZEN_SITE_ID y PAYZEN_REST_API_KEY en .env.' });
  }

  try {
    const input = await parseJsonBody(req);
    const country = COUNTRIES[input.country];
    if (!country) throw new Error('País no válido.');

    const acquirer = country.acquirers[input.acquirer];
    if (!acquirer) throw new Error('Adquirente no válido para este país.');

    const orderId = `${country.orderPrefix}-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const payload = buildPayzenPayload(input, orderId, country, acquirer);

    const response = await fetch(config.apiUrl, {
      method: 'POST',
      headers: { authorization: payzenAuthHeader(), 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const result = await response.json().catch(() => null);

    if (!response.ok || !result?.answer?.formToken) {
      const message = result?.answer?.errorMessage || result?.answer?.errorCode || 'PayZen no devolvió un formToken.';
      console.error('[PayZen] CreatePayment rechazado', { httpStatus: response.status, message });
      return json(res, 502, { error: message });
    }

    const payment = {
      orderId,
      amount: payload.amount,
      currency: country.currency,
      country: input.country,
      acquirer: input.acquirer,
      dni: input.dni || null,
      status: 'CREATED',
      createdAt: new Date().toISOString(),
      events: [],
    };
    addEvent(payment, 'CREATE_PAYMENT', { orderStatus: 'CREATED' });
    payments.unshift(payment);

    return json(res, 201, { orderId, formToken: result.answer.formToken });
  } catch (error) {
    return json(res, 400, { error: error.message || 'Solicitud inválida.' });
  }
}

function verifyPayzenSignature(answer, hash) {
  if (!answer || !hash || !config.restApiKey) return false;
  const expected = createHmac('sha256', config.restApiKey).update(answer).digest('hex');
  return hash.length === expected.length &&
    timingSafeEqual(Buffer.from(hash), Buffer.from(expected));
}

export async function receivePayzenEvent(req, res, eventType) {
  const raw = await readBody(req);
  const params = new URLSearchParams(raw);
  const answerText = params.get('kr-answer');

  let answer;
  try {
    answer = answerText ? JSON.parse(answerText) : JSON.parse(raw);
  } catch {
    answer = { raw };
  }

  const verified = verifyPayzenSignature(answerText, params.get('kr-hash'));
  const orderId = answer?.orderDetails?.orderId;
  const payment = payments.find(p => p.orderId === orderId);

  if (payment && answer?.orderStatus) payment.status = answer.orderStatus;
  addEvent(payment, eventType, answer, verified);

  if (eventType === 'IPN') {
    cors(res);
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end('OK');
  }

  const backLink = config.frontendUrl
    ? `<p><a href="${config.frontendUrl}">Volver a la aplicación</a></p>`
    : '<p>Ya puedes volver a la aplicación.</p>';
  const title = answer?.orderStatus === 'PAID' ? 'Pago aprobado' : 'Resultado del pago';
  html(res, 200, `<!doctype html><meta charset="utf-8"><title>${title}</title><h1>${title}</h1>${backLink}`);
}

export async function clientResult(req, res) {
  try {
    const answer = await parseJsonBody(req);
    const payment = payments.find(p => p.orderId === answer?.orderDetails?.orderId);
    if (payment && answer?.orderStatus) payment.status = answer.orderStatus;
    addEvent(payment, 'CLIENT_RESULT', answer, false);
    return json(res, 202, { received: true });
  } catch {
    return json(res, 400, { error: 'Resultado de cliente inválido.' });
  }
}

export async function mobileResult(req, res) {
  try {
    const payload = await parseJsonBody(req);
    const answerText = payload.krAnswer || payload['kr-answer'];
    const hash = payload.krHash || payload['kr-hash'];

    if (!answerText) return json(res, 400, { error: 'Falta kr-answer en el payload.' });

    let answer;
    try { answer = JSON.parse(answerText); }
    catch { return json(res, 400, { error: 'kr-answer no es JSON válido.' }); }

    const verified = verifyPayzenSignature(answerText, hash);
    const payment = payments.find(p => p.orderId === answer?.orderDetails?.orderId);
    if (payment && answer?.orderStatus) payment.status = answer.orderStatus;
    addEvent(payment, 'MOBILE_RESULT', answer, verified);

    return json(res, 200, { verified, orderStatus: answer?.orderStatus || null });
  } catch {
    return json(res, 400, { error: 'Resultado móvil inválido.' });
  }
}