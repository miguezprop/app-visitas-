// Trae de Tokko las estadísticas de cada propiedad (lo mismo que el botón "Estadísticas" de la ficha):
// por mes, los contactos interesados (consultas) y las fichas enviadas por e-mail y WhatsApp.
// Reemplaza a "Importar Excel de Tokko". Guarda en el mes de cada propiedad: cWeb (consultas de Tokko),
// envios (fichas enviadas) y tokkoAuto. Solo cantidades, sin datos de personas.
// Usa el mismo usuario de Tokko que Zonaprop (TOKKO_USUARIO / TOKKO_PASSWORD).
const admin = require('firebase-admin');
const { nuevaSesion, ingresar, enParalelo, mesAnterior } = require('./sync-zonaprop')._interno;

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT))
  });
}

const COL = 'informes_propiedades';
const CFG = 'informes_config';
const BASE = 'https://www.tokkobroker.com';

// data: [["Fecha","Destacada","E-mails","WhatsApp","Eventos"], [["2026","11"], 1, 0, 0, 0], ...]
function delMes(data, mes) {
  if (!Array.isArray(data) || !data.length) return null;
  const cab = data[0].map(x => String(x).toLowerCase());
  const col = re => cab.findIndex(c => re.test(c));
  const iC = col(/destacad|interesad|lead/), iM = col(/mail/), iW = col(/whats/);
  const [y, m] = mes.split('-').map(Number);
  const fila = data.slice(1).find(f => Array.isArray(f[0]) && +f[0][0] === y && +f[0][1] === m);
  if (!fila) return { consultas: 0, envios: 0 };
  const v = i => (i >= 0 && !isNaN(+fila[i])) ? +fila[i] : 0;
  return { consultas: v(iC), envios: v(iM) + v(iW) };
}

async function sincronizar(mes) {
  const db = admin.firestore();
  const props = (await db.collection(COL).get()).docs.map(d => ({ id: d.id, ...d.data() }))
    .filter(p => p.codigo && /^\d+$/.test(String(p.codigo)) && !(p.bajaTokko && p.bajaTokko.slice(0, 7) < mes));
  const s = nuevaSesion();
  await ingresar(s);

  const stats = await enParalelo(props, 8, async p => {
    const r = await s.pedir(`${BASE}/property/${p.codigo}/charts_stats`, { json: true });
    return delMes((JSON.parse(r.texto) || {}).data, mes);
  });

  let actualizadas = 0, sinDatos = 0, consultas = 0;
  await enParalelo(props.map((p, i) => [p, stats[i]]), 8, async ([p, st]) => {
    if (!st) { sinDatos++; return; }
    consultas += st.consultas;
    const ref = db.collection(COL).doc(p.id).collection('meses').doc(mes);
    const doc = await ref.get();
    const ex = doc.exists ? doc.data() : null;
    if (!ex && !st.consultas && !st.envios) return;
    if (ex && ex.tokkoAuto && ex.cWeb === st.consultas && ex.envios === st.envios) return;
    const cambios = { mes, cWeb: st.consultas, envios: st.envios, tokkoAuto: true };
    if (ex && ex.rec && !ex.textoEditado && (ex.cWeb !== st.consultas)) cambios.rec = admin.firestore.FieldValue.delete();
    await ref.set(cambios, { merge: true });
    actualizadas++;
  });

  const res = { mes, ultimaSync: new Date().toISOString(), propiedades: props.length, consultas, actualizadas, sinDatos };
  await db.collection(CFG).doc('tokkoConsultas').set({ ...res, ['mes_' + mes]: res.ultimaSync }, { merge: true });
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

exports._interno = { sincronizar, delMes };
