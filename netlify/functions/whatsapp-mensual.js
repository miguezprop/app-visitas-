// Corre solo el día 1 de cada mes (ver netlify.toml): pasa a los informes las consultas
// de WhatsApp del mes anterior que juntó el webhook.
const { sincronizar, mesAnterior } = require('./sync-whatsapp')._interno;

exports.handler = async () => {
  try {
    const res = await sincronizar(mesAnterior());
    console.log('WhatsApp', res.mes, `${res.consultas} consultas en ${res.propiedades} propiedades`);
  } catch (err) {
    console.error('WhatsApp: ' + err.message);
  }
  return { statusCode: 200 };
};
