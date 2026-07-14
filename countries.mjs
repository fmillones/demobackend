// Configuración por país: moneda, decimales (exponente ISO 4217), prefijo de
// orderId, logo y adquirentes disponibles. Completa "mid" con el código real
// que te entregue Lyra/PayZen para cada adquirente/país, y pon tus logos en
// frontend/public/images/countries/ y frontend/public/images/acquirers/.
export const COUNTRIES = {
  PE: {
    name: 'Perú',
    currency: 'PEN',
    decimals: 2,
    orderPrefix: 'PE',
    logo: '/images/countries/pe.svg',
    acquirers: {
      IZIPAY: { name: 'Izipay', mid: '4020391', logo: '/images/acquirers/izipay.svg' },
      NIUBIZ: { name: 'Niubiz', mid: '004020391', logo: '/images/acquirers/niubiz.svg' }
    }
  },
  AR: {
    name: 'Argentina',
    currency: 'ARS',
    decimals: 2,
    orderPrefix: 'AR',
    logo: '/images/countries/ar.svg',
    acquirers: {
      PAYWAY: { name: 'Payway', mid: '04020391', logo: '/images/acquirers/payway.svg' },
      FISERV: { name: 'Fiserv', mid: '96403063', logo: '/images/acquirers/fiserv.svg' },
      PAGONEXT: { name: 'PagoNext', mid: '00000001', logo: '/images/acquirers/pagonext.svg' }
    }
  },
  CL: {
    name: 'Chile',
    currency: 'CLP',
    decimals: 0,
    orderPrefix: 'CL',
    logo: '/images/countries/cl.svg',
    acquirers: {
      TRANSBANK: { name: 'Transbank', mid: '', logo: '/images/acquirers/transbank.svg' },
      KLAP: { name: 'Klap', mid: '', logo: '/images/acquirers/klap.svg' }
    }
  },
  UY: {
    name: 'Uruguay',
    currency: 'UYU',
    decimals: 2,
    orderPrefix: 'UY',
    logo: '/images/countries/uy.svg',
    acquirers: {
      FISERV: { name: 'Fiserv', mid: '', logo: '/images/acquirers/fiserv.svg' }
    }
  }
};

export function publicCountries() {
  return Object.fromEntries(Object.entries(COUNTRIES).map(([code, country]) => [
    code,
    {
      name: country.name,
      currency: country.currency,
      decimals: country.decimals,
      logo: country.logo,
      acquirers: Object.fromEntries(Object.entries(country.acquirers).map(([id, acquirer]) => [id, { name: acquirer.name, logo: acquirer.logo }]))
    }
  ]));
}