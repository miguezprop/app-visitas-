// Trae de Meta Ads cuánto se invirtió en pauta por propiedad en el mes, y cuántos formularios (leads) entraron.
// Cruza cada anuncio con su propiedad por: link de la ficha (/p/ID), código de Tokko, o dirección
// escrita en el nombre del anuncio / conjunto / campaña o en el texto del anuncio.
// Guarda en informes_propiedades/{id}/meses/{mes}: pauta='si', inversionPauta (ARS), leadsPauta y convPauta
// (conversaciones de WhatsApp/Messenger que inició cada anuncio, según Meta: así se cuentan aunque el chat no nombre la propiedad).
// Si alguien cargó la inversión a mano, no se pisa: queda en inversionMeta para comparar.
// Se usa desde informes.html (botón) y corre solo el día 1 de cada mes (pauta-mensual.js).
// Necesita en Netlify: META_ADS_TOKEN (token de usuario del sistema con ads_read).
const admin = require('firebase-admin');
const { propiedadesEnTexto } = require('./wa-webhook')._interno;

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT))
  });
}

const COL = 'informes_propiedades';
const CFG = 'informes_config';
// Cuentas publicitarias: la de Migmarch (531872936543490, de donde salen las campañas) y la de Miguez Propiedades.
const CUENTAS = (process.env.META_ADS_CUENTAS || '531872936543490,1089373072175019').split(',').map(x => 'act_' + x.trim().replace(/^act_/, '')).filter(x => x.length > 4);
const API = 'https://graph.facebook.com/v21.0/';

function mesAnterior() {
  const d = new Date(Date.now() - 3 * 3600 * 1000);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
}

async function graph(ruta, params = {}) {
  const u = new URL(API + ruta);
  Object.entries(params).forEach(([k, v]) => u.searchParams.set(k, typeof v === 'string' ? v : JSON.stringify(v)));
  u.searchParams.set('access_token', process.env.META_ADS_TOKEN);
  const r = await fetch(u);
  const j = await r.json();
  if (j.error) throw new Error('Meta: ' + j.error.message);
  return j;
}

async function todas(ruta, params) {
  let out = [], j = await graph(ruta, params);
  for (let i = 0; i < 30; i++) {
    out = out.concat(j.data || []);
    if (!j.paging || !j.paging.next) break;
    const r = await fetch(j.paging.next); j = await r.json();
    if (j.error) throw new Error('Meta: ' + j.error.message);
  }
  return out;
}


// Nombres cortos de campaña como "Mono 54 ok" o "Duplex 132 nuevo": tipo + primer número de la dirección.
const TIPOS = [['mono', /mono/i], ['duplex', /d[uú]plex/i], ['depto', /depto|departamento|dpto/i], ['casa', /casa/i], ['ph', /\bph\b/i], ['local', /local/i], ['lote', /lote|terreno/i], ['cochera', /cochera/i], ['oficina', /oficina/i]];
function porNombreCorto(nombres, props) {
  const out = new Set();
  for (const n of nombres) {
    for (const m of String(n || '').matchAll(/\b(mono(?:ambiente)?|d[uú]plex|depto|departamento|dpto|casa|ph|local|lote|terreno|cochera|oficina)\s+(\d{1,3})\b/gi)) {
      const tipo = (TIPOS.find(([, r]) => r.test(m[1])) || [])[0];
      const num = m[2];
      let c = props.filter(p => !p.bajaTokko && (String(p.direccion || '').replace(/^\D+/, '').match(/^\d+/) || [])[0] === num);
      if (c.length > 1) {
        const t = c.filter(p => {
          const txt = `${p.direccion || ''} ${p.tipo || ''}`.toLowerCase();
          if (tipo === 'mono') return /mono/.test(txt) || +p.ambientes === 1;
          if (tipo === 'duplex') return /duplex|casa|\bph\b/.test(txt.normalize('NFD').replace(/[\u0300-\u036f]/g, ''));
          if (tipo === 'depto') return /depart|depto/.test(txt) && !/mono/.test(txt);
          return tipo && new RegExp(tipo.slice(0, 4), 'i').test(txt.normalize('NFD').replace(/[\u0300-\u036f]/g, ''));
        });
        if (t.length) c = t;
      }
      if (c.length === 1) out.add(c[0].id);
    }
  }
  return [...out];
}

const LEADS = ['lead', 'onsite_conversion.lead_grouped', 'leadgen_grouped'];
const CONV = ['onsite_conversion.messaging_conversation_started_7d'];

async function sincronizar(mes) {
  if (!process.env.META_ADS_TOKEN) throw new Error('Falta META_ADS_TOKEN en Netlify');
  const [a, m] = mes.split('-').map(Number);
  const desde = `${mes}-01`;
  const hasta = new Date(Date.UTC(a, m, 0)).toISOString().slice(0, 10);

  let filas = [];
  const errores = [];
  for (const cuenta of CUENTAS) {
    try {
      filas = filas.concat(await todas(`${cuenta}/insights`, {
        level: 'ad', time_range: { since: desde, until: hasta },
        fields: 'ad_id,ad_name,adset_name,campaign_name,spend,actions', limit: '500'
      }));
    } catch (e) { errores.push(`${cuenta.slice(4)}: ${e.message}`); }
  }
  if (errores.length === CUENTAS.length) throw new Error(errores.join(' / '));
  const conGasto = filas.filter(f => +f.spend > 0);

  // Texto de cada anuncio (links, título, cuerpo) para encontrar la propiedad.
  const textos = {};
  for (let i = 0; i < conGasto.length; i += 40) {
    const ids = conGasto.slice(i, i + 40).map(f => f.ad_id).join(',');
    try {
      const j = await graph('', { ids, fields: 'name,creative{name,title,body,link_url,object_url,object_story_spec,asset_feed_spec}' });
      Object.entries(j).forEach(([id, ad]) => { textos[id] = JSON.stringify(ad).replace(/\\\//g, '/'); });
    } catch (e) { /* anuncios borrados: se usa solo el nombre */ }
  }

  const db = admin.firestore();
  const props = (await db.collection(COL).get()).docs.map(d => ({ id: d.id, ...d.data() }));
  const porProp = {}, sinCruzar = [];
  for (const f of conGasto) {
    const texto = [f.ad_name, f.adset_name, f.campaign_name, textos[f.ad_id] || ''].join(' | ');
    let ids = propiedadesEnTexto(texto, props);
    if (!ids.length) ids = porNombreCorto([f.ad_name, f.adset_name, f.campaign_name], props);
    if (!ids.length) { sinCruzar.push(`${f.campaign_name} › ${f.ad_name} ($${Math.round(+f.spend)})`); continue; }
    const leads = (f.actions || []).filter(x => LEADS.includes(x.action_type)).reduce((s, x) => Math.max(s, +x.value || 0), 0);
    const conv = (f.actions || []).filter(x => CONV.includes(x.action_type)).reduce((s, x) => s + (+x.value || 0), 0);
    for (const id of ids) {
      porProp[id] = porProp[id] || { gasto: 0, leads: 0, conv: 0, anuncios: [] };
      porProp[id].gasto += +f.spend / ids.length;
      porProp[id].leads += leads / ids.length;
      porProp[id].conv += conv / ids.length;
      porProp[id].anuncios.push(f.ad_name);
    }
  }

  let actualizadas = 0;
  for (const [id, x] of Object.entries(porProp)) {
    const ref = db.collection(COL).doc(id).collection('meses').doc(mes);
    const doc = await ref.get();
    const ex = doc.exists ? doc.data() : {};
    const gasto = Math.round(x.gasto);
    const leads = Math.round(x.leads);
    const cambios = { mes, inversionMeta: gasto, leadsPauta: leads, convPauta: Math.round(x.conv), pautaAuto: true, pauta: 'si' };
    const invAMano = ex.inversionPauta != null && !ex.pautaAuto && ex.inversionPauta !== gasto;
    if (!invAMano) cambios.inversionPauta = gasto;
    const otrosAMano = ex.cOtros != null && !ex.leadsAuto && ex.cOtros !== leads;
    if (!otrosAMano && leads) { cambios.cOtros = leads; cambios.leadsAuto = true; }
    if (ex.rec && !ex.textoEditado && ex.pauta !== 'si') cambios.rec = admin.firestore.FieldValue.delete();
    await ref.set(cambios, { merge: true });
    actualizadas++;
  }

  const res = {
    mes, ultimaSync: new Date().toISOString(), anuncios: conGasto.length,
    invertido: Math.round(conGasto.reduce((s, f) => s + +f.spend, 0)),
    propiedades: Object.fromEntries(Object.entries(porProp).map(([id, x]) => [id + ' ' + ((props.find(p => p.id === id) || {}).direccion || ''), { inversion: Math.round(x.gasto), leads: Math.round(x.leads), conversaciones: Math.round(x.conv) }])),
    sinCruzar: sinCruzar.slice(0, 40), errores, actualizadas
  };
  await db.collection(CFG).doc('pauta').set({ ...res, ['mes_' + mes]: res.ultimaSync }, { merge: true });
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
    return { statusCode: 200, body: JSON.stringify({ ok: true, ...(await sincronizar(mes)) }) };
  } catch (err) {
    return { statusCode: 500, body: JSON.stringify({ error: err.message }) };
  }
};

exports._interno = { sincronizar, mesAnterior };
