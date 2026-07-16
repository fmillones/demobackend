/**
 * server.mjs — Router HTTP para la demo Lyra/PayZen + Atix QR.
 * La lógica de cada gateway vive en payzen.mjs y atix.mjs;
 * este archivo solo despacha rutas.
 */
import http from 'node:http';
import { config, apiOrigin } from './config.mjs';
import { publicCountries } from './countries.mjs';
import { payments, qrPayments } from './store.mjs';
import { cors, json } from './http-utils.mjs';
import { createPayment, receivePayzenEvent, clientResult, mobileResult } from './payzen.mjs';
import { createQrPayment, queryQrPayment, receiveAtixWebhook } from './atix.mjs';

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const { method } = req;
  const { pathname } = url;

  if (method === 'OPTIONS') {
    cors(res);
    res.writeHead(204);
    return res.end();
  }

  // ── Configuración pública ────────────────────────────────────────────────
  if (method === 'GET' && pathname === '/api/config') return json(res, 200, { publicKey: config.publicKey || null, staticUrl: config.staticUrl, apiOrigin });
  if (method === 'GET' && pathname === '/api/countries') return json(res, 200, publicCountries());
  if (method === 'GET' && pathname === '/api/payments') return json(res, 200, payments);
  if (method === 'GET' && pathname === '/api/payments/qr') return json(res, 200, qrPayments);

  // ── Pagos con tarjeta PayZen ─────────────────────────────────────────────
  if (method === 'POST' && pathname === '/api/payments') return createPayment(req, res);
  if (method === 'POST' && pathname === '/api/payments/client-result') return clientResult(req, res);
  if (method === 'POST' && pathname === '/api/payments/mobile-result') return mobileResult(req, res);

  // ── Pagos QR Atix ────────────────────────────────────────────────────────
  if (method === 'POST' && pathname === '/api/payments/qr') return createQrPayment(req, res);
  if (method === 'POST' && pathname === '/api/atix/webhook') return receiveAtixWebhook(req, res);
  if (method === 'GET' && pathname.startsWith('/api/payments/qr/')) return queryQrPayment(req, res, pathname.split('/').pop());

  // ── Callbacks de PayZen ──────────────────────────────────────────────────
  if (method === 'POST' && pathname === '/api/payzen/ipn') return receivePayzenEvent(req, res, 'IPN');
  if (method === 'POST' && pathname === '/success') return receivePayzenEvent(req, res, 'SUCCESS_CALLBACK');
  if (method === 'POST' && pathname === '/refused') return receivePayzenEvent(req, res, 'REFUSED_CALLBACK');

  return json(res, 404, { error: 'Ruta no encontrada.' });

}).listen(config.port, () => {
  console.log(`[Server] Backend disponible en http://localhost:${config.port}`);
  console.log(`[Server] PayZen site: ${config.siteId || '⚠ no configurado'}`);
  console.log(`[Server] Atix sandbox: ${config.atixBaseUrl}`);
  console.log(`[Server] Webhook URL pública: ${config.publicUrl ? config.publicUrl + '/api/atix/webhook' : '⚠ PUBLIC_URL no configurado'}`);
});