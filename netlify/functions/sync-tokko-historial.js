// Lee el "Historial" de cada propiedad en Tokko (lo que se hizo y cuándo) y lo guarda en los informes:
// - historialPrecios: cada cambio de precio con fecha ("ahora en Venta a USD73.000, (antes a USD79.000)").
// - portalesTokko: en qué portales se publicó y desde cuándo ("La propiedad fue publicada en Zonaprop").
// - historialTokko: los últimos eventos (para "Lo que hicimos" y para revisar).
// Tokko muestra en la ficha los 20 eventos más recientes: alcanza para los cambios del último tiempo.
// Usa el mismo ingreso a Tokko que sync-zonaprop (TOKKO_USUARIO y TOKKO_PASSWORD en Netlify).
const admin = require('firebase-admin');
const { nuevaSesion, ingresar, enParalelo } = require('./sync-zonaprop.js')._interno;

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT))
  });
}

const COL = 'informes_propiedades';
const BASE = 'https://www.tokkobroker.com';

const limpiar = t => String(t || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const num = t => +String(t).replace(/\./g, '').replace(',', '.');

function leerHistorial(html) {
  const eventos = [];
  const re = /<li>\s*<div class="prop_history_event[^"]*">([\s\S]*?)<\/div>[\s\S]*?<span class="prop_history_date">([\s\S]*?)<\/span>/g;
  let m;
  while ((m = re.exec(html))) {
    const texto = limpiar(m[1]);
    const f = (m[2].match(/(\d{2})\/(\d{2})\/(\d{4})/) || []);
    if (!f[0]) continue;
    eventos.push({ fecha: `${f[3]}-${f[2]}-${f[1]}`, texto: texto.slice(0, 200) });
  }
  const precios = [], portales = {};
  for (const e of eventos) {
    const p = e.texto.match(/ahora en (Venta|Alquiler(?: temporario)?) a (USD|ARS|\$)\s?([\d.,]+),?\s*\(antes a (?:USD|ARS|\$)?\s?([\d.,]+)\)/i);
    if (p) precios.push({ fecha: e.fecha, de: num(p[4]), a: num(p[3]), operacion: p[1], origen: 'tokko' });
    const q = e.texto.match(/fue publicada en (.+)$/i);
    if (q) { const nom = q[1].split(/\s+Ubicaci/i)[0].trim(); if (!portales[nom] || e.fecha > portales[nom]) portales[nom] = e.fecha; }
  }
  return { eventos, precios, portales };
}

async function sincronizar(desde = 0, lote = 6) {
  const db = admin.firestore();
  const s = nuevaSesion();
  await ingresar(s);
  const snap = await db.collection(COL).get();
  const todas = snap.docs.filter(d => /^tk\d+$/.test(d.id) && !d.data().bajaTokko).sort((a, b) => a.id.localeCompare(b.id));
  // Se procesa de a tandas (cada llamada tiene poco tiempo): la app llama de nuevo con "siguiente" hasta terminar.
  const props = todas.slice(desde, desde + lote);
  const res = { total: todas.length, desde, procesadas: props.length, siguiente: desde + lote < todas.length ? desde + lote : null, conCambiosDePrecio: [], errores: 0 };
  await enParalelo(props, 6, async d => {
    const id = d.id.slice(2);
    const r = await s.pedir(`${BASE}/property/${id}/`);
    if (r.status !== 200 || !/prop_history_event/.test(r.texto)) { res.errores++; return; }
    const h = leerHistorial(r.texto);
    const ex = d.data();
    // Se suman a los que ya había (los cargados a mano se conservan); un mismo cambio no se repite.
    const previos = (ex.historialPrecios || []).filter(x => !h.precios.some(y => y.de === x.de && y.a === x.a && Math.abs(new Date(y.fecha) - new Date(x.fecha)) < 30 * 86400000));
    const historialPrecios = previos.concat(h.precios).sort((a, b) => a.fecha.localeCompare(b.fecha));
    if (h.precios.length) res.conCambiosDePrecio.push(`${ex.direccion}: ${h.precios.map(x => `${x.fecha} ${x.de}→${x.a}`).join(', ')}`);
    await d.ref.set({
      historialPrecios,
      portalesTokko: { ...(ex.portalesTokko || {}), ...h.portales },
      historialTokko: h.eventos.slice(0, 20),
      historialVisto: new Date().toISOString()
    }, { merge: true });
  });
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
  try {
    const q = event.queryStringParameters || {};
    const r = await sincronizar(Math.max(0, +q.desde || 0), Math.min(10, Math.max(1, +q.lote || 6)));
    return { statusCode: 200, body: JSON.stringify({ ok: true, ...r }) };
  } catch (err) {
    return { statusCode: 500, body: JSON.stringify({ error: err.message }) };
  }
};

exports._interno = { leerHistorial, sincronizar };
