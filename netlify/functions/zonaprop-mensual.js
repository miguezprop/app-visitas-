// Corre solo el día 1 de cada mes (ver netlify.toml): trae de Tokko las estadísticas de Zonaprop
// (últimos 30 días = mes anterior) y las suma a los informes a propietarios.
const { sincronizar, mesAnterior } = require('./sync-zonaprop')._interno;

exports.handler = async () => {
  try {
    const res = await sincronizar(mesAnterior());
    console.log('Zonaprop', res.mes, `${res.conVistas} avisos con vistas, ${res.actualizadas} actualizados`);
  } catch (err) {
    console.error('Zonaprop: ' + err.message);
  }
  return { statusCode: 200 };
};
