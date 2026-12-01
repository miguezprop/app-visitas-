// Pasa a los informes las consultas de WhatsApp del mes que juntó wa-webhook.js
// (cada contacto cuenta una vez por propiedad por mes). Se guarda en "cWa".
// Si alguien ya había cargado las consultas de WhatsApp a mano con otro número, no se pisa:
// queda en "cWaApp" para comparar.
// Se usa desde informes.html (botón) y lo corre solo el día 1 de cada mes (whatsapp-mensual.js).
const admin = require('firebase-admin');

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT))
  });
}

const COL = 'informes_propiedades';
const CFG = 'informes_config';

function mesAnterior() {
  const d = new Date(Date.now() - 3 * 3600 * 1000);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
}

async function sincronizar(mes) {
  const db = admin.firestore();
  const snap = await db.collection('waConsultas').where('mes', '==', mes).get();
  const porProp = {};
  snap.forEach(d => { const p = d.data().prop; if (p) porProp[p] = (porProp[p] || 0) + 1; });

  const props = (await db.collection(COL).get()).docs.map(d => d.id);
  let actualizadas = 0;
  for (const id of props) {
    const cant = porProp[id] || 0;
    const ref = db.collection(COL).doc(id).collection('meses').doc(mes);
    const doc = await ref.get();
    const ex = doc.exists ? doc.data() : null;
    if (!ex && !cant) continue;
    if (ex && ex.cWaApp === cant && (!ex.waAuto || ex.cWa === cant)) continue;
    const cambios = { mes, cWaApp: cant };
    const aMano = ex && ex.cWa != null && !ex.waAuto && ex.cWa !== cant;
    if (!aMano) { cambios.cWa = cant; cambios.waAuto = true; }
    if (!aMano && ex && ex.rec && !ex.textoEditado && ex.cWa !== cant) cambios.rec = admin.firestore.FieldValue.delete();
    await ref.set(cambios, { merge: true });
    actualizadas++;
  }
  const res = { mes, ultimaSync: new Date().toISOString(), consultas: snap.size, propiedades: Object.keys(porProp).length, actualizadas };
  await db.collection(CFG).doc('whatsapp').set({ ...res, ['mes_' + mes]: res.ultimaSync }, { merge: true });
  return res;
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method not allowed' };
  const auth = (event.headers && (event.headers.authorization || event.headers.Authorization)) || '';
  try {
    const idToken = auth.replace(/^Bearer\s+/i, '');
    if (!idToken) throw new Error('sin sesión');
    await admin.auth().verifyIdToken(idToken);
  } catch (e) {
    return { statusCode: 401, body: JSON.stringify({ error: 'Hay que iniciar sesión.' }) };
  }
  const mes = String((event.queryStringParameters || {}).mes || mesAnterior());
  if (!/^\d{4}-\d{2}$/.test(mes)) return { statusCode: 400, body: JSON.stringify({ error: 'Mes inválido' }) };
  try {
    const res = await sincronizar(mes);
    return { statusCode: 200, body: JSON.stringify({ ok: true, ...res }) };
  } catch (err) {
    return { statusCode: 500, body: JSON.stringify({ error: err.message }) };
  }
};

exports._interno = { sincronizar, mesAnterior };
