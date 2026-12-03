// Carga consultas de WhatsApp leídas desde WhatsApp Web (revisión semanal de los lunes).
// Recibe POST { mensajes: [{ contacto, texto, fecha: 'YYYY-MM-DD', mia: true|false, anuncio: true|false }] }
// - anuncio: true si el chat empezó desde un anuncio de Meta (pauta): se cuenta aparte como consulta de pauta.
// - contacto: nombre o número del chat (se guarda cifrado, nunca el texto).
// - mia: true si el mensaje lo mandó la inmobiliaria (si trae link/código cuenta como ficha enviada).
// Usa la misma lógica que wa-webhook.js y guarda en "waConsultas"; después hay que correr sync-whatsapp.
const admin = require('firebase-admin');
const crypto = require('crypto');
const { propiedadesEnTexto } = require('./wa-webhook')._interno;

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT))
  });
}

const tieneFicha = t => /\/(?:p|propiedad|property)\/\d{5,9}|\b[A-Z]{3}\d{6,9}\b|\bIB-?\d{5,7}\b/i.test(String(t || ''));
const cifrar = c => {
  const s = String(c || '').trim();
  const tel = s.replace(/\D/g, '');
  const clave = tel.length >= 8 ? tel : 'n:' + s.toLowerCase();
  return crypto.createHash('sha256').update('miguez|' + clave).digest('hex').slice(0, 20);
};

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
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch (e) {}
  const mensajes = Array.isArray(body.mensajes) ? body.mensajes.slice(0, 3000) : [];
  const soloProbar = !!body.probar;
  try {
    const db = admin.firestore();
    const props = (await db.collection('informes_propiedades').get()).docs.map(d => ({ id: d.id, ...d.data() }));
    const res = {};
    const escrituras = [];
    const sinProp = [];
    for (const m of mensajes) {
      if (!m || !m.contacto || !m.texto || !/^\d{4}-\d{2}-\d{2}$/.test(String(m.fecha || ''))) continue;
      const mes = m.fecha.slice(0, 7);
      const ids = propiedadesEnTexto(m.texto, props);
      if (!ids.length) { if (tieneFicha(m.texto)) sinProp.push(String(m.texto).slice(0, 120)); continue; }
      const ficha = !!m.mia && tieneFicha(m.texto);
      for (const prop of ids) {
        const p = props.find(x => x.id === prop) || {};
        const k = `${prop} ${p.direccion || ''} (${mes})`;
        res[k] = res[k] || { consultas: new Set(), fichas: new Set(), anuncio: new Set() };
        const c = cifrar(m.contacto);
        res[k].consultas.add(c);
        if (ficha) res[k].fichas.add(c);
        if (m.anuncio) res[k].anuncio.add(c);
        if (soloProbar) continue;
        const datos = { prop, mes, visto: admin.firestore.FieldValue.serverTimestamp(), origen: 'web' };
        if (ficha) datos.ficha = true;
        if (m.anuncio) datos.anuncio = true;
        escrituras.push(db.collection('waConsultas').doc(`${c}_${prop}_${mes}`).set(datos, { merge: true }));
      }
    }
    await Promise.all(escrituras);
    const resumen = Object.fromEntries(Object.entries(res).map(([k, v]) => [k, { consultas: v.consultas.size, fichas: v.fichas.size, deAnuncio: v.anuncio.size }]));
    return { statusCode: 200, body: JSON.stringify({ ok: true, guardadas: escrituras.length, resumen, sinPropiedad: sinProp.slice(0, 30) }) };
  } catch (err) {
    return { statusCode: 500, body: JSON.stringify({ error: err.message }) };
  }
};
