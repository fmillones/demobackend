/**
 * countries.mjs — Catálogo de países, monedas y adquirentes para PayZen/Lyra.
 *
 * OPTIMIZACIÓN APLICADA:
 *  publicCountries() reconstruía objetos y arrays en cada GET /api/countries.
 *  Como COUNTRIES no cambia en runtime, el resultado público se pre-computa
 *  una sola vez al cargar el módulo y se congela.
 *
 * Para agregar un país: añade la entrada en COUNTRIES.
 * PUBLIC_COUNTRIES se recalcula solo en el próximo arranque del servidor.
 *
 * Completa los `mid` con los códigos reales que entrega Lyra/PayZen para
 * cada adquirente. Los logos van en:
 *   frontend/public/images/countries/
 *   frontend/public/images/acquirers/
 */

// ─────────────────────────────────────────────────────────────────────────────
// CATÁLOGO COMPLETO (uso interno: incluye mid y datos sensibles de negocio)
// ─────────────────────────────────────────────────────────────────────────────

export const COUNTRIES = Object.freeze({
  PE: {
    name: 'Perú', currency: 'PEN', decimals: 2, orderPrefix: 'PE',
    logo: '/images/countries/pe.svg',
    acquirers: {
      IZIPAY: { name: 'Izipay', mid: '4020391',  logo: '/images/acquirers/izipay.svg' },
      NIUBIZ: { name: 'Niubiz', mid: '004020391', logo: '/images/acquirers/niubiz.svg' },
    },
  },
  AR: {
    name: 'Argentina', currency: 'ARS', decimals: 2, orderPrefix: 'AR',
    logo: '/images/countries/ar.svg',
    acquirers: {
      PAYWAY:   { name: 'Payway',   mid: '04020391', logo: '/images/acquirers/payway.svg' },
      FISERV:   { name: 'Fiserv',   mid: '', logo: '/images/acquirers/fiserv.svg' },
      PAGONEXT: { name: 'PagoNext', mid: '00000001', logo: '/images/acquirers/pagonext.svg' },
    },
  },
  CL: {
    name: 'Chile', currency: 'CLP', decimals: 0, orderPrefix: 'CL',
    logo: '/images/countries/cl.svg',
    acquirers: {
      TRANSBANK: { name: 'Transbank', mid: '', logo: '/images/acquirers/transbank.svg' },
      KLAP:      { name: 'Klap',      mid: '2323232323', logo: '/images/acquirers/klap.svg' },
    },
  },
  UY: {
    name: 'Uruguay', currency: 'UYU', decimals: 2, orderPrefix: 'UY',
    logo: '/images/countries/uy.svg',
    acquirers: {
      FISERV: { name: 'Fiserv', mid: '96403063', logo: '/images/acquirers/fiserv.svg' },
    },
  },
});

// ─────────────────────────────────────────────────────────────────────────────
// VERSIÓN PÚBLICA (sin mid — se envía al frontend)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Construye la vista pública de un país: quita `mid` y campos internos
 * de cada adquirente. Solo name + logo quedan expuestos al cliente.
 *
 * ¿Por qué ocultar `mid`?
 * El MID (Merchant ID) es un identificador comercial que no debe
 * aparecer en el HTML/JS del frontend.
 *
 * @param {object} country - Objeto completo del país desde COUNTRIES
 * @returns {object} Vista pública sin datos sensibles
 */
function toPublicCountry(country) {
  // Construimos los adquirentes públicos con un for...in en vez de
  // Object.entries().map() → no se crea array intermedio.
  const acquirers = {};
  for (const id in country.acquirers) {
    const a = country.acquirers[id];
    acquirers[id] = { name: a.name, logo: a.logo };
  }

  return {
    name:      country.name,
    currency:  country.currency,
    decimals:  country.decimals,
    logo:      country.logo,
    acquirers,
  };
}

/**
 * Respuesta pre-calculada para GET /api/countries.
 *
 * El original reconstruía 5 arrays + 2 objetos en cada petición.
 * Como COUNTRIES es estático, hacemos ese trabajo una sola vez aquí
 * y congelamos el resultado para que ningún handler lo mute sin querer.
 *
 * Imagínalo como imprimir el menú del restaurante una vez en vez de
 * escribirlo a mano para cada cliente que entra.
 */
const PUBLIC_COUNTRIES = Object.freeze(
  Object.fromEntries(
    Object.entries(COUNTRIES).map(([code, country]) => [code, toPublicCountry(country)])
  )
);

/**
 * Devuelve el catálogo público de países (sin mid).
 * El objeto ya existe en memoria; esta función solo devuelve la referencia.
 *
 * server.mjs la llama en cada GET /api/countries → O(1), cero allocations.
 */
export function publicCountries() {
  return PUBLIC_COUNTRIES;
}