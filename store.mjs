export const payments = [];
export const qrPayments = [];

export function addEvent(payment, type, data, verified = null) {
  const entry = { at: new Date().toISOString(), type, verified, data };
  if (payment) payment.events.push(entry);

  const id = payment?.orderId || payment?.reference || payment?.transactionId || '?';
  const status = data?.orderStatus || data?.resultCode || data?.status || '-';
  console.log(`[Event] ${type} | id: ${id} | status: ${status} | verified: ${verified}`);
  return entry;
}