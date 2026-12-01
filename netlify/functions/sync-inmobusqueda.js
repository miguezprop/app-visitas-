// Trae las consultas de Inmobusqueda y las suma a los informes a propietarios.
// - Entra al panel de Inmobusqueda con el usuario de la inmobiliaria.
// - Lee el listado de "Propiedades > Consultas" y cuenta cuántas hubo por propiedad en el mes.
// - Cruza cada aviso con la propiedad de los informes por dirección y guarda la cantidad
//   en el mes de esa propiedad (campo "cIb"). Solo guarda cantidades: ni nombres, ni teléfonos, ni mails.
// Se usa desde informes.html (botón) y lo corre solo el día 1 de cada mes (inmobusqueda-mensual.js).
// Necesita en Netlify: INMOBUSQUEDA_USUARIO e INMOBUSQUEDA_PASSWORD.
const admin = require('firebase-admin');

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT))
  });
}

const COL = 'informes_propiedades';
const CFG = 'informes_config';
const BASE = 'https://control.inmobusqueda.com.ar';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';

/* ---------- Sesión en Inmobusqueda ---------- */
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
        headers: { 'User-Agent': UA, Cookie: cookie(), ...(cuerpo ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) }
      });
      guardar(r);
      const loc = r.headers.get('location');
      if (r.status >= 300 && r.status < 400 && loc) { actual = new URL(loc, actual).href; metodo = 'GET'; cuerpo = undefined; continue; }
      break;
    }
    const buf = Buffer.from(await r.arrayBuffer());
    const ct = (r.headers.get('content-type') || '').toLowerCase();
    let html = buf.toString(/iso-8859|latin1|windows-1252/.test(ct) ? 'latin1' : 'utf8');
    if (!/charset/.test(ct) && html.includes('�')) html = buf.toString('latin1');
    return { status: r.status, url: actual, html };
  }
  return { pedir };
}

async function ingresar(s) {
  const usuario = process.env.INMOBUSQUEDA_USUARIO, password = process.env.INMOBUSQUEDA_PASSWORD;
  if (!usuario || !password) throw new Error('Faltan cargar INMOBUSQUEDA_USUARIO e INMOBUSQUEDA_PASSWORD en Netlify.');
  await s.pedir('https://www.inmobusqueda.com.ar/admin.php');
  const body = new URLSearchParams({ usuario, password, enviar: 'Ingresar', width: '1366', height: '768', recordarme: '1' }).toString();
  await s.pedir(BASE + '/login.php', { method: 'POST', body });
  const prueba = await s.pedir(BASE + '/atlas/propiedad/consultas.php');
  if (!/consultas/i.test(prueba.html) || /name=["']?password/i.test(prueba.html)) {
    throw new Error('Inmobusqueda no aceptó el usuario o la contraseña.');
  }
  return prueba.html;
}

/* ---------- Lectura del listado de consultas ---------- */
const ENT = { amp: '&', nbsp: ' ', quot: '"', lt: '<', gt: '>', deg: '°', ordm: 'º', ntilde: 'ñ', Ntilde: 'Ñ', aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú' };
function texto(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<(br|\/div|\/p|\/a|\/span|\/b|\/strong|\/h\d|\/li|\/td)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(#\d+|[a-z]+);/gi, (m, e) => e[0] === '#' ? String.fromCharCode(+e.slice(1)) : (ENT[e] ?? m))
    .split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

function leerPagina(html) {
  const out = [];
  const trozos = html.split(/card2026/).slice(1);
  for (const t of trozos) {
    const ib = t.match(/\(IB-(\d+)\)/);
    const f = t.match(/(\d{2})-(\d{2})-(\d{4})/);
    if (!ib || !f) continue;
    const id = (t.match(/marcarcomoLeida\((\d+)\)/) || t.match(/detalleconsulta(\d+)/) || [])[1] || null;
    const lineas = texto(t);
    const iTit = lineas.findIndex(l => /\(IB-\d+\)/.test(l));
    const titulo = iTit >= 0 ? lineas[iTit].replace(/\(IB-\d+\)/, '').trim() : '';
    const direccion = iTit >= 0 && lineas[iTit + 1] && !/@|^tel|leida/i.test(lineas[iTit + 1]) ? lineas[iTit + 1] : '';
    out.push({ id, fecha: `${f[3]}-${f[2]}-${f[1]}`, ib: ib[1], titulo, direccion });
  }
  return out;
}

async function consultasDelMes(mes) {
  const s = nuevaSesion();
  let html = await ingresar(s);
  const desde = mes + '-01', hasta = mes + '-31';
  const vistas = new Set(), lista = [];
  for (let pag = 1; pag <= 150; pag++) {
    if (pag > 1) html = (await s.pedir(`${BASE}/atlas/propiedad/consultas.php?pagina=${pag}`)).html;
    const items = leerPagina(html);
    if (!items.length) break;
    for (const c of items) {
      const clave = c.id || `${c.fecha}|${c.ib}|${lista.length}`;
      if (vistas.has(clave)) continue;
      vistas.add(clave);
      if (c.fecha >= desde && c.fecha <= hasta) lista.push(c);
    }
    // El listado viene de la más nueva a la más vieja: cuando toda la página es anterior al mes, se corta.
    if (items.every(c => c.fecha < desde)) break;
  }
  return lista;
}

/* ---------- Cruce con las propiedades de los informes ---------- */
const nums = d => (String(d || '').match(/\d+/g) || []).map(Number);
const norm = d => String(d || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

function coincide(dirIb, dirProp) {
  if (!dirIb || !dirProp) return 0;
  if (norm(dirIb) === norm(dirProp)) return 3;
  const a = nums(dirIb), b = nums(dirProp);
  if (!a.length || !b.length || a[0] !== b[0]) return 0;
  const altA = a.slice(1).find(x => x >= 100), altB = b.slice(1).find(x => x >= 100);
  if (altA && altB) return altA === altB ? 2 : 0;
  const ra = a.slice(1).filter(x => x < 100), rb = b.slice(1).filter(x => x < 100);
  if (!ra.length || !rb.length) return 0;
  const [chico, grande] = ra.length <= rb.length ? [ra, rb] : [rb, ra];
  return chico.every(x => grande.includes(x)) ? 1 : 0;
}

function buscarPropiedad(props, aviso) {
  const porCodigo = props.filter(p => p.codigoIb === aviso.ib);
  if (porCodigo.length === 1) return porCodigo[0];
  const op = /alquiler/i.test(aviso.titulo) ? 'Alquiler' : /venta/i.test(aviso.titulo) ? 'Venta' : null;
  let cand = props.map(p => ({ p, pts: coincide(aviso.direccion, p.direccion) })).filter(x => x.pts > 0);
  if (op) cand = cand.filter(x => !x.p.operacion || x.p.operacion === op);
  if (!cand.length) return null;
  const max = Math.max(...cand.map(x => x.pts));
  cand = cand.filter(x => x.pts === max);
  if (cand.length > 1) cand = cand.filter(x => !x.p.bajaTokko);
  return cand.length === 1 ? cand[0].p : null;
}

async function sincronizar(mes) {
  const db = admin.firestore();
  const consultas = await consultasDelMes(mes);

  const avisos = {};
  consultas.forEach(c => {
    avisos[c.ib] = avisos[c.ib] || { ib: c.ib, titulo: c.titulo, direccion: c.direccion, cantidad: 0 };
    avisos[c.ib].cantidad++;
  });

  const snap = await db.collection(COL).get();
  const props = snap.docs.map(d => ({ id: d.id, ...d.data() }));

  const porProp = {}, sinCruzar = [];
  for (const a of Object.values(avisos)) {
    const p = buscarPropiedad(props, a);
    if (!p) { sinCruzar.push(a); continue; }
    porProp[p.id] = (porProp[p.id] || 0) + a.cantidad;
    if (p.codigoIb !== a.ib) await db.collection(COL).doc(p.id).set({ codigoIb: a.ib }, { merge: true });
  }

  // Guarda la cantidad en el mes de cada propiedad. Si ya había un número de Inmobusqueda y ahora es 0, lo pone en 0.
  let actualizadas = 0;
  for (const p of props) {
    const ref = db.collection(COL).doc(p.id).collection('meses').doc(mes);
    const cant = porProp[p.id] || 0;
    const doc = await ref.get();
    const ex = doc.exists ? doc.data() : null;
    if (!ex && !cant) continue;
    if (ex && ex.cIb === cant) continue;
    const cambios = { mes, cIb: cant, ibAuto: true };
    // Si la recomendación se había calculado con otros números y el texto no se editó a mano, se vuelve a calcular al abrirla.
    if (ex && ex.rec && !ex.textoEditado) cambios.rec = admin.firestore.FieldValue.delete();
    await ref.set(cambios, { merge: true });
    actualizadas++;
  }

  const res = {
    mes, ultimaSync: new Date().toISOString(),
    total: consultas.length, avisos: Object.keys(avisos).length,
    cruzadas: Object.values(porProp).reduce((s, x) => s + x, 0), actualizadas,
    sinCruzar: sinCruzar.sort((a, b) => b.cantidad - a.cantidad)
  };
  await db.collection(CFG).doc('inmobusqueda').set({ ...res, ['mes_' + mes]: res.ultimaSync }, { merge: true });
  return res;
}

function mesAnterior() {
  const d = new Date(Date.now() - 3 * 3600 * 1000);
  const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1));
  return x.toISOString().slice(0, 7);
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

exports._interno = { sincronizar, mesAnterior, leerPagina, coincide };
