import { config } from './config.mjs';

export function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', config.corsOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

export function json(res, status, data) {
  cors(res);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

export function html(res, status, content) {
  cors(res);
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
  res.end(content);
}

export async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

export async function parseJsonBody(req) {
  const raw = await readBody(req);
  try { return JSON.parse(raw); }
  catch { throw new Error('El cuerpo de la solicitud no es JSON válido.'); }
}