// Cuenta las visitas del mes de la app de Visitas y las carga en los informes a propietarios.
// - Toma las visitas agendadas en el mes que ya pasaron (las borradas no cuentan: se toman como canceladas).
// - Cruza cada dirección con la propiedad de los informes y guarda la cantidad en el mes (campo "visitas").
// - Si alguien ya había cargado las visitas a mano con otro número, no se pisa: queda en "visitasApp" para comparar.
// Se usa desde informes.html (botón) y lo corre solo el día 1 de cada mes (visitas-mensual.js).
const admin = require('firebase-admin');
const { buscarPropiedad } = require('./sync-inmobusqueda')._interno;

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT))
  });
}

const COL = 'informes_propiedades';
const CFG = 'informes_config';

function hoyAR() { return new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10); }
function mesAnterior() {
  const d = new Date(Date.now() - 3 * 3600 * 1000);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
}

async function sincronizar(mes) {
  const db = admin.firestore();
  const hoy = hoyAR();
  const snap = await db.collection('visitas').where('fecha', '>=', mes + '-01').where('fecha', '<=', mes + '-31').get();

  const porDir = {};
  snap.forEach(d => {
    const v = d.data();
    if (!v.fecha || v.fecha > hoy) return;
    const dir = String(v.direccion || '').trim();
    if (!dir) return;
    const clave = dir.toLowerCase().replace(/\s+/g, ' ');
    porDir[clave] = porDir[clave] || { direccion: dir, cantidad: 0 };
    porDir[clave].cantidad++;
  });

  const props = (await db.collection(COL).get()).docs.map(d => ({ id: d.id, ...d.data() }));
  const porProp = {}, sinCruzar = [];
  for (const v of Object.values(porDir)) {
    const p = buscarPropiedad(props, { direccion: v.direccion, titulo: '', texto: v.direccion, ib: '-' });
    if (!p) { sinCruzar.push(v); continue; }
    porProp[p.id] = (porProp[p.id] || 0) + v.cantidad;
  }

  let actualizadas = 0, respetadas = 0;
  for (const p of props) {
    const cant = porProp[p.id] || 0;
    const ref = db.collection(COL).doc(p.id).collection('meses').doc(mes);
    const doc = await ref.get();
    const ex = doc.exists ? doc.data() : null;
    if (!ex && !cant) continue;
    if (ex && ex.visitasApp === cant && (ex.visitasAuto ? ex.visitas === cant : true)) continue;
    const cambios = { mes, visitasApp: cant };
    const aMano = ex && ex.visitas != null && !ex.visitasAuto && ex.visitas !== cant;
    if (aMano) respetadas++;
    else { cambios.visitas = cant; cambios.visitasAuto = true; }
    if (!aMano && ex && ex.rec && !ex.textoEditado && ex.visitas !== cant) cambios.rec = admin.firestore.FieldValue.delete();
    await ref.set(cambios, { merge: true });
    actualizadas++;
  }

  const res = {
    mes, ultimaSync: new Date().toISOString(),
    total: Object.values(porDir).reduce((s, v) => s + v.cantidad, 0),
    cruzadas: Object.values(porProp).reduce((s, x) => s + x, 0), actualizadas, respetadas,
    sinCruzar: sinCruzar.sort((a, b) => b.cantidad - a.cantidad)
  };
  await db.collection(CFG).doc('visitas').set({ ...res, ['mes_' + mes]: res.ultimaSync }, { merge: true });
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
