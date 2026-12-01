// Trae las consultas de Inmobusqueda y las suma a los informes a propietarios.
// - Entra al panel de Inmobusqueda con el usuario de la inmobiliaria.
// - Lee el listado de "Propiedades > Consultas" y cuenta cuántas hubo por propiedad en el mes.
// - Cruza cada aviso con la propiedad de los informes por dirección y guarda la cantidad
//   en el mes de esa propiedad (campo "cIb").
// - Lee las vistas de la ficha de cada aviso (son acumuladas) y calcula las del mes (campo "vistasIb"). Solo guarda cantidades: ni nombres, ni teléfonos, ni mails.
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
    if (!/charset/.test(ct) && html.includes('\uFFFD')) html = buf.toString('latin1');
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

async function enParalelo(items, cuantos, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(cuantos, items.length) }, async () => {
    while (i < items.length) { const k = i++; try { out[k] = await fn(items[k]); } catch (e) { out[k] = null; } }
  }));
  return out;
}

async function consultasDelMes(s, html, mes) {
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

// Listado de avisos (Propiedades > Buscar): código IB, título, dirección y estado.
function leerListado(html) {
  const out = [];
  for (const t of html.split(/<tr[\s>]/i).slice(1)) {
    const id = (t.match(/propiedad\.ficha\.php\?id=(\d+)/) || [])[1];
    if (!id) continue;
    const tit = t.match(/property-title[^>]*>([\s\S]*?)<\/div>/i), dir = t.match(/property-address[^>]*>([\s\S]*?)<\/div>/i);
    const linea = x => x ? texto(x[1]).join(' ') : '';
    const estado = (texto(t).join(' ').match(/\b(ALQUILADA|VENDIDA|RESERVADA|DISPONIBLE|PAUSADA|SUSPENDIDA)\b/i) || [])[1] || '';
    out.push({ ib: id, titulo: linea(tit), direccion: linea(dir), estado: estado.toUpperCase() });
  }
  return out;
}

// El listado se carga por detrás (propiedad.listar.json.php) con los filtros por defecto del buscador.
const FILTROS = { fichas: '0', tipo: '0', operacion: '99', moneda: '0', disponible: '200', publicada: '0', localidad_id: '0', barrio_id: '0',
  garage: '7', banos: '5000', ubicacionenplanta: '4', actualizado: '0', vendedor: '0', propietario: '0', antiguedad: '200', antiguedad2: '200',
  estado: '99', estado2: '99', camas: '0', ocupantes: '0', provinciaid: '0', partidoid: '0', localidadid: '0', barrioid: '0',
  eid: '0', reidc: '0', listado: '0', enrevision: '0' };

async function avisos(s) {
  const pag = (await s.pedir(`${BASE}/atlas/propiedad/propiedad.listar.php`)).html;
  const sid = (pag.match(/name=["']sid["'][^>]*value=["']([^"']*)/i) || pag.match(/value=["']([^"']*)["'][^>]*name=["']sid["']/i) || [])[1] || '';
  const vistos = {}, lista = [];
  for (let pagina = 1; pagina <= 15; pagina++) {
    const body = new URLSearchParams({ ...FILTROS, sid, pagina: String(pagina) }).toString();
    const r = await s.pedir(`${BASE}/atlas/propiedad/propiedad.listar.json.php?aleatorio=${Math.random()}`, { method: 'POST', body });
    let d = null; try { d = JSON.parse(r.html); } catch (e) {}
    let filas = [];
    try { filas = typeof d.propiedades === 'string' ? JSON.parse(d.propiedades) : (d.propiedades || []); } catch (e) {}
    const limpio = v => texto(String(v == null ? '' : v)).join(' ');
    let nuevos = 0;
    (Array.isArray(filas) ? filas : []).forEach(f => {
      const ib = String(f.real_id || (String(f.enlace_ficha || '').match(/id=(\d+)/) || [])[1] || '');
      if (!ib || vistos[ib]) return;
      vistos[ib] = 1; nuevos++;
      lista.push({ ib, titulo: `${limpio(f.tipo)} en ${limpio(f.operacion)}`, direccion: limpio(f.direccion), estado: limpio(f.estado).toUpperCase() });
    });
    const total = d ? +d.cantidad_resultados || 0 : 0;
    if (!nuevos || (total && lista.length >= total)) break;
  }
  return lista;
}

// Ficha del aviso: vistas acumuladas desde que se publicó y fecha de publicación en Inmobusqueda.
async function ficha(s, ib) {
  const t = texto((await s.pedir(`${BASE}/atlas/propiedad/propiedad.ficha.php?id=${ib}`)).html).join(' ');
  const v = t.match(/Ficha en inmobusqueda\s*:\s*([\d.]+)\s*Vistas/i);
  const f = t.match(/Publicada\s*:\s*(\d{2})-(\d{2})-(\d{4})/i);
  return v ? { total: +v[1].replace(/\./g, ''), publicada: f ? `${f[3]}-${f[2]}-${f[1]}` : null } : null;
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

// Pistas en el texto (título del aviso, dirección cargada en Visitas, mensaje de WhatsApp) para
// desempatar cuando en la misma dirección hay más de una propiedad: alquiler / venta, monoambiente / depto, etc.
function pistas(texto) {
  const t = String(texto || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  const p = {};
  if (/alquil|inquilin|garant|mensual|por mes/.test(t)) p.op = 'Alquiler';
  else if (/venta|vend|compr|escritur|u\$s|usd|dolar/.test(t)) p.op = 'Venta';
  if (/\bmono(ambiente)?s?\b/.test(t)) p.mono = true;
  else if (/\b(depto|dpto|departamento)\b|dormitorio|\b[2-9] ?amb/.test(t)) p.mono = false;
  const tipos = { casa: /\bcasa\b/, ph: /\bph\b/, local: /\blocal\b/, oficina: /\boficina\b/, terreno: /\b(terreno|lote)\b/, cochera: /\bcochera\b/, departamento: /\b(depto|dpto|departamento|mono(ambiente)?)\b/ };
  for (const [k, re] of Object.entries(tipos)) if (re.test(t)) { p.tipo = k; break; }
  return p;
}

function desempatar(cand, texto) {
  const p = pistas(texto);
  const filtros = [
    p.op && (x => !x.operacion || x.operacion === p.op),
    p.tipo && (x => !x.tipo || x.tipo.toLowerCase().includes(p.tipo)),
    p.mono === true && (x => x.ambientes == null ? true : x.ambientes <= 1),
    p.mono === false && (x => x.ambientes == null ? true : x.ambientes >= 2)
  ].filter(Boolean);
  for (const f of filtros) {
    const r = cand.filter(f);
    if (r.length) cand = r; // si una pista deja sin candidatos, se ignora
    if (cand.length === 1) break;
  }
  return cand;
}

function buscarPropiedad(props, aviso) {
  const porCodigo = props.filter(p => p.codigoIb === aviso.ib);
  if (porCodigo.length === 1) return porCodigo[0];
  const texto = [aviso.titulo, aviso.texto, aviso.direccion].filter(Boolean).join(' ');
  let cand = props.map(p => ({ p, pts: coincide(aviso.direccion, p.direccion) })).filter(x => x.pts > 0);
  // El título del aviso (Inmobusqueda) dice si es venta o alquiler: ahí es obligatorio que coincida.
  const op = /alquiler/i.test(aviso.titulo || '') ? 'Alquiler' : /venta/i.test(aviso.titulo || '') ? 'Venta' : null;
  if (op) cand = cand.filter(x => !x.p.operacion || x.p.operacion === op);
  if (!cand.length) return null;
  const max = Math.max(...cand.map(x => x.pts));
  let lista = cand.filter(x => x.pts === max).map(x => x.p);
  if (lista.length > 1) lista = desempatar(lista, texto);
  if (lista.length > 1) { const activas = lista.filter(x => !x.bajaTokko); if (activas.length) lista = activas; }
  return lista.length === 1 ? lista[0] : null;
}

function hoyAR() { return new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10); }
function mesSiguiente(mes) { const [y, m] = mes.split('-').map(Number); return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7); }

// Vistas del mes = vistas acumuladas al empezar el mes siguiente − vistas acumuladas al empezar el mes.
// Las acumuladas se anotan cada vez que corre (el día 1 de cada mes, solo). El primer mes solo se puede
// calcular si el aviso se publicó dentro de ese mes.
function vistasDelMes(hist, mes, total, publicada) {
  const hoy = hoyAR(), sig = mesSiguiente(mes);
  const primera = (desde, hasta) => Object.keys(hist || {}).filter(d => d >= desde && d <= hasta).sort()[0];
  let fin = null;
  if (hoy < sig + '-01') fin = total; // mes en curso: lo que va del mes
  else { const d = primera(sig + '-01', sig + '-03'); fin = d ? hist[d] : (hoy <= sig + '-03' ? total : null); }
  let ini = null;
  const d0 = primera(mes + '-01', mes + '-03');
  if (d0) ini = hist[d0];
  else if (publicada && publicada >= mes + '-01') ini = 0;
  return ini != null && fin != null ? Math.max(0, fin - ini) : null;
}

async function sincronizar(mes) {
  const db = admin.firestore();
  const hoy = hoyAR();
  const s = nuevaSesion();
  const html = await ingresar(s);
  const [consultas, lista] = [await consultasDelMes(s, html, mes), await avisos(s)];

  const snap = await db.collection(COL).get();
  const props = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  const porId = Object.fromEntries(props.map(p => [p.id, p]));

  // 1) Cada aviso publicado en Inmobusqueda con su propiedad de los informes.
  const ibAProp = {};
  for (const a of lista) {
    const fijo = props.find(p => p.codigoIb === a.ib);
    if (fijo) { ibAProp[a.ib] = fijo.id; continue; }
    if (/ALQUILADA|VENDIDA/.test(a.estado)) continue;
    const p = buscarPropiedad(props.filter(x => !x.bajaTokko), a);
    if (p) ibAProp[a.ib] = p.id;
  }
  const propAIb = {};
  Object.entries(ibAProp).forEach(([ib, id]) => {
    const a = lista.find(x => x.ib === ib);
    const actual = propAIb[id] && lista.find(x => x.ib === propAIb[id]);
    if (!actual || (/ALQUILADA|VENDIDA/.test(actual.estado) && !/ALQUILADA|VENDIDA/.test(a.estado))) propAIb[id] = ib;
  });

  // 2) Consultas del mes por propiedad.
  const porAviso = {};
  consultas.forEach(c => {
    porAviso[c.ib] = porAviso[c.ib] || { ib: c.ib, titulo: c.titulo, direccion: c.direccion, cantidad: 0 };
    porAviso[c.ib].cantidad++;
  });
  const consultasProp = {}, sinCruzar = [];
  for (const a of Object.values(porAviso)) {
    const id = ibAProp[a.ib] || (buscarPropiedad(props, a) || {}).id;
    if (!id) { sinCruzar.push(a); continue; }
    consultasProp[id] = (consultasProp[id] || 0) + a.cantidad;
  }

  // 3) Vistas: se lee la ficha de cada aviso cruzado.
  const ids = Object.keys(propAIb);
  const fichas = await enParalelo(ids, 8, id => ficha(s, propAIb[id]));
  const vistasProp = {};
  ids.forEach((id, i) => { if (fichas[i]) vistasProp[id] = fichas[i]; });

  // 4) Guardar.
  let actualizadas = 0, conVistas = 0;
  await enParalelo(props, 8, async p => {
    const cambiosProp = {};
    if (propAIb[p.id] && p.codigoIb !== propAIb[p.id]) cambiosProp.codigoIb = propAIb[p.id];
    const f = vistasProp[p.id];
    let vMes = null;
    if (f) {
      const hist = { ...(p.ibVistas || {}) };
      vMes = vistasDelMes(hist, mes, f.total, f.publicada);
      hist[hoy] = f.total;
      cambiosProp.ibVistas = hist;
      if (f.publicada) cambiosProp.ibPublicada = f.publicada;
    }
    if (Object.keys(cambiosProp).length) await db.collection(COL).doc(p.id).set(cambiosProp, { merge: true });

    const ref = db.collection(COL).doc(p.id).collection('meses').doc(mes);
    const doc = await ref.get();
    const ex = doc.exists ? doc.data() : null;
    const cant = consultasProp[p.id] || 0;
    const cambios = {};
    if (cant || (ex && ex.cIb != null)) { if (!ex || ex.cIb !== cant) cambios.cIb = cant; }
    if (vMes != null && (!ex || ex.vistasIb !== vMes)) cambios.vistasIb = vMes;
    if (f && (!ex || ex.vistasIbTotal !== f.total)) cambios.vistasIbTotal = f.total;
    if (vMes != null) conVistas++;
    if (!Object.keys(cambios).length) return;
    if (!ex && cambios.cIb == null && cambios.vistasIb == null) return; // no crear meses solo con el total
    cambios.mes = mes; cambios.ibAuto = true;
    if (ex && ex.rec && !ex.textoEditado && (cambios.cIb != null || cambios.vistasIb != null)) cambios.rec = admin.firestore.FieldValue.delete();
    await ref.set(cambios, { merge: true });
    actualizadas++;
  });

  const res = {
    mes, ultimaSync: new Date().toISOString(),
    total: consultas.length, avisos: lista.filter(a => !/ALQUILADA|VENDIDA/.test(a.estado)).length,
    cruzados: ids.length, conVistas,
    cruzadas: Object.values(consultasProp).reduce((x, y) => x + y, 0), actualizadas,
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

exports._interno = { sincronizar, mesAnterior, leerPagina, leerListado, coincide, buscarPropiedad, vistasDelMes };
