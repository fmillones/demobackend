import { createHash, timingSafeEqual, randomUUID } from 'node:crypto';
import { config } from './config.mjs';
import { COUNTRIES } from './countries.mjs';
import { qrPayments, addEvent } from './store.mjs';
import { json, readBody } from './http-utils.mjs';

function atixAuthHeader() {
  return `Bearer ${config.atixApiKey}`;
}

export async function createQrPayment(req, res) {
  if (!config.atixApiKey) {
    return json(res, 503, { error: 'Configura ATIX_API_KEY en .env.' });
  }

  try {
    const input = JSON.parse(await readBody(req));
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

    const reference = `${country.orderPrefix}-QR-${Date.now()}-${randomUUID().slice(0, 8)}`;

    const response = await fetch(`${config.atixBaseUrl}/transactions/qr`, {
      method: 'POST',
      headers: { authorization: atixAuthHeader(), 'content-type': 'application/json' },
      body: JSON.stringify({ amount, reference, expiresIn: config.atixQrExpiresMin }),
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
      currency: country.currency,
      country: input.country,
      acquirer: input.acquirer,
      dni: dni || null,
      status: 'PENDING',
      expiresAt: result.expiresAt,
      createdAt: new Date().toISOString(),
      events: [],
    };
    addEvent(qrPayment, 'CREATE_QR', { status: 'PENDING' });
    qrPayments.unshift(qrPayment);

    return json(res, 201, {
      transactionId: result.transactionId,
      reference,
      expiresAt: result.expiresAt,
      qrHash: result.qrHash,
    });
  } catch (error) {
    return json(res, 400, { error: error.message || 'Solicitud inválida.' });
  }
}

export async function queryQrPayment(req, res, transactionId) {
  if (!config.atixApiKey) {
    return json(res, 503, { error: 'Configura ATIX_API_KEY en .env.' });
  }
  if (!/^\d+$/.test(String(transactionId))) {
    return json(res, 400, { error: 'transactionId debe ser numérico.' });
  }

  try {
    const response = await fetch(`${config.atixBaseUrl}/transactions/${transactionId}`, {
      method: 'GET',
      headers: { authorization: atixAuthHeader() },
    });
    const result = await response.json().catch(() => null);

    if (!response.ok || !result) {
      return json(res, 502, { error: 'No se pudo consultar la transacción en Atix.' });
    }

    const qrPayment = qrPayments.find(p => String(p.transactionId) === String(transactionId));
    if (qrPayment) {
      qrPayment.status = result.resultCode === '00' ? 'PAID'
        : result.resultCode ? 'REJECTED'
        : 'PENDING';
      addEvent(qrPayment, 'QUERY_QR', result);
    }

    return json(res, 200, {
      transactionId: result.transactionId,
      reference: result.reference,
      resultCode: result.resultCode || null,
      expiresAt: result.expiresAt,
      qrHash: result.qrHash || null,
      approved: result.resultCode === '00',
    });
  } catch (error) {
    return json(res, 400, { error: error.message || 'Solicitud inválida.' });
  }
}

function verifyAtixSignature(event, reference, resultCode, receivedSignature) {
  if (!config.atixSecurityKey || !receivedSignature) return false;
  const raw = `${event}${reference}${resultCode}${config.atixSecurityKey}`;
  const expected = createHash('sha256').update(raw).digest('hex');
  try {
    return timingSafeEqual(Buffer.from(expected), Buffer.from(receivedSignature));
  } catch {
    return false;
  }
}

export async function receiveAtixWebhook(req, res) {
  let payload;
  try {
    payload = JSON.parse(await readBody(req));
  } catch {
    return json(res, 400, { error: 'Body no es JSON válido.' });
  }

  const { event, signature, data: wData } = payload;
  const reference = wData?.reference;
  const resultCode = wData?.result_transaction_code;

  console.log('[Atix Webhook] Recibido', { event, reference, resultCode });

  const verified = verifyAtixSignature(event, reference, resultCode, signature || '');
  if (!verified) {
    console.warn('[Atix Webhook] Firma inválida — solicitud rechazada');
    return json(res, 401, { error: 'Firma inválida.' });
  }

  const qrPayment = qrPayments.find(p => p.reference === reference);
  if (qrPayment) {
    qrPayment.status = resultCode === '00' ? 'PAID' : 'REJECTED';
    addEvent(qrPayment, 'ATIX_WEBHOOK', { event, resultCode, reference }, true);
    console.log(`[Atix Webhook] Pago actualizado | ref: ${reference} | status: ${qrPayment.status}`);
  } else {
    console.warn('[Atix Webhook] Referencia no encontrada en memoria', { reference });
  }

  return json(res, 200, { received: true });
}