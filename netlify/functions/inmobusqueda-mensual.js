// Corre solo el día 1 de cada mes (ver netlify.toml): trae las consultas de Inmobusqueda
// del mes anterior y las suma a los informes a propietarios.
const { sincronizar, mesAnterior } = require('./sync-inmobusqueda')._interno;

exports.handler = async () => {
  try {
    const res = await sincronizar(mesAnterior());
    console.log('Inmobusqueda', res.mes, `${res.total} consultas, ${res.cruzadas} cruzadas, ${res.sinCruzar.length} avisos sin cruzar`);
  } catch (err) {
    console.error('Inmobusqueda: ' + err.message);
  }
  return { statusCode: 200 };
};
