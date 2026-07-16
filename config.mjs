import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
if (existsSync(join(root, '.env'))) {
  for (const line of readFileSync(join(root, '.env'), 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (match && !process.env[match[1]]) {
      process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
    }
  }
}

export const config = {
  port: Number(process.env.PORT || 3001),

  siteId: process.env.PAYZEN_SITE_ID || '',
  restApiKey: process.env.PAYZEN_REST_API_KEY || '',
  publicKey: process.env.PAYZEN_PUBLIC_KEY || '',
  apiUrl: process.env.PAYZEN_API_URL || 'https://api.payzen.lat/api-payment/V4/Charge/CreatePayment',
  staticUrl: process.env.PAYZEN_STATIC_URL || 'https://static.payzen.lat',

  publicUrl: (process.env.PUBLIC_URL || '').replace(/\/$/, ''),
  frontendUrl: (process.env.FRONTEND_URL || '').replace(/\/$/, ''),
  corsOrigin: process.env.CORS_ORIGIN || '*',

  atixApiKey: process.env.ATIX_API_KEY || '',
  atixBaseUrl: (process.env.ATIX_BASE_URL || 'https://gateway.atix.com.pe/PaymentGatewayJWS_Sandbox/Service1.svc').replace(/\/$/, ''),
  atixQrExpiresMin: Number(process.env.ATIX_QR_EXPIRES_MIN || 30),
  atixSecurityKey: process.env.ATIX_SECURITY_KEY || '',
};

export const apiOrigin = new URL(config.apiUrl).origin;