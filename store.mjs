// ─────────────────────────────────────────────────────────────
// store.mjs — La "memoria" del servidor
// ─────────────────────────────────────────────────────────────
// Imagina una libreta donde anotamos cada pago que se crea.
// Como esta demo no usa una base de datos, guardamos todo aquí,
// en listas que viven mientras el servidor esté encendido.
// Si reinicias el servidor, la libreta se borra y empieza vacía.

// Lista de pagos con tarjeta (PayZen), del más nuevo al más viejo.
export const payments = [];

// Lista de tokens de tarjeta creados sin pago (PayZen Charge/CreateToken),
// del más nuevo al más viejo.
export const tokens = [];

// Lista de pagos con QR (Atix), del más nuevo al más viejo.
// Se usa para mostrar el "log" de eventos en el frontend.
export const qrPayments = [];

// ─────────────────────────────────────────────────────────────
// Índices rápidos (como el índice al final de un libro)
// ─────────────────────────────────────────────────────────────
const qrByTransactionId = new Map();
const qrByReference = new Map();

/**
 * Agrega un pago QR nuevo a la libreta Y a los índices rápidos.
 * Úsalo siempre en vez de "qrPayments.unshift(...)" directamente,
 * para que los índices nunca queden desactualizados.
 */
export function addQrPayment(qrPayment) {
  qrPayments.unshift(qrPayment);
  qrByTransactionId.set(String(qrPayment.transactionId), qrPayment);
  qrByReference.set(qrPayment.reference, qrPayment);
}

/** Busca un pago QR por su transactionId. Rápido, sin recorrer la lista. */
export function findQrByTransactionId(transactionId) {
  return qrByTransactionId.get(String(transactionId));
}

/** Busca un pago QR por su reference. Rápido, sin recorrer la lista. */
export function findQrByReference(reference) {
  return qrByReference.get(reference);
}

/**
 * Anota un "evento" en la historia de un pago (tarjeta, token o QR).
 * Es como escribir una línea nueva en el diario de ese pago:
 * "a las 10:03 pasó esto, y el resultado fue este otro".
 *
 * `data` puede venir de dos formas distintas según el origen:
 *  - Envuelto en { answer, rawBody?, krHash?, ... } → eventos de PayZen
 *    (IPN, CLIENT_RESULT, MOBILE_RESULT), donde el status real vive en
 *    data.answer.orderStatus.
 *  - Plano (p.ej. { resultCode, ... } de Atix, o { status: 'PENDING' }
 *    de CREATE_PAYMENT/CREATE_QR) → el status vive directo en data.
 * Por eso el log revisa ambos casos antes de mostrar '-'.
 */
export function addEvent(payment, type, data, verified = null) {
  const entry = { at: new Date().toISOString(), type, verified, data };
  if (payment) payment.events.push(entry);

  const id = payment?.orderId || payment?.reference || payment?.transactionId || '?';
  const status = data?.answer?.orderStatus ?? data?.orderStatus ?? data?.resultCode ?? data?.status ?? '-';
  console.log(`[Event] ${type} | id: ${id} | status: ${status} | verified: ${verified}`);
  return entry;
}