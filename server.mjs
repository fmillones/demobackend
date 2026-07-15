 import http from 'node:http';
 import { existsSync, readFileSync } from 'node:fs';
 import { createHmac, createHash, randomUUID, timingSafeEqual } from 'node:crypto';
 import { join } from 'node:path';
 import { COUNTRIES, publicCountries } from './countries.mjs';
 
 const root = process.cwd();
 if (existsSync(join(root, '.env'))) {
   for (const line of readFileSync(join(root, '.env'), 'utf8').split(/\r?\n/)) {
     const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
     if (match && !process.env[match[1]]) process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');   }
 }
 
 const config = {
   port: Number(process.env.PORT || 3001),
   siteId: process.env.PAYZEN_SITE_ID,
   restApiKey: process.env.PAYZEN_REST_API_KEY,
   publicKey: process.env.PAYZEN_PUBLIC_KEY,
   apiUrl: process.env.PAYZEN_API_URL || 'https://api.payzen.lat/api-payment/V4/Charge/CreatePayment',
   staticUrl: process.env.PAYZEN_STATIC_URL || 'https://static.payzen.lat',
   publicUrl: (process.env.PUBLIC_URL || '').replace(/\/$/, ''),
   frontendUrl: (process.env.FRONTEND_URL || '').replace(/\/$/, ''),
   corsOrigin: process.env.CORS_ORIGIN || '*',
   atixApiKey: process.env.ATIX_API_KEY || '',
   atixBaseUrl: (process.env.ATIX_BASE_URL || 'https://gateway.atix.com.pe/PaymentGatewayJWS_Sandbox/Service1.svc').replace(/\/$/, ''),
   atixQrExpiresMin: Number(process.env.ATIX_QR_EXPIRES_MIN || 30),
   atixSecurityKey: process.env.ATIX_SECURITY_KEY || '',   // <-- agrega esto
};
 
 // El SDK móvil (Lyra.initialize) pide el "servidor" como dominio (ej. https://api.payzen.lat),
 // sin el path del webservice. Lo derivamos de PAYZEN_API_URL para no duplicar configuración.
 const apiOrigin = new URL(config.apiUrl).origin;
 
 const payments = [];
 const qrPayments = [];
 
 function cors(res) {
   res.setHeader('Access-Control-Allow-Origin', config.corsOrigin);
   res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
   res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
 }
 function json(res, status, data) { cors(res); res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(data)); }
 function html(res, status, content) { cors(res); res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' }); res.end(content); }
 async function body(req) { const chunks = []; for await (const chunk of req) chunks.push(chunk); return Buffer.concat(chunks).toString('utf8'); }
 function addEvent(payment, type, data, verified = null) {
   const entry = { at: new Date().toISOString(), type, verified, data };
   if (payment) payment.events.push(entry);
   console.log(`[PayZen] ${type}`, { orderId: payment?.orderId, verified, status: data?.orderStatus });
   return entry;
 }
 function publicCallback(path) { return config.publicUrl ? `${config.publicUrl}${path}` : undefined; }
 function authHeader() { return `Basic ${Buffer.from(`${config.siteId}:${config.restApiKey}`).toString('base64')}`; }
  function atixAuthHeader() { return `Bearer ${config.atixApiKey}`; }
 
 function createPayload(input, orderId, country, acquirer) {
   const amount = Number(input.amount);
   if (!Number.isFinite(amount) || amount <= 0) throw new Error('El monto debe ser mayor que cero.');
   const multiplier = country.decimals === 0 ? 1 : 100;
   const amountInMinorUnits = Math.round(amount * multiplier);
   if (!Number.isSafeInteger(amountInMinorUnits)) throw new Error('El monto no es válido.');
   const dni = String(input.dni || '').trim();
   if (dni && !/^\d{8}$/.test(dni)) throw new Error('El DNI debe tener 8 dígitos.');
   const payload = {
     amount: amountInMinorUnits, currency: country.currency, orderId, formAction: 'REGISTER_PAY',
     customer: { email: String(input.email || 'cliente@test.com').trim() },
     transactionOptions: {
       cardOptions: {
         mid: acquirer.mid || ''
       }
     }
   };
   if (dni) payload.customer.billingDetails = { identityCode: dni, identityType: 'DNI' };
   const ipn = publicCallback('/api/payzen/ipn');
   if (ipn) { payload.ipnTargetUrl = ipn; payload.urlSuccess = publicCallback('/success'); payload.urlRefused = publicCallback('/refused'); }
   return payload;
 }
 
 async function createPayment(req, res) {
   if (!config.siteId || !config.restApiKey) return json(res, 503, { error: 'Configura PAYZEN_SITE_ID y PAYZEN_REST_API_KEY en .env y reinicia el servidor.' });
   try {
     const input = JSON.parse(await body(req));
     const country = COUNTRIES[input.country];
     if (!country) throw new Error('País no válido.');
     const acquirer = country.acquirers[input.acquirer];
     if (!acquirer) throw new Error('Adquirente no válido para este país.');
 
     const orderId = `${country.orderPrefix}-${Date.now()}-${randomUUID().slice(0, 8)}`;
     const payload = createPayload(input, orderId, country, acquirer);
     const response = await fetch(config.apiUrl, { method: 'POST', headers: { authorization: authHeader(), 'content-type': 'application/json' }, body: JSON.stringify(payload) });
     const result = await response.json().catch(() => null);
     if (!response.ok || !result?.answer?.formToken) {
       const message = result?.answer?.errorMessage || result?.answer?.errorCode || 'PayZen no devolvió un formToken.';
       console.error('[PayZen] CreatePayment rechazado', { httpStatus: response.status, message });
       return json(res, 502, { error: message });
     }
     const payment = { orderId, amount: payload.amount, currency: country.currency, country: input.country, acquirer: input.acquirer, dni: input.dni || null, status: 'CREATED', createdAt: new Date().toISOString(), events: [] };
     addEvent(payment, 'CREATE_PAYMENT', { orderStatus: 'CREATED' }); payments.unshift(payment);
     return json(res, 201, { orderId, formToken: result.answer.formToken });
   } catch (error) { return json(res, 400, { error: error.message || 'Solicitud inválida.' }); }
 }
 
 // --- Atix QR ---
 async function createQrPayment(req, res) {
   if (!config.atixApiKey) return json(res, 503, { error: 'Configura ATIX_API_KEY en .env y reinicia el servidor.' });
   try {
     const input = JSON.parse(await body(req));
     const country = COUNTRIES[input.country];
     if (!country) throw new Error('País no válido.');
     const acquirer = country.acquirers[input.acquirer];
     if (!acquirer) throw new Error('Adquirente no válido para este país.');
 
     const amount = Number(input.amount);
     if (!Number.isFinite(amount) || amount <= 0) throw new Error('El monto debe ser mayor que cero.');
     const dni = String(input.dni || '').trim();
     if (dni && !/^\d{8}$/.test(dni)) throw new Error('El DNI debe tener 8 dígitos.');
 
     const reference = `${country.orderPrefix}-QR-${Date.now()}-${randomUUID().slice(0, 8)}`;
     const payload = { amount, reference, expiresIn: config.atixQrExpiresMin };
 
     const response = await fetch(`${config.atixBaseUrl}/transactions/qr`, {
       method: 'POST',
       headers: { authorization: atixAuthHeader(), 'content-type': 'application/json' },
       body: JSON.stringify(payload)
     });
     const result = await response.json().catch(() => null);
     if (!response.ok || !result?.transactionId || !result?.qrHash) {
       const message = result?.message || result?.error || 'Atix no devolvió un QR válido.';
       console.error('[Atix] QR rechazado', { httpStatus: response.status, message });
       return json(res, 502, { error: message });
     }
 
     const qrPayment = {
       reference, transactionId: result.transactionId, amount, currency: country.currency,
       country: input.country, acquirer: input.acquirer, dni: dni || null,
       status: 'PENDING', expiresAt: result.expiresAt, createdAt: new Date().toISOString(), events: []
     };
     addEvent(qrPayment, 'CREATE_QR', { orderStatus: 'PENDING' });
     qrPayments.unshift(qrPayment);
 
     return json(res, 201, { transactionId: result.transactionId, reference, expiresAt: result.expiresAt, qrHash: result.qrHash });
   } catch (error) { return json(res, 400, { error: error.message || 'Solicitud inválida.' }); }
 }
 
 async function queryQrPayment(req, res, transactionId) {
   if (!config.atixApiKey) return json(res, 503, { error: 'Configura ATIX_API_KEY en .env y reinicia el servidor.' });
   if (!/^\d+$/.test(String(transactionId))) return json(res, 400, { error: 'transactionId no válido.' });
   try {
     const response = await fetch(`${config.atixBaseUrl}/transactions/${transactionId}`, {
       method: 'GET',
       headers: { authorization: atixAuthHeader() }
     });
     const result = await response.json().catch(() => null);
     if (!response.ok || !result) {
       return json(res, 502, { error: 'No se pudo consultar la transacción en Atix.' });
     }
 
     const qrPayment = qrPayments.find(item => String(item.transactionId) === String(transactionId));
     if (qrPayment) {
       qrPayment.status = result.resultCode === '00' ? 'PAID' : (result.resultCode ? 'REJECTED' : 'PENDING');
       addEvent(qrPayment, 'QUERY_QR', result);
     }
 
     return json(res, 200, { transactionId: result.transactionId, reference: result.reference, resultCode: result.resultCode || null, expiresAt: result.expiresAt, qrHash: result.qrHash || null, approved: result.resultCode === '00' });
   } catch (error) { return json(res, 400, { error: error.message || 'Solicitud inválida.' }); }
 }
 
 function verifyAnswer(answer, hash) {
   if (!answer || !hash || !config.restApiKey) return false;
   const expected = createHmac('sha256', config.restApiKey).update(answer).digest('hex');
   return hash.length === expected.length && timingSafeEqual(Buffer.from(hash), Buffer.from(expected));
 }
 async function receivePayzenEvent(req, res, eventType) {
   const raw = await body(req);
   const params = new URLSearchParams(raw);
   const answerText = params.get('kr-answer');
   let answer;
   try { answer = answerText ? JSON.parse(answerText) : JSON.parse(raw); } catch { answer = { raw }; }
   const verified = verifyAnswer(answerText, params.get('kr-hash'));
   const orderId = answer?.orderDetails?.orderId;
   const payment = payments.find(item => item.orderId === orderId);
   if (payment && answer?.orderStatus) payment.status = answer.orderStatus;
   addEvent(payment, eventType, answer, verified);
   if (eventType === 'IPN') { cors(res); res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('OK'); }
   const backLink = config.frontendUrl ? `<p><a href="${config.frontendUrl}">Volver a la aplicación</a></p>` : '<p>Ya puedes volver a la aplicación.</p>';
   html(res, 200, `<!doctype html><meta charset="utf-8"><title>Pago PayZen</title><h1>${answer?.orderStatus === 'PAID' ? 'Pago aprobado' : 'Resultado del pago'}</h1>${backLink}`);
 }
 async function clientResult(req, res) {
   try {
     const answer = JSON.parse(await body(req));
     const payment = payments.find(item => item.orderId === answer?.orderDetails?.orderId);
     if (payment && answer?.orderStatus) payment.status = answer.orderStatus;
     addEvent(payment, 'CLIENT_RESULT', answer, false);
     json(res, 202, { received: true });
   } catch { json(res, 400, { error: 'Resultado de cliente inválido.' }); }
 }
 
 async function mobileResult(req, res) {
   try {
     const payload = JSON.parse(await body(req));
     const answerText = payload.krAnswer || payload['kr-answer'];
     const hash = payload.krHash || payload['kr-hash'];
     if (!answerText) return json(res, 400, { error: 'Falta kr-answer en el payload.' });
 
     let answer;
     try { answer = JSON.parse(answerText); } catch { return json(res, 400, { error: 'kr-answer no es JSON válido.' }); }
 
     const verified = verifyAnswer(answerText, hash);
     const orderId = answer?.orderDetails?.orderId;
     const payment = payments.find(item => item.orderId === orderId);
     if (payment && answer?.orderStatus) payment.status = answer.orderStatus;
     addEvent(payment, 'MOBILE_RESULT', answer, verified);
 
     return json(res, 200, { verified, orderStatus: answer?.orderStatus || null });
   } catch { json(res, 400, { error: 'Resultado móvil inválido.' }); }
 }

 function verifyAtixSignature(event, reference, resultCode, receivedSignature) {
  if (!config.atixSecurityKey) return false;
  const raw = `${event}${reference}${resultCode}${config.atixSecurityKey}`;
  const expected = createHash('sha256').update(raw).digest('hex');
  try {
    return timingSafeEqual(Buffer.from(expected), Buffer.from(receivedSignature));
  } catch { return false; }
}

async function receiveAtixWebhook(req, res) {
  const raw = await body(req);
  let payload;
  try { payload = JSON.parse(raw); } catch { return json(res, 400, { error: 'Body no es JSON válido.' }); }

  const { event, signature, data: wData } = payload;
  const reference = wData?.reference;
  const resultCode = wData?.result_transaction_code;

  console.log('[Atix Webhook] Recibido', { event, reference, resultCode, signature });

  const verified = verifyAtixSignature(event, reference, resultCode, signature || '');
  if (!verified) {
    console.warn('[Atix Webhook] Firma inválida — rechazado');
    return json(res, 401, { error: 'Firma inválida.' });
  }

  const qrPayment = qrPayments.find(item => item.reference === reference);
  if (qrPayment) {
    qrPayment.status = resultCode === '00' ? 'PAID' : 'REJECTED';
    addEvent(qrPayment, 'ATIX_WEBHOOK', { event, resultCode, reference }, verified);
    console.log(`[Atix Webhook] Transacción actualizada | ref: ${reference} | status: ${qrPayment.status}`);
  } else {
    console.warn('[Atix Webhook] Referencia no encontrada en memoria', { reference });
  }

  return json(res, 200, { received: true });
}
 
 http.createServer(async (req, res) => {
   const url = new URL(req.url, `http://${req.headers.host}`);
   if (req.method === 'OPTIONS') { cors(res); res.writeHead(204); return res.end(); }
   if (req.method === 'GET' && url.pathname === '/api/config') return json(res, 200, { publicKey: config.publicKey || null, staticUrl: config.staticUrl, apiOrigin });
   if (req.method === 'GET' && url.pathname === '/api/countries') return json(res, 200, publicCountries());
   if (req.method === 'GET' && url.pathname === '/api/payments') return json(res, 200, payments);
   if (req.method === 'POST' && url.pathname === '/api/payments') return createPayment(req, res);
   if (req.method === 'POST' && url.pathname === '/api/payments/qr') return createQrPayment(req, res);
   if (req.method === 'POST' && url.pathname === '/api/atix/webhook') return receiveAtixWebhook(req, res);
   if (req.method === 'GET' && url.pathname.startsWith('/api/payments/qr/')) return queryQrPayment(req, res, url.pathname.split('/').pop());
   if (req.method === 'POST' && url.pathname === '/api/payments/client-result') return clientResult(req, res);
   if (req.method === 'POST' && url.pathname === '/api/payments/mobile-result') return mobileResult(req, res);
   if (req.method === 'POST' && url.pathname === '/api/payzen/ipn') return receivePayzenEvent(req, res, 'IPN');
   if (req.method === 'POST' && url.pathname === '/success') return receivePayzenEvent(req, res, 'SUCCESS_CALLBACK');
   if (req.method === 'POST' && url.pathname === '/refused') return receivePayzenEvent(req, res, 'REFUSED_CALLBACK');
   json(res, 404, { error: 'No encontrado' });
 }).listen(config.port, () => console.log(`Backend (API) disponible en http://localhost:${config.port}`));