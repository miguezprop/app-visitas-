// Recibe los mensajes de WhatsApp Business (webhook de Meta) y cuenta las consultas por propiedad.
// - Lee los mensajes que entran de clientes ("messages") y los que manda la inmobiliaria desde la app
//   del celular ("smb_message_echoes"), para encontrar de qué propiedad se habla: links de la web
//   (/p/ID), códigos de Tokko (MPH14518299), códigos de Inmobusqueda (IB-123456) o direcciones (54 e/ 7 y 8).
// - Guarda solo: contacto cifrado (no el número), propiedad y mes. No guarda el texto de los mensajes.
// - Cada contacto cuenta una vez por propiedad por mes. sync-whatsapp.js las pasa a los informes.
// Necesita en Netlify: WA_VERIFY_TOKEN (lo inventamos nosotros) y WA_APP_SECRET (de la app de Meta).
const admin = require('firebase-admin');
const crypto = require('crypto');
const { buscarPropiedad } = require('./sync-inmobusqueda')._interno;

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT))
  });
}

const COL = 'informes_propiedades';
const DESTINO = 'waConsultas';

let CACHE = { props: null, hasta: 0 };
async function propiedades(db) {
  if (CACHE.props && Date.now() < CACHE.hasta) return CACHE.props;
  const props = (await db.collection(COL).get()).docs.map(d => ({ id: d.id, ...d.data() }));
  CACHE = { props, hasta: Date.now() + 10 * 60 * 1000 };
  return props;
}

function mesAR(seg) {
  const f = new Date((seg ? seg * 1000 : Date.now()) - 3 * 3600 * 1000);
  return f.toISOString().slice(0, 7);
}

// Devuelve los ids de propiedad (docs de informes) que se mencionan en un texto.
function propiedadesEnTexto(texto, props) {
  const t = String(texto || '');
  const ids = new Set();
  const porId = new Set(props.map(p => p.id));
  const tk = id => { if (porId.has('tk' + id)) ids.add('tk' + id); };
  for (const m of t.matchAll(/\/(?:p|propiedad|property)\/(\d{5,9})/gi)) tk(m[1]);
  for (const m of t.matchAll(/\b[A-Z]{3}(\d{6,9})\b/g)) tk(m[1]);
  for (const m of t.matchAll(/\bIB-?(\d{5,7})\b/gi)) { const p = props.find(x => x.codigoIb === m[1]); if (p) ids.add(p.id); }
  for (const m of t.matchAll(/\b(\d{1,3}(?:\s*bis)?)\s*(?:n[°º.]?\s*(\d{2,5})\s*)?(?:e\/|entre|e\s)\s*(\d{1,3}(?:\s*bis)?)\s*y\s*(\d{1,3}(?:\s*bis)?)/gi)) {
    const dir = `${m[1]}${m[2] ? ' N°' + m[2] : ''} e/ ${m[3]} y ${m[4]}`;
    const p = buscarPropiedad(props, { direccion: dir, titulo: '', texto: t, ib: '-' });
    if (p) ids.add(p.id);
  }
  return [...ids];
}

// Mensaje con la ficha de la propiedad: link de la web o código de Tokko / Inmobusqueda.
const tieneFicha = t => /\/(?:p|propiedad|property)\/\d{5,9}|\b[A-Z]{3}\d{6,9}\b|\bIB-?\d{5,7}\b/i.test(String(t || ''));

function textoDe(msg) {
  if (!msg) return '';
  return [msg.text && msg.text.body, msg.image && msg.image.caption, msg.document && msg.document.caption,
    msg.video && msg.video.caption, msg.button && msg.button.text, msg.referral && msg.referral.source_url,
    msg.referral && msg.referral.headline, msg.referral && msg.referral.body].filter(Boolean).join(' ');
}

const cifrar = tel => crypto.createHash('sha256').update('miguez|' + String(tel).replace(/\D/g, '')).digest('hex').slice(0, 20);

function firmaValida(event) {
  const secreto = process.env.WA_APP_SECRET;
  if (!secreto) return true; // sin secreto cargado no se puede verificar
  const firma = String((event.headers || {})['x-hub-signature-256'] || '');
  const cuerpo = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64') : Buffer.from(event.body || '', 'utf8');
  const esperado = 'sha256=' + crypto.createHmac('sha256', secreto).update(cuerpo).digest('hex');
  return firma.length === esperado.length && crypto.timingSafeEqual(Buffer.from(firma), Buffer.from(esperado));
}

exports.handler = async (event) => {
  // Verificación que hace Meta al configurar el webhook.
  if (event.httpMethod === 'GET') {
    const q = event.queryStringParameters || {};
    if (q['hub.mode'] === 'subscribe' && process.env.WA_VERIFY_TOKEN && q['hub.verify_token'] === process.env.WA_VERIFY_TOKEN) {
      return { statusCode: 200, body: String(q['hub.challenge'] || '') };
    }
    return { statusCode: 403, body: 'Forbidden' };
  }
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method not allowed' };
  if (!firmaValida(event)) { console.warn('wa-webhook: firma inválida (revisar WA_APP_SECRET)'); return { statusCode: 401, body: 'Firma inválida' }; }

  let data = {};
  try { data = JSON.parse(event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body || '{}'); } catch (e) {}

  try {
    const db = admin.firestore();
    const pendientes = []; // [contacto, texto, timestamp]
    for (const entry of data.entry || []) {
      for (const ch of entry.changes || []) {
        const v = ch.value || {};
        if (ch.field === 'messages') (v.messages || []).forEach(m => pendientes.push([m.from, textoDe(m), +m.timestamp, false]));
        if (ch.field === 'smb_message_echoes') (v.message_echoes || []).forEach(m => pendientes.push([m.to, textoDe(m), +m.timestamp, true]));
      }
    }
    const conTexto = pendientes.filter(([c, t]) => c && t);
    const campos = [...new Set((data.entry || []).flatMap(e => (e.changes || []).map(c => c.field)))];
    let contadas = 0;
    if (conTexto.length) {
      const props = await propiedades(db);
      const escrituras = [];
      for (const [contacto, texto, ts, deLaInmobiliaria] of conTexto) {
        const mes = mesAR(ts);
        const ficha = deLaInmobiliaria && tieneFicha(texto);
        for (const prop of propiedadesEnTexto(texto, props)) {
          const id = `${cifrar(contacto)}_${prop}_${mes}`;
          const datos = { prop, mes, visto: admin.firestore.FieldValue.serverTimestamp() };
          // Si la inmobiliaria le mandó la ficha (link o código), cuenta también como ficha enviada.
          if (ficha) datos.ficha = true;
          escrituras.push(db.collection(DESTINO).doc(id).set(datos, { merge: true }));
        }
      }
      await Promise.all(escrituras);
      contadas = escrituras.length;
    }
    // Registro sin datos personales: qué tipo de aviso llegó y cuántas consultas se contaron.
    console.log(`wa-webhook: campos=${campos.join(',') || '-'} mensajes=${pendientes.length} conTexto=${conTexto.length} contadas=${contadas}`);
  } catch (err) {
    console.error('wa-webhook: ' + err.message);
  }
  // Siempre 200, para que Meta no reintente.
  return { statusCode: 200, body: 'ok' };
};

exports._interno = { propiedadesEnTexto, mesAR };
