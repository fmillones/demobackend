// ─────────────────────────────────────────────────────────────
// atix.mjs — Todo lo relacionado a pagos con código QR (Atix)
// ─────────────────────────────────────────────────────────────
// Este archivo hace 4 cosas:
//   1) Pide a Atix que genere un código QR nuevo (createQrPayment)
//   2) Pregunta a Atix si ya pagaron ese QR (queryQrPayment)
//   3) Lee lo que YA tenemos guardado localmente de un QR, sin
//      llamar a Atix de nuevo (getQrPaymentRecord)
//   4) Escucha cuando Atix nos avisa solo, sin que preguntemos,
//      que un pago se completó (receiveAtixWebhook)

import { createHash, timingSafeEqual, randomUUID } from 'node:crypto';
import { config } from './config.mjs';
import { COUNTRIES } from './countries.mjs';
import { addQrPayment, findQrByTransactionId, findQrByReference, addEvent } from './store.mjs';
import { json, parseJsonBody, readBody } from './http-utils.mjs';

// ─────────────────────────────────────────────────────────────
// Cosas que se calculan UNA sola vez, no en cada pedido
// ─────────────────────────────────────────────────────────────
// La clave de Atix (config.atixApiKey) no cambia mientras el
// servidor está prendido, así que arma la cabecera "Bearer ..."
// una sola vez aquí arriba, en vez de reconstruir el mismo texto
// en cada una de las peticiones que lleguen. Es como escribir tu
// firma una vez en una plantilla, en lugar de volver a escribirla
// a mano cada vez que envías una carta.
const ATIX_AUTH_HEADER = `Bearer ${config.atixApiKey}`;

// Un patrón (regex) que dice "solo números". Crearlo una sola vez
// aquí afuera es más barato que crearlo de nuevo cada vez que
// alguien consulta el estado de un QR.
const TRANSACTION_ID_PATTERN = /^\d+$/;

// ─────────────────────────────────────────────────────────────
// 1) Crear un QR de pago
// ─────────────────────────────────────────────────────────────
/**
 * POST /api/payments/qr
 *
 * Como pedir en una tienda: "quiero cobrar 10 soles, dame un
 * cartelito (QR) para que el cliente lo escanee y pague".
 * Atix nos devuelve ese cartelito (qrHash) y un número de
 * seguimiento (transactionId) para preguntar después si ya pagaron.
 */
export async function createQrPayment(req, res) {
  // Sin clave de Atix no podemos pedir nada — cortamos temprano.
  if (!config.atixApiKey) {
    return json(res, 503, { error: 'Configura ATIX_API_KEY en .env.' });
  }

  try {
    const input = await parseJsonBody(req);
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

    // Cada QR necesita un "código de barra" único (reference) para
    // que Atix nunca confunda este pago con otro.
    const reference = `${country.orderPrefix}-QR-${Date.now()}-${randomUUID().slice(0, 8)}`;

    const response = await fetch(`${config.atixBaseUrl}/transactions/qr`, {
      method: 'POST',
      headers: { authorization: ATIX_AUTH_HEADER, 'content-type': 'application/json' },
      body: JSON.stringify({ amount, reference, expiresIn: config.atixQrExpiresMin }),
    });
    const result = await response.json().catch(() => null);

    if (!response.ok || !result?.transactionId || !result?.qrHash) {
      const message = result?.message || result?.error || 'Atix no devolvió un QR válido.';
      console.error('[Atix] QR rechazado', { httpStatus: response.status, message });
      return json(res, 502, { error: message });
    }

    // Guardamos el pago en nuestra libreta (memoria) para poder
    // consultarlo o actualizarlo más tarde.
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
    addQrPayment(qrPayment);

    // Al frontend solo le devolvemos lo que necesita para pintar
    // el QR y empezar a preguntar por su estado.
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

// ─────────────────────────────────────────────────────────────
// 2) Preguntar si un QR ya fue pagado (llama a Atix en vivo)
// ─────────────────────────────────────────────────────────────
/**
 * GET /api/payments/qr/:transactionId
 *
 * Es como preguntar en el mostrador: "oye, ¿el pedido número
 * 58741 ya fue pagado?". Se lo preguntamos directo a Atix (la
 * fuente de la verdad) y, de paso, actualizamos nuestra libreta.
 */
export async function queryQrPayment(req, res, transactionId) {
  if (!config.atixApiKey) {
    return json(res, 503, { error: 'Configura ATIX_API_KEY en .env.' });
  }
  // Si transactionId no son solo números, ni vale la pena llamar a Atix.
  if (!TRANSACTION_ID_PATTERN.test(String(transactionId))) {
    return json(res, 400, { error: 'transactionId debe ser numérico.' });
  }

  try {
    const response = await fetch(`${config.atixBaseUrl}/transactions/${transactionId}`, {
      method: 'GET',
      headers: { authorization: ATIX_AUTH_HEADER },
    });
    const result = await response.json().catch(() => null);

    if (!response.ok || !result) {
      return json(res, 502, { error: 'No se pudo consultar la transacción en Atix.' });
    }

    // Antes esto recorría TODA la lista de pagos buscando el que
    // coincidiera (lento si hay muchos). Ahora es una búsqueda
    // directa en el índice — como ir directo a la página de un libro.
    const qrPayment = findQrByTransactionId(transactionId);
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

// ─────────────────────────────────────────────────────────────
// 3) Leer lo que YA tenemos guardado de un QR (sin llamar a Atix)
// ─────────────────────────────────────────────────────────────
/**
 * GET /api/payments/qr/record/:transactionId
 *
 * A diferencia de queryQrPayment (que llama a Atix cada vez),
 * esto solo lee la libreta local — incluye el historial completo
 * de `events`, así el frontend puede revisar si ya llegó el
 * webhook (ATIX_WEBHOOK) sin generar una llamada extra a Atix en
 * cada sondeo (polling).
 */
export function getQrPaymentRecord(req, res, transactionId) {
  if (!TRANSACTION_ID_PATTERN.test(String(transactionId))) {
    return json(res, 400, { error: 'transactionId debe ser numérico.' });
  }
  const qrPayment = findQrByTransactionId(transactionId);
  if (!qrPayment) return json(res, 404, { error: 'Pago QR no encontrado.' });
  return json(res, 200, qrPayment);
}

// ─────────────────────────────────────────────────────────────
// 4) Recibir el aviso automático de Atix (webhook)
// ─────────────────────────────────────────────────────────────
/**
 * Comprueba que el aviso realmente vino de Atix y no de un
 * impostor. Es como una firma secreta: Atix y nosotros conocemos
 * la misma "palabra secreta" (atixSecurityKey), mezclamos los
 * datos del pago con esa palabra, y si el resultado (hash)
 * coincide con el que Atix nos mandó, confiamos en el mensaje.
 * Si alguien más intenta enviarnos un aviso falso, no conoce la
 * palabra secreta y el resultado no va a coincidir.
 */
function verifyAtixSignature(event, reference, resultCode, receivedSignature) {
  if (!config.atixSecurityKey || !receivedSignature) return false;
  const raw = `${event}${reference}${resultCode}${config.atixSecurityKey}`;
  const expected = createHash('sha256').update(raw).digest('hex');
  try {
    // timingSafeEqual compara los dos textos "a ciegas", tomando
    // siempre el mismo tiempo sin importar en qué letra difieren.
    // Así evitamos que alguien adivine la firma midiendo cuánto
    // tarda la comparación (un ataque real, aunque suene raro).
    return timingSafeEqual(Buffer.from(expected), Buffer.from(receivedSignature));
  } catch {
    // Si los dos textos no miden lo mismo, timingSafeEqual truena.
    // En ese caso, simplemente decimos "no coincide".
    return false;
  }
}

/**
 * POST /api/atix/webhook
 *
 * A diferencia de queryQrPayment (donde nosotros preguntamos),
 * aquí es Atix quien nos toca la puerta solito para avisarnos
 * "oye, ese pago ya se completó" — sin que se lo pidamos.
 */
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

  // Si la firma no cuadra, no confiamos en el mensaje y lo rechazamos.
  const verified = verifyAtixSignature(event, reference, resultCode, signature || '');
  if (!verified) {
    console.warn('[Atix Webhook] Firma inválida — solicitud rechazada');
    return json(res, 401, { error: 'Firma inválida.' });
  }

  // Misma mejora que en queryQrPayment: búsqueda directa por índice
  // en vez de recorrer toda la lista de pagos QR.
  const qrPayment = findQrByReference(reference);
  if (qrPayment) {
    qrPayment.status = resultCode === '00' ? 'PAID' : 'REJECTED';
    addEvent(qrPayment, 'ATIX_WEBHOOK', { event, resultCode, reference }, true);
    console.log(`[Atix Webhook] Pago actualizado | ref: ${reference} | status: ${qrPayment.status}`);
  } else {
    // Puede pasar si el servidor se reinició y perdió su memoria.
    console.warn('[Atix Webhook] Referencia no encontrada en memoria', { reference });
  }

  // Atix espera un 200 para saber que sí nos llegó su aviso.
  // Si no respondemos 200, Atix probablemente lo reintente después.
  return json(res, 200, { received: true });
}