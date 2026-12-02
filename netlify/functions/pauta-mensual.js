// Corre solo el día 1 de cada mes (ver netlify.toml): trae de Meta Ads la inversión
// en pauta del mes anterior por propiedad.
const { sincronizar, mesAnterior } = require('./sync-pauta')._interno;

exports.handler = async () => {
  try {
    const res = await sincronizar(mesAnterior());
    console.log('Pauta', res.mes, `$${res.invertido} en ${res.anuncios} anuncios, ${Object.keys(res.propiedades).length} propiedades, sin cruzar: ${res.sinCruzar.length}`);
  } catch (err) {
    console.error('Pauta: ' + err.message);
  }
  return { statusCode: 200 };
};
