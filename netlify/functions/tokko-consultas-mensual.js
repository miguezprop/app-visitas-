// Corre solo el día 1 de cada mes (ver netlify.toml): trae de Tokko las consultas y fichas enviadas
// del mes anterior de cada propiedad y las carga en los informes a propietarios.
const { sincronizar } = require('./sync-tokko-consultas')._interno;
const { mesAnterior } = require('./sync-zonaprop')._interno;

exports.handler = async () => {
  try {
    const res = await sincronizar(mesAnterior());
    console.log('Tokko consultas', res.mes, `${res.consultas} consultas, ${res.actualizadas} propiedades actualizadas`);
  } catch (err) {
    console.error('Tokko consultas: ' + err.message);
  }
  return { statusCode: 200 };
};
