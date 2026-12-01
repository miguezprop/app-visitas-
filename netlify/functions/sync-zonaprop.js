// Trae de Tokko las estadísticas de Zonaprop de cada aviso y las suma a los informes a propietarios.
// - Entra a Tokko con el usuario de la inmobiliaria (la API pública de Tokko no da estas estadísticas).
// - Por cada aviso publicado en Zonaprop lee: vistas y exposición de los últimos 30 días, y el
//   promedio de vistas de avisos similares (para comparar).
// - Lo guarda en el mes de la propiedad: vistasZp, exposicionZp, interesadosZp y vistasProm.
// Como Zonaprop da "últimos 30 días", se carga el día 1 de cada mes para el mes anterior
// (zonaprop-mensual.js) o, con el botón, para el mes en curso / el anterior durante los primeros días.
// Necesita en Netlify: TOKKO_USUARIO y TOKKO_PASSWORD.
const admin = require('firebase-admin');

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT))
  });
}

const COL = 'informes_propiedades';
const CFG = 'informes_config';
const BASE = 'https://www.tokkobroker.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';

function nuevaSesion() {
  const jar = {};
  const guardar = r => {
    const lista = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [r.headers.get('set-cookie')].filter(Boolean);
    lista.forEach(c => {
      const [par] = c.split(';');
      const i = par.indexOf('=');
      if (i > 0) jar[par.slice(0, i).trim()] = par.slice(i + 1).trim();
    });
  };
  const cookie = () => Object.entries(jar).map(([k, v]) => k + '=' + v).join('; ');
  async function pedir(url, opts = {}) {
    let r, actual = url, metodo = opts.method || 'GET', cuerpo = opts.body;
    for (let i = 0; i < 8; i++) {
      r = await fetch(actual, {
        method: metodo, body: cuerpo, redirect: 'manual',
        headers: {
          'User-Agent': UA, Cookie: cookie(), Referer: BASE + '/go/',
          ...(cuerpo ? { 'Content-Type': 'application/x-www-form-urlencoded', 'X-CSRFToken': jar.csrftoken || '' } : {}),
          ...(opts.json ? { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' } : {})
        }
      });
      guardar(r);
      const loc = r.headers.get('location');
      if (r.status >= 300 && r.status < 400 && loc) { actual = new URL(loc, actual).href; metodo = 'GET'; cuerpo = undefined; continue; }
      break;
    }
    const texto = await r.text();
    return { status: r.status, url: actual, texto };
  }
  return { pedir, jar };
}

async function ingresar(s) {
  const usuario = process.env.TOKKO_USUARIO, password = process.env.TOKKO_PASSWORD;
  if (!usuario || !password) throw new Error('Faltan cargar TOKKO_USUARIO y TOKKO_PASSWORD en Netlify.');
  const pag = await s.pedir(BASE + '/go/');
  const csrf = (pag.texto.match(/name=["']csrfmiddlewaretoken["']\s+value=["']([^"']+)/) || pag.texto.match(/value=["']([^"']+)["']\s+name=["']csrfmiddlewaretoken/) || [])[1] || s.jar.csrftoken;
  if (!csrf) throw new Error('No pude abrir la página de ingreso de Tokko.');
  const body = new URLSearchParams({ csrfmiddlewaretoken: csrf, username: usuario, password }).toString();
  await s.pedir(BASE + '/login/?next=/home', { method: 'POST', body });
  const prueba = await s.pedir(BASE + '/portals/api/v1/publication/?portal_id=4&subportal_id=0&limit=200', { json: true });
  let d = null; try { d = JSON.parse(prueba.texto); } catch (e) {}
  if (!d || !Array.isArray(d.objects)) {
    if (/c[oó]digo|verificaci|two.?factor|otp/i.test(prueba.texto)) throw new Error('Tokko pide un código de verificación para ingresar: así no se puede automatizar.');
    throw new Error('Tokko no aceptó el usuario o la contraseña.');
  }
  return d.objects;
}

async function enParalelo(items, cuantos, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(cuantos, items.length) }, async () => {
    while (i < items.length) { const k = i++; try { out[k] = await fn(items[k]); } catch (e) { out[k] = null; } }
  }));
  return out;
}

function hoyAR() { return new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10); }
function mesAnterior() {
  const d = new Date(Date.now() - 3 * 3600 * 1000);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
}

async function sincronizar(mes) {
  const hoy = hoyAR();
  if (mes !== hoy.slice(0, 7) && !(mes === mesAnterior() && +hoy.slice(8) <= 3)) {
    throw new Error('Zonaprop solo informa los últimos 30 días: este mes ya no se puede traer (se carga solo el día 1).');
  }
  const db = admin.firestore();
  const s = nuevaSesion();
  const pubs = (await ingresar(s)).filter(p => p.has_stats && !/error/i.test(p.status || ''));

  // Una publicación por propiedad (si hubiera más de una, la más reciente).
  const porProp = {};
  pubs.forEach(p => {
    const id = 'tk' + p.property_id;
    if (!porProp[id] || String(p.created_at) > String(porProp[id].created_at)) porProp[id] = p;
  });
  const ids = Object.keys(porProp);
  const stats = await enParalelo(ids, 8, async id => {
    const r = await s.pedir(`${BASE}/portals/4/publication/${porProp[id].id}/stats_detail/`, { json: true });
    const st = (JSON.parse(r.texto) || {}).stats || {};
    const num = v => (v == null || isNaN(+v)) ? null : +v;
    return {
      vistas: num(st.views && st.views.total),
      prom: num(st.views && st.views.segment),
      exposicion: num(st.exposure && st.exposure.total),
      interesados: num(st.interested && st.interested.total)
    };
  });

  const snap = await db.collection(COL).get();
  const existe = new Set(snap.docs.map(d => d.id));
  let actualizadas = 0; const sinPropiedad = [];
  await enParalelo(ids, 8, async (id, i) => {
    const st = stats[ids.indexOf(id)];
    if (!st || st.vistas == null) return;
    if (!existe.has(id)) { sinPropiedad.push(porProp[id].property_id); return; }
    const ref = db.collection(COL).doc(id).collection('meses').doc(mes);
    const doc = await ref.get();
    const ex = doc.exists ? doc.data() : null;
    const cambios = { mes, zpAuto: true, vistasZp: st.vistas };
    if (st.prom != null) cambios.vistasProm = Math.round(st.prom);
    if (st.exposicion != null) cambios.exposicionZp = st.exposicion;
    if (st.interesados != null) cambios.interesadosZp = st.interesados;
    if (ex && ex.vistasZp === cambios.vistasZp && ex.vistasProm === cambios.vistasProm) return;
    // Las vistas cargadas a mano hasta ahora eran las de Zonaprop: se guardan aparte para no contarlas dos veces.
    if (ex && ex.vistasZp == null && ex.vistas != null && ex.vistasAntesZp == null) { cambios.vistasAntesZp = ex.vistas; cambios.vistas = null; }
    if (ex && ex.rec && !ex.textoEditado) cambios.rec = admin.firestore.FieldValue.delete();
    await ref.set(cambios, { merge: true });
    actualizadas++;
  });

  const res = { mes, ultimaSync: new Date().toISOString(), avisos: ids.length, conVistas: stats.filter(x => x && x.vistas != null).length, actualizadas, sinPropiedad };
  await db.collection(CFG).doc('zonaprop').set({ ...res, ['mes_' + mes]: res.ultimaSync }, { merge: true });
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
