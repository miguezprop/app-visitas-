// Corre solo el día 1 de cada mes (ver netlify.toml): cuenta las visitas del mes anterior
// de la app de Visitas y las carga en los informes a propietarios.
const { sincronizar, mesAnterior } = require('./sync-visitas')._interno;

exports.handler = async () => {
  try {
    const res = await sincronizar(mesAnterior());
    console.log('Visitas', res.mes, `${res.total} visitas, ${res.cruzadas} cruzadas, ${res.sinCruzar.length} direcciones sin cruzar`);
  } catch (err) {
    console.error('Visitas: ' + err.message);
  }
  return { statusCode: 200 };
};
