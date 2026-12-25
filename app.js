/* =====================================================================
   Mis Finanzas — app del celular
   Cargás movimientos (dictando, escribiendo o con atajos), quedan en Supabase como
   "pendientes" y la compu los pasa a Finanzas.xlsm (pc/sincronizar_finanzas.py).
   Todo pasa por las funciones fin_* de la base, que solo responden al dueño.
   ===================================================================== */
const CFG = window.FINANZAS_CONFIG || {};
// lock sin bloqueo: con el candado del navegador, al volver a la app después de horas en segundo plano
// la renovación de la sesión podía quedar trabada y todo pedido se quedaba "cargando" para siempre
const sb = window.supabase && CFG.supabaseUrl ? window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseAnonKey, {
  auth: { lock: async (_nombre, _espera, fn) => await fn() },
}) : null;
// Ningún pedido puede quedar colgado: si no responde a tiempo, error claro
function conTiempo(promesa, ms, msg) {
  let t; const corte = new Promise((_, no) => { t = setTimeout(() => no(new Error(msg)), ms); });
  return Promise.race([promesa, corte]).finally(() => clearTimeout(t));
}
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
const hoyISO = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };
const nf = new Intl.NumberFormat('es-AR', { maximumFractionDigits: 2 });
const money = (n, mon = 'ARS') => (mon === 'USD' ? 'US$ ' : '$ ') + nf.format(Math.round(n * 100) / 100);
const cap = s => s ? s[0].toUpperCase() + s.slice(1) : s;

// Acepta "1500", "1.500", "1.500,50", "1500,5", "2k", "24 lucas"
function parseMonto(str) {
  let s = String(str ?? '').trim().toLowerCase().replace(/\s|\$|us/g, '');
  if (!s) return NaN;
  let mult = 1;
  if (/(k|lucas?)$/.test(s)) { mult = 1000; s = s.replace(/(k|lucas?)$/, ''); }
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  const n = parseFloat(s) * mult;
  return isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : NaN;
}

let toastTimer;
function toast(msg, btn, fn) {
  $('toast-msg').textContent = msg;
  const b = $('toast-btn'); b.textContent = btn || ''; b.classList.toggle('hidden', !btn);
  b.onclick = () => { fn && fn(); $('toast').classList.remove('show'); };
  $('toast').classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').classList.remove('show'), 5000);
}

/* ================= Datos ================= */
// API: se puede reemplazar para probar sin nube
const API = {
  async rpc(fn, args) {
    const { data, error } = await conTiempo(sb.rpc(fn, args || {}), 20000, 'La nube no respondió. Revisá internet y probá de nuevo.');
    if (error) throw error;
    return data;
  },
  esDuenio: () => API.rpc('fin_es_duenio'),
  listar: () => API.rpc('fin_listar'),
  guardar: filas => API.rpc('fin_guardar', { filas }),
  borrar: ids => API.rpc('fin_borrar', { ids }),
  catalogo: () => API.rpc('fin_catalogo'),
  gastoIA: () => API.rpc('fin_ia_gasto'),
  async ia(texto, contexto) {
    const { data, error } = await conTiempo(sb.functions.invoke('finanzas-ia', { body: { texto, contexto, hoy: hoyISO(), esfuerzo: 'high' } }), 75000,
      'La IA no respondió a tiempo. Revisá internet y tocá ↑ de nuevo (o cargalo a mano).');
    let res = data;
    if (error) { try { res = await error.context.json(); } catch (e) { res = { error: navigator.onLine ? error.message : 'Sin conexión' }; } }
    if (!res || res.error) throw new Error(res?.error || 'Sin respuesta');
    return res.filas || [];
  },
};

let USER = null;
const L = { cat: null, movs: [], cola: [] };   // catálogo, movimientos de la nube, cola local sin subir
const KEY = () => 'fin.v1.' + (USER?.id || 'local');
function guardarLocal() {
  try { localStorage.setItem(KEY(), JSON.stringify({ cat: L.cat, movs: L.movs, cola: L.cola })); } catch (e) {}
}
function cargarLocal() {
  try { Object.assign(L, JSON.parse(localStorage.getItem(KEY())) || {}); } catch (e) {}
  L.cola ||= []; L.movs ||= [];
}

// Borrador: lo que le contaste a la IA y las filas sin guardar quedan en el celular, por si salís de la app sin querer
const KEY_B = () => KEY() + '.borrador';
function guardarBorrador() {
  if (!USER) return;
  try {
    const texto = $('ia-texto').value;
    if (texto.trim() || REV.length) localStorage.setItem(KEY_B(), JSON.stringify({ texto, enviado: IA.enviado || '', rev: REV }));
    else localStorage.removeItem(KEY_B());
  } catch (e) {}
}
function recuperarBorrador() {
  let b = null;
  try { b = JSON.parse(localStorage.getItem(KEY_B())); } catch (e) {}
  if (!b || REV.length || $('ia-texto').value.trim()) return;   // ya hay algo en pantalla: no pisarlo
  $('ia-texto').value = b.texto || ''; IA.enviado = b.enviado || '';
  REV = Array.isArray(b.rev) ? b.rev : [];
  pintarRevision(); iaAlto();
  if (REV.length) iaEstado('Recuperé lo que te había quedado sin guardar: revisalo abajo.');
  else if (b.texto) iaEstado('Recuperé lo que habías dictado. Tocá <b>↑</b> para armar las filas.');
}

const CAMPOS = ['id', 'fecha', 'tipo', 'categoria', 'razon', 'donde', 'donde2', 'localidad', 'monto', 'moneda', 'cuenta', 'cuenta_destino', 'nota', 'devolucion', 'dictado', 'sale', 'cuotas', 'revisar'];
const VACIO = { monto: 0, cuotas: 0, devolucion: false, sale: false, revisar: false };
const limpio = m => Object.fromEntries(CAMPOS.map(k => [k, m[k] ?? VACIO[k] ?? '']));
// Préstamos: Ingreso · Préstamo · Persona. Con "sale" salió plata tuya (prestaste, pagaste por otro o devolviste): va en positivo
const esPrestamo = m => m.tipo === 'Ingreso' && norm(m.categoria) === 'prestamo';
const entraPlata = m => (m.tipo === 'Ingreso' && !m.sale) || !!m.devolucion;

// Sube la cola. Lo que no se pudo subir queda guardado en el celular.
let subiendo = false;
async function subirCola() {
  if (subiendo || !L.cola.length || !navigator.onLine) { pintarCola(); return; }
  subiendo = true;
  try {
    const lote = L.cola.slice(0, 50);
    await API.guardar(lote.map(limpio));
    const ids = new Set(lote.map(m => m.id));
    L.cola = L.cola.filter(m => !ids.has(m.id));
    guardarLocal();
    await refrescar();
    if (L.cola.length) { subiendo = false; return subirCola(); }
  } catch (e) {
    console.warn(e);
    if (/NO_AUTORIZADO/.test(e.message || '')) toast('Esta cuenta no puede usar la app.');
  } finally { subiendo = false; pintarCola(); }
}
async function refrescar() {
  try {
    const [movs, cat] = await Promise.all([API.listar(), API.catalogo()]);
    L.movs = movs || [];
    if (cat && cat.combos) L.cat = cat;
    guardarLocal();
  } catch (e) { console.warn(e); }
  pintarTodo();
}
window.addEventListener('online', subirCola);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && USER) { subirCola(); refrescar(); } });

/* ================= Catálogo ================= */
const combos = () => L.cat?.combos || [];
const cuentas = () => L.cat?.cuentas?.length ? L.cat.cuentas : ['Efectivo', 'MP', 'Santander', 'Crédito', 'Mercado Crédito'];
const localidadDef = () => L.cat?.localidades?.[0] || '';
function unicos(lista) { const s = new Set(), out = []; for (const v of lista) if (v && !s.has(v)) { s.add(v); out.push(v); } return out; }
// La combinación más usada que coincide con lo que ya está puesto (para completar lo que falta)
function mejorCombo(m) {
  const pares = [['t', m.tipo], ['c', m.categoria], ['r', m.razon], ['d', m.donde], ['d2', m.donde2]].filter(([, v]) => v);
  return combos().filter(c => !c.dev === !m.devolucion && pares.every(([k, v]) => norm(c[k]) === norm(v))).sort((a, b) => b.n - a.n)[0] || null;
}

// Palabras que importan de lo que contaste (sin "que", "con", "el"…)
const VACIAS = new Set('que con por para los las del una uno unos unas como pero mas muy hoy ayer dia fue fui era eso esto esta este estos estas ese esa algo todo toda todos mismo misma creo dicho mejor habia habian pague gaste compre anote ultima ultimo vez mil lucas peso pesos compre comprado comprar gasto gastos gastado pago pagado tarjeta mercado credito debito efectivo cuenta'.split(' '));
// Apodos de la planilla (privados: vienen del catálogo, no del código): { "Como lo escribe": ["Como lo dice", …] }
const apodos = () => Object.entries(L.cat?.apodos || {}).map(([k, v]) => [norm(k), v.map(norm)]);
// En lo que contaste, un apodo corto cuenta como nombre solo después de "con", "de", "para"… ("vi" también es un verbo)
const conNombres = t => apodos().reduce((s, [k, v]) => s.replace(new RegExp(`\\b(con|de|para|a|y|e|lo de) ${k}\\b`, 'g'), `$1 ${v[0]}`), norm(t));
// "cené", "cenar" → Cena; "almorcé" → Almuerzo… (en la planilla van como sustantivo)
const VERBOS = [[/^cen(e|o|ar|amos|aron|ando)$/, 'cena'], [/^almor[cz]/, 'almuerzo'], [/^merend/, 'merienda'], [/^desayun/, 'desayuno']];
const sustantivo = w => (VERBOS.find(([re]) => re.test(w)) || [0, w])[1];
const palabras = t => unicos(conNombres(t).split(/[^a-z0-9ñ]+/).map(sustantivo).filter(w => w.length >= 3 && !VACIAS.has(w)));
// Palabras que en la planilla son lo mismo: si decís una, encaja con las otras
const PARIENTES = [['fiesta', 'boliche', 'joda', 'bailar']];
const parientes = w => PARIENTES.find(g => g.some(x => w === x || w === x + 's')) || null;
// "cables" encaja con "Cable", "tele" con "televisión": misma raíz (5 letras, o la palabra entera si es más corta)
function coinciden(pal, campos) {
  const cs = apodos().reduce((s, [k, v]) => s.split(/[^a-z0-9ñ]+/).includes(k) ? s + ' ' + v.join(' ') : s, norm(campos));
  const ws = cs.split(/[^a-z0-9ñ]+/).filter(x => x.length >= 3).flatMap(x => parientes(x) || [x]);
  const raiz = w => w.slice(0, Math.min(5, w.length));
  return pal.filter(w => ws.some(x => raiz(x) === raiz(w) && (x.length >= 4 || x === w))).length;
}
// Frases que ya dijiste y cómo quedaron anotadas al final (con tus correcciones): columna Dictado del Excel + lo reciente de la app
function frasesDichas() {
  const out = new Map();
  for (const m of todos()) {
    const x = (m.dictado || '').replace(/\s+/g, ' ').trim(); if (!x) continue;
    if (!out.has(x)) out.set(x, { x: x.slice(0, 240), f: m.fecha, y: [] });
    out.get(x).y.push([m.tipo, m.categoria, m.razon, m.donde, m.donde2, m.cuenta, m.tipo === 'Transferencia' ? 0 : entraPlata(m) ? 1 : 0]);
  }
  // Si está en los dos lados manda el Excel, que puede tener correcciones hechas a mano
  for (const g of L.cat?.frases || []) {
    for (const k of out.keys()) if (k.slice(0, 240) === g.x) out.delete(k);
    out.set(g.x, g);
  }
  return [...out.values()];
}
const sinNumeros = t => palabras(t).filter(w => !/^\d+$/.test(w));
// Solo las más parecidas a lo que acabás de contar (hasta 6). Si ninguna se parece, no se manda nada
function frasesParecidas(texto) {
  const pal = sinNumeros(texto), fs = frasesDichas(); if (!pal.length || !fs.length) return [];
  const raiz = w => w.slice(0, 5), raices = fs.map(g => new Set(sinNumeros(g.x).map(raiz)));
  const peso = w => { const n = raices.filter(s => s.has(raiz(w))).length; return n <= 3 ? 3 : n <= 15 ? 2 : 1; };
  const total = pal.reduce((s, w) => s + peso(w), 0);
  return fs.map((g, i) => [pal.reduce((s, w) => s + (raices[i].has(raiz(w)) ? peso(w) : 0), 0) / total, g])
    .filter(x => x[0] >= 0.34).sort((a, b) => b[0] - a[0] || b[1].f.localeCompare(a[1].f)).slice(0, 6).map(x => x[1]);
}
// Ejemplos para la IA: lo más parecido a lo que contaste + lo más usado + las últimas filas
// Los ingresos del Excel no se muestran, salvo los que cargaste desde la app
const recientesVisibles = () => (L.cat?.recientes || []).filter(x => x.t !== 'Ingreso' || x.q === 'app');
function contextoIA(texto) {
  const pal = palabras(texto);
  const cs = combos();
  // Una palabra que aparece en pocas combinaciones ("cables") pesa más que una que está en muchas
  const peso = Object.fromEntries(pal.map(w => {
    const df = cs.filter(c => coinciden([w], [c.c, c.r, c.d, c.d2].join(' '))).length;
    return [w, df <= 5 ? 6 : df <= 20 ? 4 : 2];
  }));
  const puntos = c => pal.reduce((p, w) => p + (coinciden([w], [c.c, c.r, c.d, c.d2].join(' ')) ? peso[w] : 0), 0) + Math.log(1 + c.n) / 3;
  const parecidos = cs.map(c => [puntos(c), c]).filter(x => x[0] >= 3).sort((a, b) => b[0] - a[0]).slice(0, 30).map(x => x[1]);
  const usados = [...cs].sort((a, b) => b.n - a.n).slice(0, 25);
  const ej = unicos([...parecidos, ...usados]);
  const porCat = {};
  for (const c of cs) { if (c.t === 'Transferencia' || c.dev) continue; (porCat[c.c] ||= new Set()).add(c.r); }
  const cats = Object.entries(porCat).slice(0, 60).map(([c, rs]) => `${c}: ${[...rs].slice(0, 10).join(', ')}`).join('\n');
  // Últimas filas (Excel + lo cargado en la app que todavía no está en el Excel), la más nueva primero:
  // sirven para "lo mismo que la última vez" o "lo anoté como…"
  const app = todos().filter(m => m.tipo !== 'Transferencia' && m.estado !== 'pasado')
    .map(m => ({ f: m.fecha, t: m.tipo, c: m.categoria, r: m.razon, d: m.donde, d2: m.donde2, cta: m.cuenta, dev: m.devolucion }));
  const excel = recientesVisibles().filter(x => x.t !== 'Transferencia').map((x, i) => ({ ...x, i, dev: x.t === 'Gasto' && x.ars < 0 }));
  const filas = [...app, ...excel].sort((a, b) => b.f.localeCompare(a.f) || (b.i ?? 1e9) - (a.i ?? 1e9));
  const ultimas = unicos([...filas.filter(x => coinciden(pal, [x.c, x.r, x.d, x.d2].join(' '))).slice(0, 12), ...filas.slice(0, 15)])
    .sort((a, b) => b.f.localeCompare(a.f) || (b.i ?? 1e9) - (a.i ?? 1e9));
  const dichas = frasesParecidas(texto);
  const frases = !dichas.length ? '' : `FRASES PARECIDAS que ya dijo y cómo quedaron anotadas AL FINAL, con sus correcciones (# = un número; tipo | categoria | razon | donde | donde2 | cuenta). Si ahora cuenta lo mismo, anotalo igual. Si es otra cosa, no las copies, y no agregues detalles que ahora no dijo:\n` +
    dichas.map(g => `"${g.x.replace(/\d[\d.,]*/g, '#')}" → ` + g.y.map(y => y.slice(0, 6).join(' | ') + (y[6] ? (y[0] === 'Gasto' ? ' (devolución)' : ' (entró)') : y[0] === 'Ingreso' ? ' (salió)' : '')).join(' ; ')).join('\n') + '\n\n';
  return `CUENTAS conocidas: ${cuentas().join(', ')}\nLOCALIDADES: ${(L.cat?.localidades || []).join(', ')}\n` +
    Object.entries(L.cat?.apodos || {}).map(([k, v]) => `PERSONA: "${k}" en la planilla es ${v[0]} (el dictado puede poner ${[...v, k].join(', ')}). Escribila siempre "${k}".\n`).join('') + '\n' + frases +
    `ÚLTIMAS FILAS que anotó (la más nueva primero: fecha | tipo | categoria | razon | donde | donde2 | cuenta):\n` +
    ultimas.map(x => [x.f, x.t, x.c, x.r, x.d, x.d2, x.cta].join(' | ') + (x.dev ? ' | devolución' : '')).join('\n') +
    `\n\nEJEMPLOS de cómo anota (tipo | categoria | razon | donde | donde2 | localidad | cuenta | veces | última vez; "devolución" = le devolvieron plata de ese gasto):\n` +
    ej.map(c => [c.t, c.c, c.r, c.d, c.d2, c.l, c.cta, c.n, c.u].join(' | ') + (c.dev ? ' | devolución' : '')).join('\n') +
    `\n\nCATEGORÍAS y sus razones:\n${cats}`;
}

/* ================= Cargar con IA ================= */
const IA = { grabando: false, cerrando: false, enviando: false, voz: null, base: '', previo: '', sesion: '', inicio: 0, timer: null };
const ICO_MIC = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>';
const ICO_STOP = '<svg viewBox="0 0 24 24" width="18" height="18"><rect x="5" y="5" width="14" height="14" rx="3" fill="currentColor"/></svg>';
const ICO_ENVIAR = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>';
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const ES_ANDROID = /Android/i.test(navigator.userAgent);
const unir = (...p) => p.map(x => (x || '').trim()).filter(Boolean).join(' ');
const mmss = s => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

function iaEstado(html) { $('ia-estado').innerHTML = html || ''; }
function iaPintar() {
  const dict = IA.grabando || IA.cerrando;
  $('ia-caja').classList.toggle('grabando', dict);
  $('ia-mic').innerHTML = dict ? ICO_STOP : ICO_MIC;
  $('ia-mic').disabled = IA.enviando || IA.cerrando;
  $('ia-enviar').innerHTML = ICO_ENVIAR;
  $('ia-enviar').disabled = dict || IA.enviando;
  $('ia-texto').readOnly = dict || IA.enviando;
}
function iaAlto() { const t = $('ia-texto'); t.style.height = 'auto'; t.style.height = Math.min(t.scrollHeight, 260) + 'px'; }
// Borra lo que le contaste a la IA (al guardar). Si estaba dictando, corta el dictado para que no lo vuelva a escribir
function iaLimpiar() {
  if (IA.voz || IA.grabando || IA.cerrando) iaFin();
  IA.base = IA.previo = IA.sesion = IA.enviado = '';
  $('ia-texto').value = ''; iaAlto(); iaEstado(''); guardarBorrador();
}
function iaMostrar() {
  const t = $('ia-texto'), dicho = unir(IA.previo, IA.sesion);
  t.value = IA.base && dicho ? IA.base + '\n' + dicho : (IA.base || dicho); iaAlto(); guardarBorrador();
}
$('ia-texto').addEventListener('input', () => { iaAlto(); guardarBorrador(); });
$('ia-mic').onclick = () => {
  if (IA.cerrando) return;
  if (IA.grabando) return iaTerminar();
  if (!SR) { toast('Este navegador no tiene dictado: usá el micrófono del teclado o escribilo.'); $('ia-texto').focus(); return; }
  IA.base = $('ia-texto').value.trim(); IA.previo = ''; IA.sesion = '';
  IA.grabando = true; IA.inicio = Date.now(); iaPintar();
  const tick = () => iaEstado(`<span class="ia-punto"></span> Escuchando… ${mmss(Math.round((Date.now() - IA.inicio) / 1000))} · tocá ■ cuando termines`);
  tick(); IA.timer = setInterval(tick, 500);
  iaEscuchar();
};
// El navegador corta solo tras un silencio: mientras sigas dictando se vuelve a arrancar
function iaEscuchar() {
  let v;
  try { v = new SR(); } catch (e) { return iaFin('⚠️ No se pudo usar el dictado. Escribilo.'); }
  v.lang = 'es-AR'; v.continuous = !ES_ANDROID; v.interimResults = true;
  v.onresult = e => { let t = ''; for (let i = 0; i < e.results.length; i++) t += ' ' + e.results[i][0].transcript; IA.sesion = t.trim(); iaMostrar(); };
  v.onerror = e => {
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed') { IA.grabando = false; iaFin('⚠️ No diste permiso para el micrófono.'); }
    else if (e.error === 'network') { IA.grabando = false; iaFin('⚠️ El dictado necesita internet.'); }
  };
  v.onend = () => {
    if (IA.voz !== v) return;
    IA.previo = unir(IA.previo, IA.sesion); IA.sesion = '';
    if (IA.grabando) { try { v.start(); return; } catch (e) { return iaEscuchar(); } }
    iaFin();
  };
  IA.voz = v;
  try { v.start(); } catch (e) { iaFin('⚠️ No se pudo usar el dictado. Escribilo.'); }
}
function iaTerminar() {
  IA.grabando = false; IA.cerrando = true; clearInterval(IA.timer); iaPintar();
  iaEstado('<span class="ia-girando"></span> Terminando…');
  const v = IA.voz; try { v?.stop(); } catch (e) {}
  setTimeout(() => { if (IA.cerrando && IA.voz === v) iaFin(); }, 1500);
}
function iaFin(aviso) {
  if (IA.voz) { IA.voz.onend = IA.voz.onresult = IA.voz.onerror = null; try { IA.voz.abort(); } catch (e) {} }
  IA.voz = null; IA.grabando = false; IA.cerrando = false; clearInterval(IA.timer); iaPintar();
  const algo = unir(IA.previo, IA.sesion);
  iaEstado(aviso || (algo ? 'Revisá el texto si querés y tocá <b>↑</b>.' : 'No se escuchó nada. Probá de nuevo.'));
  iaAlto();
}
$('ia-enviar').onclick = async () => {
  if (IA.grabando || IA.cerrando || IA.enviando) return;
  const texto = $('ia-texto').value.trim();
  if (!texto) { toast('Escribí o dictá qué gastaste'); $('ia-texto').focus(); return; }
  if (!navigator.onLine) { toast('Sin conexión: cargalo a mano y se sube cuando vuelva internet.'); return; }
  IA.enviado = texto; guardarBorrador();
  IA.enviando = true; iaPintar(); iaEstado('<span class="ia-girando"></span> Armando las filas…');
  try {
    const filas = await API.ia(texto, contextoIA(texto));
    if (!filas.length) { iaEstado('La IA no encontró movimientos en eso. Probá contarlo de otra forma o cargalo a mano.'); return; }
    REV = filas.map(f => montoDeLaUltimaVez(sinInventar(porHistorial(completar({ ...f, id: uid(), dictado: texto }), filas.length), filas.length)));
    pintarRevision();
    iaEstado(`${REV.length === 1 ? 'Quedó 1 fila' : `Quedaron ${REV.length} filas`}: revisalas abajo (tocá una para cambiarla).`);
  } catch (e) {
    iaEstado('⚠️ ' + esc(e.message || e));
  } finally { IA.enviando = false; iaPintar(); }
};

// Completa y ordena lo que vino de la IA o de un atajo
function completar(f) {
  const m = {
    id: f.id || uid(), fecha: /^\d{4}-\d{2}-\d{2}$/.test(f.fecha || '') ? f.fecha : hoyISO(),
    tipo: ['Gasto', 'Ingreso', 'Transferencia'].includes(f.tipo) ? f.tipo : 'Gasto',
    categoria: f.categoria || '', razon: f.razon || '', donde: f.donde || '', donde2: f.donde2 || '',
    localidad: f.localidad ?? '', monto: Number(f.monto) > 0 ? Math.round(Number(f.monto) * 100) / 100 : 0,
    moneda: f.moneda === 'USD' ? 'USD' : 'ARS', cuenta: f.cuenta || '', cuenta_destino: f.cuenta_destino || '',
    nota: f.nota || '', dictado: f.dictado || '',
    dudas: (f.dudas || '').split(/\s*[;·]\s*/).filter(d => !(/localidad/i.test(d) && norm(f.localidad || '') === norm(localidadDef()))).join('; '),
    devolucion: f.tipo === 'Gasto' && (f.devolucion === true || f.devolucion === 'true'),
    sale: f.tipo === 'Ingreso' && (f.sale === true || f.sale === 'true'),
    cuotas: f.tipo !== 'Transferencia' && Number(f.cuotas) > 1 ? Math.min(60, Math.round(Number(f.cuotas))) : 0,
    revisar: f.revisar === true || f.revisar === 'true',
    opciones: (Array.isArray(f.opciones) ? f.opciones : []).filter(o => o && o.categoria).slice(0, 3),
  };
  if (m.tipo === 'Transferencia') { m.categoria = m.razon = 'Transferencia'; m.donde = m.donde2 = ''; }
  else m.cuenta_destino = '';
  if (entraPlata(m)) m.cuotas = 0;   // las cuotas son de lo que pagás
  return m;
}
function problemas(m) {
  const p = [];
  if (!(m.monto > 0)) p.push('falta el monto');
  if (!m.cuenta) p.push('falta la cuenta');
  if (m.tipo === 'Transferencia' && !m.cuenta_destino) p.push('falta a qué cuenta');
  if (m.tipo === 'Transferencia' && m.cuenta === m.cuenta_destino) p.push('las dos cuentas son iguales');
  if (m.tipo !== 'Transferencia' && !m.categoria) p.push('falta la categoría');
  if (esPrestamo(m) && !m.razon) p.push('falta con quién es el préstamo');
  if (esPrestamo(m) && !m.sale && /cr[eé]dito/i.test(m.cuenta)) p.push('a una cuenta de crédito no te puede entrar plata: ¿salió?');
  return p;
}

/* ================= Revisión ================= */
let REV = [];
function itemHTML(m, { quien = 'rev', idx = 0 } = {}) {
  const ing = entraPlata(m), tr = m.tipo === 'Transferencia';
  const t = tr ? `${m.cuenta} → ${m.cuenta_destino || '?'}` : [m.categoria, m.razon].filter(Boolean).join(' · ') || '(sin categoría)';
  const s = tr ? 'Transferencia' : [m.donde, m.donde2, m.cuenta].filter(Boolean).join(' · ');
  const probs = quien === 'rev' ? problemas(m) : [];
  const duda = [...probs, ...(quien === 'rev' && m.dudas ? [m.dudas] : [])];
  const veces = quien === 'rev' ? vecesDe(m) : null;
  const tags = (veces === null ? '' : `<span class="tag">${veces ? '×' + veces : 'nueva'}</span>`) + (m.devolucion ? '<span class="tag">↩ te devolvieron</span>' : '') +
    (m.tipo === 'Ingreso' && m.sale ? '<span class="tag">↗ salió</span>' : esPrestamo(m) ? '<span class="tag">↘ entró</span>' : '') +
    (m.cuotas > 1 ? `<span class="tag">${m.cuotas} cuotas</span>` : '') + (m.estado === 'pasado' ? '<span class="tag">✓ en el Excel</span>' : quien === 'lista' ? '<span class="tag">⏳ falta pasar</span>' : '') +
    (m.local ? '<span class="tag">⏳ sin subir</span>' : '');
  return `<button class="item ${ing ? 'ing' : ''} ${m.estado === 'pasado' ? 'pasado' : ''} ${duda.length ? 'duda' : ''}" data-q="${quien}" data-i="${idx}" data-id="${esc(m.id)}">
    <span class="mid"><div class="t">${esc(t)}${tags}</div><div class="s">${esc(s)}</div>
    ${m.nota || m.revisar ? `<div class="s" style="white-space:normal">${m.revisar ? '🔎 Para revisar' + (m.nota ? ': ' : '') : '📝 '}${esc(m.nota)}</div>` : ''}
    ${duda.length ? `<div class="d">⚠ ${esc(duda.join(' · '))}</div>` : ''}</span>
    <span class="amt">${ing ? '+' : m.tipo === 'Ingreso' ? '−' : ''}${money(m.monto, m.moneda)}<small>${fechaCorta(m.fecha)}</small></span></button>` +
    (quien === 'rev' ? altsHTML(m, idx) : '');
}
function altsHTML(m, idx) {
  const al = alternativas(m); if (!al.length) return '';
  return `<div class="alts"><span>¿O era…?</span>${al.map((g, a) => `<button class="chip small" data-alt="${idx}:${a}">${esc([g.c, g.r !== g.c ? g.r : '', g.d2 && g.d2 !== g.c ? g.d2 : g.d !== g.c ? g.d : ''].filter(Boolean).join(' · '))} <small>${g.n ? '×' + g.n : 'nueva'}</small></button>`).join('')}</div>`;
}
function fechaCorta(iso) {
  if (iso === hoyISO()) return 'hoy';
  const d = new Date(iso + 'T12:00');
  return d.toLocaleDateString('es-AR', { weekday: 'short', day: 'numeric', month: 'short' });
}
function pintarRevision() {
  $('revision-wrap').classList.toggle('hidden', !REV.length);
  $('revision').innerHTML = REV.map((m, i) => itemHTML(m, { quien: 'rev', idx: i })).join('') + saldoPrestamos();
  const mal = REV.filter(m => problemas(m).length).length;
  $('rev-guardar').textContent = REV.length > 1 ? `Guardar las ${REV.length}` : 'Guardar';
  $('rev-guardar').disabled = !!mal;
  guardarBorrador();
}
// Si en lo que contaste hay préstamos con una persona, cómo queda la diferencia (lo que salió menos lo que entró)
function saldoPrestamos() {
  const por = {};
  for (const m of REV) if (esPrestamo(m) && m.razon && m.monto > 0) {
    const g = por[m.razon + '|' + m.moneda] ||= { quien: m.razon, mon: m.moneda, v: 0 };
    g.v += m.sale ? m.monto : -m.monto;
  }
  return Object.values(por).map(g => { const v = Math.round(g.v * 100) / 100;
    return `<p class="small muted" style="margin:8px 4px">🤝 Préstamo ${esc(g.quien)}: ${v === 0 ? 'queda en cero.' : v > 0 ? `quedan ${money(v, g.mon)} a tu favor.` : `quedan ${money(-v, g.mon)} a favor de ${esc(g.quien)}.`}</p>`; }).join('');
}
$('rev-descartar').onclick = () => { REV = []; pintarRevision(); iaEstado(''); };
$('rev-guardar').onclick = () => {
  if (REV.some(m => problemas(m).length)) return toast('Hay filas con datos que faltan (en naranja)');
  const n = REV.length;
  encolar(REV);
  REV = []; pintarRevision();
  iaLimpiar();
  toast(n === 1 ? 'Guardado' : `Guardados ${n}`);
};
function encolar(lista) {
  for (const m of lista) {
    const c = { ...limpio(m), local: true };
    const i = L.cola.findIndex(x => x.id === c.id);
    if (i >= 0) L.cola[i] = c; else L.cola.push(c);
  }
  guardarLocal(); pintarTodo(); subirCola();
}

/* ================= Atajos ================= */
function atajos() {
  const desde = new Date(Date.now() - 120 * 864e5).toISOString().slice(0, 10);
  // Sin transferencias, devoluciones ni lo que Claude carga solo (hoja Automáticos); un atajo por cada texto visible
  return grupos(c => !c.dev && !c.auto && c.u >= desde, true).sort((a, b) => b.n - a.n).slice(0, 14);
}
const claveCombo = c => [c.t, c.c, c.r, c.d, c.d2].map(norm).join('|');
const claveMov = m => [m.tipo, m.categoria, m.razon, m.donde, m.donde2].map(norm).join('|');
// Un grupo por gasto (sin importar la cuenta), con la cuenta y el monto de la última vez
// sinD2: junta las variantes de Dónde 2 (lo específico); Dónde 2 queda solo si casi siempre es el mismo
const claveSinD2 = c => [c.t, c.c, c.r, c.d].map(norm).join('|');
function grupos(filtro, sinD2 = false) {
  const grupos = new Map(), clave = sinD2 ? claveSinD2 : claveCombo;
  for (const c of combos()) {
    if (c.t === 'Transferencia' || !filtro(c)) continue;
    const k = clave(c);
    let g = grupos.get(k);
    if (!g) { g = { ...c, n1: c.n, d2s: {} }; grupos.set(k, g); }
    // Manda la última vez, pero una cuenta usada una sola vez no le gana a una habitual
    else { const n = g.n + c.n; const mejor = (c.n > 1) !== (g.n1 > 1) ? c.n > 1 : c.u > g.u; if (mejor) Object.assign(g, c, { n1: c.n, d2s: g.d2s }); g.n = n; }
    g.d2s[c.d2] = (g.d2s[c.d2] || 0) + c.n;
  }
  const out = [...grupos.values()];
  if (sinD2) for (const g of out) {
    const [d2, n] = Object.entries(g.d2s).sort((a, b) => b[1] - a[1])[0] || ['', 0];
    g.d2 = n >= 0.8 * g.n ? d2 : '';
  }
  return out.map(g => ultimoDeLaApp(g, sinD2));
}
// Cuántas veces anotaste esa misma combinación (con cualquier cuenta)
function vecesDe(m) {
  if (m.tipo === 'Transferencia') return null;
  const k = claveMov(m);
  return combos().filter(c => !c.dev === !m.devolucion && claveCombo(c) === k).reduce((s, c) => s + c.n, 0);
}
function grupoDe(m) { const k = claveMov(m); return grupos(c => !c.dev === !m.devolucion).find(g => claveCombo(g) === k) || null; }
// Las que son iguales salvo el Dónde 2 (Casa · Casa · Compras: Super, Casa, Farmacia…)
function hermanas(m) {
  const k = [m.tipo, m.categoria, m.razon, m.donde].map(norm).join('|');
  return grupos(c => !c.dev === !m.devolucion).filter(g => claveSinD2(g) === k);
}
// ¿El Dónde 2 es un detalle que no dijiste y que otras veces fue distinto?
function detalleSupuesto(m) {
  if (m.tipo !== 'Gasto' || !m.donde2 || !m.dictado || coinciden(palabras(m.dictado), m.donde2)) return false;
  const hs = hermanas(m), total = hs.reduce((s, g) => s + g.n, 0);
  const esta = hs.find(g => norm(g.d2) === norm(m.donde2))?.n || 0;
  return hs.length > 1 && esta < 0.8 * total;
}
// Si todo lo que dijiste ya está en categoría/razón/dónde, el Dónde 2 no salió de tu relato (ej. "compras de la casa" → Farmacia):
// pone la variante que sí nombra lo que dijiste o, si no hay, la más usada. Si dijiste algo más ("ibuprofeno"), respeta a la IA.
function sinInventar(m, cuantas) {
  if (cuantas > 1 || m.devolucion || !detalleSupuesto(m) || /mism|[uú]ltim|igual|siempre/i.test(m.dictado)) return m;
  const pal = palabras(m.dictado).filter(w => !/^\d+$/.test(w));
  if (!pal.length || pal.some(w => !coinciden([w], [m.categoria, m.razon, m.donde].join(' ')))) return m;
  // Si ya dijiste lo mismo y lo dejaste anotado así, no es un invento: es como lo anotás vos
  const igual = [...new Set(pal)].sort().join(' ');
  if (frasesDichas().some(g => sinNumeros(g.x).sort().join(' ') === igual && g.y.some(y => norm(y[3]) === norm(m.donde) && norm(y[4]) === norm(m.donde2)))) return m;
  const dicho = g => !g.d2 || coinciden(pal, g.d2) ? 1 : 0;
  const g = hermanas(m).sort((a, b) => dicho(b) - dicho(a) || b.n - a.n)[0];
  return { ...m, donde2: g.d2 };
}
// Lo que tu historial deja claro no depende de la IA:
// 1) si nombraste a una persona de tu planilla, la fila va como la anotás siempre con esa persona (cena con ella → el lugar y el nombre de siempre)
// 2) si la IA dejó el lugar vacío y nunca lo anotás así, pone tu forma más usada y avisa
function porHistorial(m, cuantas) {
  if (m.tipo !== 'Gasto' || m.devolucion || !m.dictado) return m;
  const tiene = (g, k) => [g.r, g.d, g.d2].some(x => norm(x).split(/[^a-z0-9ñ]+/).includes(k));
  const poner = (g, dudas) => ({ ...m, categoria: g.c, razon: g.r, donde: g.d, donde2: g.d2, localidad: g.l || m.localidad, dudas });
  const otrasDudas = m.dudas.split(/\s*[;·]\s*/).filter(d => d && !/d[oó]nde|lugar|vac[ií]o|con qui[eé]n/i.test(d)).join('; ');
  const mismas = grupos(c => !c.dev && c.t === 'Gasto' && norm(c.c) === norm(m.categoria)).sort((a, b) => b.n - a.n);
  const pal = palabras(m.dictado), fila = { r: m.razon, d: m.donde, d2: m.donde2 };
  for (const [k, v] of apodos()) {
    if (!v.some(x => pal.includes(x)) || [k, ...v].some(x => tiene(fila, x))) continue;
    if (new RegExp(`\\w+ de (${v.join('|')})\\b`).test(norm(m.dictado))) continue;            // "los papás de…" es otra persona
    if (cuantas > 1 && !v.concat(k).some(x => norm(m.nota).split(/[^a-z0-9ñ]+/).includes(x))) continue;   // varias filas: solo la que la nombra
    const g = mismas.find(x => norm(x.r) === norm(m.razon) && tiene(x, k) && x.n > 1);
    if (g) return { ...poner(g, otrasDudas), nota: new RegExp(`^(con |a |para )?(${[k, ...v].join('|')})\\.?$`).test(norm(m.nota)) ? '' : m.nota };
  }
  // Salida a una fiesta/boliche/joda: si la fila no lo refleja y así lo anotás más seguido, va eso (y lo de la IA queda como opción)
  const deFiesta = pal.filter(parientes);
  if (cuantas === 1 && deFiesta.length && !coinciden(deFiesta, [m.razon, m.donde, m.donde2].join(' '))) {
    const g = mismas.find(x => norm(x.r) === norm(m.razon) && x.n > 1 && coinciden(deFiesta, [x.d, x.d2].join(' ')));
    if (g && g.n > vecesDe(m)) return { ...poner(g, otrasDudas), opciones: [{ categoria: m.categoria, razon: m.razon, donde: m.donde, donde2: m.donde2 }, ...m.opciones].slice(0, 3) };
  }
  if (!m.donde && !m.donde2 && vecesDe(m) === 0) {
    const g = mismas.find(x => norm(x.r) === norm(m.razon) && x.n > 1);
    const otras = mismas.filter(x => x !== g && norm(x.r) === norm(m.razon) && x.n > 1).slice(0, 3)
      .map(x => ({ categoria: x.c, razon: x.r, donde: x.d, donde2: x.d2 }));
    if (g) return { ...poner(g, [otrasDudas, 'no dijiste dónde: puse lo que más usás'].filter(Boolean).join('; ')), opciones: [...m.opciones, ...otras].slice(0, 3) };
  }
  return m;
}
// Hasta 3 opciones para cuando la IA dudó o inventó algo:
// primero las que propuso la IA (las conocidas con su ×n, las inventadas como "nueva"), después las parecidas de tu historial
// ¿Hay otras combinaciones que nombran lo que dijiste tanto como la elegida, y que usás parecido de seguido?
function variasIgualDeParecidas(m) {
  if (m.tipo !== 'Gasto' || !m.dictado) return false;
  const pal = palabras(m.dictado), k = claveMov(m), w = coinciden(pal, [m.categoria, m.razon, m.donde, m.donde2].join(' '));
  return grupos(c => !c.dev === !m.devolucion && c.t === m.tipo)
    .some(g => g.n > 1 && g.n >= vecesDe(m) / 2 && claveCombo(g) !== k && coinciden(pal, [g.c, g.r, g.d, g.d2].join(' ')) >= Math.max(1, w));
}
function alternativas(m) {
  if (m.tipo === 'Transferencia') return [];
  const k = claveMov(m);
  const todas = grupos(c => !c.dev === !m.devolucion && c.t === m.tipo);
  const deIA = (m.opciones || []).map(o => {
    const kk = [m.tipo, o.categoria, o.razon, o.donde, o.donde2].map(norm).join('|');
    return todas.find(g => claveCombo(g) === kk) || { t: m.tipo, c: o.categoria, r: o.razon, d: o.donde, d2: o.donde2, n: 0 };
  });
  // Las de tu historial, solo si la IA dudó de QUÉ fue (no del monto ni de la cuenta) o armó una combinación que nunca usaste
  const dudaDeQue = (m.dudas || '').split(/\s*[;·]\s*/).some(d => d && !/monto|cuenta|pag[oó]|lleg/i.test(d));
  let parecidas = [];
  if (dudaDeQue || vecesDe(m) === 0 || detalleSupuesto(m) || variasIgualDeParecidas(m)) {
    const pal = palabras(m.dictado || [m.categoria, m.razon, m.donde, m.donde2].join(' '));
    const hace = u => (Date.now() - new Date(u || '2000-01-01')) / 864e5;
    const wm = coinciden(pal, [m.categoria, m.razon, m.donde, m.donde2].join(' '));
    parecidas = todas.map(g => {
      const w = coinciden(pal, [g.c, g.r, g.d, g.d2].join(' '));
      // De otra categoría, solo si nombra más de lo que dijiste que la fila elegida
      const p = w && (norm(g.c) === norm(m.categoria) || w > wm) ? 2 * w + (norm(g.c) === norm(m.categoria) ? 1 : 0) + (claveSinD2(g) === claveSinD2({ t: m.tipo, c: m.categoria, r: m.razon, d: m.donde }) ? 3 : 0) : 0;
      return [p + Math.log(1 + g.n) / 4 + (hace(g.u) < 60 ? 1 : 0), p, g];
    }).filter(x => x[1] >= 2).sort((a, b) => b[0] - a[0]).map(x => x[2]);
  }
  const vistas = new Set([k]);
  return [...deIA, ...parecidas].filter(g => { const kk = claveCombo(g); if (vistas.has(kk)) return false; vistas.add(kk); return true; }).slice(0, 3);
}
function usarAlternativa(i, a) {
  const m = REV[i]; const g = alternativas(m)[a]; if (!g) return;
  // Lo que estaba pasa a ser una opción, para poder volver
  const antes = { categoria: m.categoria, razon: m.razon, donde: m.donde, donde2: m.donde2 };
  const otras = (m.opciones || []).filter(o => [o.categoria, o.razon, o.donde, o.donde2].map(norm).join('|') !== [g.c, g.r, g.d, g.d2].map(norm).join('|'));
  REV[i] = completar({ ...m, categoria: g.c, razon: g.r, donde: g.d, donde2: g.d2, localidad: g.l || m.localidad,
    cuenta: m.cuenta || g.cta, monto: m.monto || g.m, moneda: m.monto ? m.moneda : (g.mon || m.moneda), dudas: '',
    opciones: [antes, ...otras] });
  pintarRevision();
}
// Sin monto: pone el de la última vez de ese gasto (y la cuenta, si faltaba)
function montoDeLaUltimaVez(m) {
  if (m.monto > 0 || m.tipo === 'Transferencia' || esPrestamo(m)) return m;
  const g = grupoDe(m); if (!g?.m) return m;
  return { ...m, monto: g.m, moneda: g.mon || 'ARS', cuenta: m.cuenta || g.cta,
    dudas: [...m.dudas.split(/\s*[;·]\s*/).filter(d => d && !/no dijo el monto/i.test(d)), 'puse el monto de la última vez'].join(' · ') };
}
// Si lo cargaste en la app después de la última sincronización, manda lo de la app
function ultimoDeLaApp(c, sinD2 = false) {
  const campos = x => [x.tipo, x.categoria, x.razon, x.donde, ...(sinD2 ? [] : [x.donde2])];
  const k = (sinD2 ? [c.t, c.c, c.r, c.d] : [c.t, c.c, c.r, c.d, c.d2]).map(norm).join('|');
  const m = (L.movs || []).filter(x => !x.devolucion && campos(x).map(norm).join('|') === k && x.fecha >= c.u)
    .sort((a, b) => (b.fecha + (b.creado || '')).localeCompare(a.fecha + (a.creado || '')))[0];
  return m ? { ...c, cta: m.cuenta || c.cta, m: m.monto, mon: m.moneda, l: m.localidad || c.l } : c;
}
const etiquetaAtajo = c => `${c.t === 'Ingreso' ? '+ ' : ''}${esc(c.r && c.r !== c.c ? `${c.c} · ${c.r}` : c.c)}${c.d && c.d !== c.c ? ` <small>${esc(c.d)}</small>` : ''} <small>· ${esc(c.cta)}</small> <small class="veces">×${c.n}</small>`;
function pintarAtajos() {
  const a = atajos();
  $('atajos-wrap').classList.toggle('hidden', !a.length);
  $('atajos').innerHTML = a.map((c, i) => `<button class="chip" data-i="${i}">${etiquetaAtajo(c)}</button>`).join('');
  $('atajos').onclick = e => {
    const b = e.target.closest('.chip'); if (!b) return;
    const c = a[+b.dataset.i];
    abrirEditor(completar({ tipo: c.t, categoria: c.c, razon: c.r, donde: c.d, donde2: c.d2, localidad: c.l, cuenta: c.cta, monto: c.m, moneda: c.mon }), { modo: 'nuevo', foco: c.d2 ? 'monto' : 'donde2' });
  };
  $('cat-info').textContent = L.cat?.actualizado
    ? `Catálogo de la planilla: ${combos().length} combinaciones · actualizado ${new Date(L.cat.actualizado).toLocaleDateString('es-AR')}`
    : 'Todavía no hay catálogo: corré el sincronizador en la compu para que la app aprenda cómo anotás.';
}
$('manual').onclick = () => abrirEditor(completar({ cuenta: cuentas()[0], localidad: localidadDef() }), { modo: 'nuevo', foco: 'monto' });

/* ================= Editor ================= */
let E = null, EOPC = null;
function chips(el, items, sel, onPick) {
  el.innerHTML = items.map(v => `<button class="chip small ${v === sel ? 'on' : ''}" data-v="${esc(v)}">${esc(v)}</button>`).join('');
  el.onclick = e => { const b = e.target.closest('.chip'); if (b) onPick(b.dataset.v); };
}
function abrirEditor(m, opc) {
  E = { ...m }; EOPC = opc;
  $('e-monto').value = m.monto ? nf.format(m.monto) : '';
  $('e-cuotas').value = m.cuotas > 1 ? m.cuotas : '';
  for (const k of ['categoria', 'razon', 'donde', 'donde2', 'localidad', 'nota', 'fecha']) $('e-' + k).value = m[k] || '';
  $('e-title').textContent = opc.modo === 'nuevo' ? 'Nuevo movimiento' : opc.modo === 'rev' ? 'Revisar fila' : 'Editar movimiento';
  $('e-borrar').textContent = opc.modo === 'rev' ? 'Quitar' : 'Borrar';
  $('e-borrar').classList.toggle('hidden', opc.modo === 'nuevo');
  $('e-dudas').textContent = m.dudas ? '⚠ ' + m.dudas : ''; $('e-dudas').classList.toggle('hidden', !m.dudas);
  pintarEditor();
  $('modal').classList.remove('hidden');
  if (opc.foco === 'monto') setTimeout(() => { $('e-monto').focus(); $('e-monto').select(); }, 50);
  if (opc.foco === 'donde2') setTimeout(() => $('e-donde2').focus(), 50);
}
function leerEditor() {
  for (const k of ['categoria', 'razon', 'donde', 'donde2', 'localidad', 'nota', 'fecha']) E[k] = $('e-' + k).value.trim();
  E.monto = parseMonto($('e-monto').value) || 0;
  E.cuotas = parseInt($('e-cuotas').value, 10) || 0;
}
function pintarEditor() {
  const tr = E.tipo === 'Transferencia';
  $('e-tipo').querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.t === E.tipo));
  chips($('e-moneda'), ['ARS', 'USD'], E.moneda, v => { E.moneda = v; pintarEditor(); });
  const cs = cuentas().includes(E.cuenta) || !E.cuenta ? cuentas() : [...cuentas(), E.cuenta];
  chips($('e-cuentas'), cs, E.cuenta, v => { E.cuenta = v; pintarEditor(); });
  chips($('e-destinos'), cuentas().filter(c => c !== E.cuenta), E.cuenta_destino, v => { E.cuenta_destino = v; pintarEditor(); });
  $('e-cuenta-lbl').textContent = tr ? 'De qué cuenta sale' : E.tipo === 'Ingreso' ? (E.sale ? 'De qué cuenta salió' : 'A qué cuenta entró') : E.devolucion ? 'A qué cuenta te llegó' : 'Con qué pagaste';
  $('e-dev-wrap').classList.toggle('hidden', E.tipo !== 'Gasto');
  $('e-dev').classList.toggle('on', !!E.devolucion);
  $('e-sale-wrap').classList.toggle('hidden', E.tipo !== 'Ingreso');
  $('e-sale').classList.toggle('on', !!E.sale);
  $('e-cuotas-wrap').classList.toggle('hidden', tr || entraPlata(E));
  $('e-revisar').classList.toggle('on', !!E.revisar);
  $('e-destino-wrap').classList.toggle('hidden', !tr);
  $('e-clasif').classList.toggle('hidden', tr);
  if (OP) pintarOpciones();
}
// Al tocar Categoría, Razón, Dónde o Dónde 2 se abre la lista de TODO lo que anotaste ahí con lo que ya está elegido en los campos anteriores.
// El primer toque muestra la lista sin teclado; con otro toque (o "Escribir otro") se escribe y la lista se va filtrando.
const NIVELES = [['categoria', 'c'], ['razon', 'r'], ['donde', 'd'], ['donde2', 'd2']];
let OP = null;   // { campo, escribiendo, sets }
function contarValores(k, filtro) {
  const ok = c => c.t === E.tipo && filtro.every(([kk, v]) => norm(c[kk]) === norm(v));
  const g = new Map();
  for (const c of combos()) {
    if (!c[k] || !ok(c)) continue;
    const x = g.get(norm(c[k])) || { v: c[k], n: 0, max: 0 };
    x.n += c.n; if (c.n > x.max) { x.max = c.n; x.v = c[k]; }
    g.set(norm(c[k]), x);
  }
  return [...g.values()].sort((a, b) => b.n - a.n || a.v.localeCompare(b.v));
}
function opcionesDe(campo) {
  if (campo === 'localidad') return { items: (L.cat?.localidades || []).map(v => ({ v })), titulo: 'Localidades', otras: [] };
  const i = NIVELES.findIndex(n => n[0] === campo), k = NIVELES[i][1];
  const filtro = NIVELES.slice(0, i).map(([c, kk]) => [kk, $('e-' + c).value.trim()]).filter(([, v]) => v);
  const items = contarValores(k, filtro), de = filtro.map(([, v]) => v).join(' · ');
  // En Dónde 2: si con ese Dónde hay poco para elegir, también los otros lugares de esa misma categoría y razón
  let otras = [];
  if (campo === 'donde2' && filtro.length === 3 && items.length < 4)
    otras = grupos(c => c.t === E.tipo && norm(c.c) === norm(filtro[0][1]) && norm(c.r) === norm(filtro[1][1]) && norm(c.d) !== norm(filtro[2][1]))
      .sort((a, b) => b.n - a.n).map(g => ({ v: g.d2, d: g.d, n: g.n }));
  return { items, otras, titulo: !items.length ? `Nunca anotaste ${de}` : de ? `Lo que anotaste en ${de}` : 'Todo lo que anotaste',
    tituloOtras: `Otros lugares de ${filtro.slice(0, 2).map(([, v]) => v).join(' · ')}` };
}
function pintarOpciones() {
  const el = $('e-opciones'); if (!OP || !E) { el.classList.add('hidden'); return; }
  const inp = $('e-' + OP.campo), o = opcionesDe(OP.campo);
  const q = OP.filtrar ? norm(inp.value) : '', va = x => !q || norm([x.d, x.v].filter(Boolean).join(' ')).includes(q);
  const its = o.items.filter(va), ots = o.otras.filter(va);
  OP.sets = [...its, ...ots];
  const chip = (x, i) => `<button type="button" class="chip small ${!x.d && norm(x.v) === norm(inp.value) ? 'on' : ''}" data-i="${i}">${esc([x.d, x.v].filter(Boolean).join(' · '))}${x.n ? ` <span class="veces">×${x.n}</span>` : ''}</button>`;
  el.innerHTML = `<div class="small muted">${esc(q && !OP.sets.length ? 'Nada parecido: queda como lo escribas' : o.titulo)}</div>`
    + (its.length ? `<div class="chips">${its.map(chip).join('')}</div>` : '')
    + (ots.length ? `<div class="small muted otras">${esc(o.tituloOtras)}</div><div class="chips">${ots.map((x, i) => chip(x, its.length + i)).join('')}</div>` : '')
    + (OP.escribiendo ? '' : '<div class="chips"><button type="button" class="chip small escribir" data-escribir="1">✎ Escribir otro</button></div>');
  inp.closest('.row2').after(el);
  el.classList.remove('hidden');
}
function abrirOpciones(campo) {
  OP = { campo, escribiendo: false, filtrar: false, sets: [] };
  $('e-opciones').scrollTop = 0; pintarOpciones();
  setTimeout(() => { if (OP?.campo === campo) $('e-' + campo).closest('.row2').scrollIntoView({ block: 'start', behavior: 'smooth' }); }, 60);
}
function cerrarOpciones() { OP = null; $('e-opciones').classList.add('hidden'); $('modal').classList.remove('escribiendo'); }
function escribirCampo() {
  const campo = OP?.campo; if (!campo || OP.escribiendo) return;
  const inp = $('e-' + campo);
  OP.cambiando = true; inp.blur(); inp.inputMode = 'text'; inp.focus(); inp.select();
  OP = { ...OP, escribiendo: true, cambiando: false };
  $('modal').classList.add('escribiendo'); pintarOpciones();
  setTimeout(() => $('e-' + campo).closest('.row2').scrollIntoView({ block: 'start' }), 300);
}
function elegirOpcion(x) {
  const campo = OP.campo, inp = $('e-' + campo);
  if (x.d) $('e-donde').value = x.d;
  inp.value = x.v;
  // Lo que sigue y nunca fue con esto se vacía (y abajo se completa con lo que más usás)
  const i = NIVELES.findIndex(n => n[0] === campo);
  if (i >= 0) for (let j = i + 1; j < NIVELES.length; j++) {
    const filtro = NIVELES.slice(0, j).map(([c, k]) => [k, $('e-' + c).value.trim()]).filter(([, v]) => v);
    if (!contarValores(NIVELES[j][1], filtro).some(y => norm(y.v) === norm($('e-' + NIVELES[j][0]).value))) $('e-' + NIVELES[j][0]).value = '';
  }
  cerrarOpciones(); inp.dispatchEvent(new Event('change')); inp.blur();
}
for (const campo of [...NIVELES.map(n => n[0]), 'localidad']) {
  const inp = $('e-' + campo); inp.inputMode = 'none';
  let recien = 0;
  inp.addEventListener('focus', () => { if (OP?.cambiando) return; recien = Date.now(); abrirOpciones(campo); });
  inp.addEventListener('click', () => { if (OP?.campo !== campo) { recien = Date.now(); abrirOpciones(campo); } else if (Date.now() - recien > 400) escribirCampo(); });
  inp.addEventListener('input', () => { if (!OP) abrirOpciones(campo); OP.filtrar = true; pintarOpciones(); });
  inp.addEventListener('blur', () => { if (OP?.cambiando) return; inp.inputMode = 'none'; if (OP?.campo === campo) cerrarOpciones(); });
}
$('e-opciones').addEventListener('mousedown', e => e.preventDefault());   // que tocar la lista no le saque el foco al campo
$('e-opciones').addEventListener('click', e => {
  const b = e.target.closest('.chip'); if (!b || !OP) return;
  if (b.dataset.escribir) escribirCampo(); else elegirOpcion(OP.sets[+b.dataset.i]);
});
// Al elegir categoría/razón/dónde, completa lo que falta con tu combinación más usada
['e-categoria', 'e-razon', 'e-donde', 'e-donde2'].forEach(id => $(id).addEventListener('change', () => {
  leerEditor();
  const c = mejorCombo(E); if (!c) return;
  const poner = (campo, k) => { if (!$('e-' + campo).value.trim() && c[k]) $('e-' + campo).value = c[k]; };
  poner('razon', 'r'); poner('donde', 'd'); poner('donde2', 'd2'); poner('localidad', 'l');
  if (!E.cuentaElegida && c.cta) { E.cuenta = c.cta; }
  leerEditor(); pintarEditor();
}));
$('e-cuentas').addEventListener('click', () => { E.cuentaElegida = true; });
$('e-dev').onclick = () => { leerEditor(); E.devolucion = !E.devolucion; pintarEditor(); };
$('e-sale').onclick = () => { leerEditor(); E.sale = !E.sale; if (E.sale && !E.categoria) $('e-categoria').value = E.categoria = 'Préstamo'; pintarEditor(); };
$('e-revisar').onclick = () => { leerEditor(); E.revisar = !E.revisar; pintarEditor(); if (E.revisar && !E.nota) $('e-nota').focus(); };
$('e-tipo').onclick = e => {
  const b = e.target.closest('button'); if (!b) return;
  leerEditor(); const antes = E.tipo; E.tipo = b.dataset.t; if (E.tipo !== 'Gasto') E.devolucion = false; if (E.tipo !== 'Ingreso') E.sale = false;
  if (E.tipo === 'Transferencia') { E.categoria = E.razon = 'Transferencia'; E.donde = E.donde2 = ''; }
  else if (antes === 'Transferencia') { E.categoria = E.razon = ''; E.cuenta_destino = ''; }
  for (const k of ['categoria', 'razon', 'donde', 'donde2']) $('e-' + k).value = E[k];
  pintarEditor();
};
const cerrarEditor = () => { cerrarOpciones(); $('modal').classList.add('hidden'); E = null; };
$('e-cerrar').onclick = cerrarEditor;
$('modal').onclick = e => { if (e.target.id === 'modal') cerrarEditor(); };
$('e-ok').onclick = () => {
  leerEditor();
  const m = completar(E); m.dudas = '';
  const p = problemas(m);
  if (EOPC.modo !== 'rev' && p.length) return toast(cap(p[0]));
  if (EOPC.modo === 'rev') { REV[EOPC.idx] = m; pintarRevision(); }
  else {
    encolar([m]);
    // Lo cargaste con un atajo o a mano después de pasar por la IA: ese texto ya no sirve (uno que todavía no mandaste, queda)
    if (EOPC.modo === 'nuevo' && !REV.length && !IA.enviando && IA.enviado && $('ia-texto').value.trim() === IA.enviado) iaLimpiar();
    toast(EOPC.modo === 'nuevo' ? `Guardado ${money(m.monto, m.moneda)}` : 'Cambios guardados');
  }
  cerrarEditor();
};
$('e-borrar').onclick = async () => {
  if (EOPC.modo === 'rev') { REV.splice(EOPC.idx, 1); pintarRevision(); return cerrarEditor(); }
  const id = E.id; cerrarEditor();
  const enCola = L.cola.findIndex(x => x.id === id);
  if (enCola >= 0) L.cola.splice(enCola, 1);
  try { await API.borrar([id]); } catch (e) { toast('No se pudo borrar. ¿Hay conexión?'); }
  L.movs = L.movs.filter(x => x.id !== id); guardarLocal(); pintarTodo(); toast('Borrado');
};

/* ================= Lista ================= */
function todos() {
  const ids = new Set(L.cola.map(m => m.id));
  return [...L.cola, ...L.movs.filter(m => !ids.has(m.id))];
}
// Lista: lo cargado en la app que todavía no está en el Excel + lo que ya está en el Excel (último mes y medio)
function pintarLista() {
  const foto = L.cat?.actualizado || '';
  const app = todos().filter(m => m.estado !== 'pasado' || !L.cat?.recientes || (m.pasado_el || '') > foto)
    .map(m => ({ fecha: m.fecha, html: itemHTML(m, { quien: 'lista' }), orden: 1 }));
  const excel = recientesVisibles().map((x, i) => ({ fecha: x.f, html: filaExcelHTML(x), orden: 2, i }));
  const ms = [...app, ...excel].sort((a, b) => b.fecha.localeCompare(a.fecha) || a.orden - b.orden || (b.i ?? 0) - (a.i ?? 0));
  $('lista-info').textContent = L.cat?.recientes
    ? `Lo del Excel está al ${new Date(foto).toLocaleString('es-AR', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' })}.`
    : 'Cuando la compu sincronice, acá también vas a ver lo que ya está en el Excel.';
  pintarEstadoPC(); pintarRevisar();
  if (!ms.length) { $('lista').innerHTML = '<div class="empty">No hay nada cargado.</div>'; return; }
  let html = '', dia = null;
  for (const m of ms) {
    if (m.fecha !== dia) { dia = m.fecha; html += `<div class="day"><span>${cap(fechaCorta(dia))}</span></div>`; }
    html += m.html;
  }
  $('lista').innerHTML = html;
}
// Notas para revisar más adelante: las del Excel (Notas que empiezan con REVISAR, de cualquier fecha) + las que faltan pasar
function pintarRevisar() {
  const foto = L.cat?.actualizado || '';
  const app = todos().filter(m => m.revisar && (m.estado !== 'pasado' || (m.pasado_el || '') > foto))
    .map(m => ({ f: m.fecha, c: m.categoria, r: m.razon, d: m.donde, cta: m.cuenta, txt: money(m.monto, m.moneda), nt: m.nota }));
  const xs = [...app, ...(L.cat?.revisar || []).map(x => ({ ...x, txt: x.ars == null ? '' : money(Math.abs(x.ars)) }))].sort((a, b) => b.f.localeCompare(a.f));
  $('revisar-wrap').classList.toggle('hidden', !xs.length);
  $('revisar').innerHTML = xs.map(x => `<div class="item excel"><span class="mid"><div class="t" style="white-space:normal">🔎 ${esc(x.nt || 'Revisar')}</div>
    <div class="s">${esc([x.c, x.r !== x.c ? x.r : '', x.d !== x.r ? x.d : '', x.cta].filter(Boolean).join(' · '))}</div></span><span class="amt">${x.txt}<small>${fechaCorta(x.f)}</small></span></div>`).join('');
}
// Una fila tal como está en Finanzas.xlsm (solo para ver)
function filaExcelHTML(x) {
  const tr = x.t === 'Transferencia', ing = x.t === 'Ingreso', neg = (x.ars ?? x.usd) < 0;
  const monto = Math.abs(x.usd ?? x.ars), mon = x.usd != null ? 'USD' : 'ARS';
  const t = tr ? (neg ? `Entra a ${x.cta}` : `Sale de ${x.cta}`) : [x.c, x.r !== x.c ? x.r : ''].filter(Boolean).join(' · ');
  const s = tr ? 'Transferencia' : [x.d, x.d2 !== x.d ? x.d2 : '', x.cta].filter(Boolean).join(' · ');
  const tag = x.q === 'app' ? '<span class="tag">📱 app</span>' : x.q === 'claude' ? '<span class="tag">🤖 Claude</span>' : '';
  const dev = x.t === 'Gasto' && neg;
  const entra = (ing && neg) || dev;
  const signo = entra ? '+' : ing ? '−' : tr ? (neg ? '+' : '−') : '';
  return `<div class="item excel ${entra ? 'ing' : ''}">
    <span class="mid"><div class="t">${esc(t)}${dev ? '<span class="tag">↩ te devolvieron</span>' : ''}${x.cu ? `<span class="tag">${x.cu} cuotas</span>` : ''}${tag}</div><div class="s">${esc(s)}</div>${x.nt ? `<div class="s" style="white-space:normal">📝 ${esc(x.nt)}</div>` : ''}</span>
    <span class="amt">${signo}${money(monto, mon)}<small>${ing || tr || dev ? esc(x.t) : ''}</small></span></div>`;
}
document.addEventListener('click', e => {
  const alt = e.target.closest('[data-alt]');
  if (alt) { const [i, a] = alt.dataset.alt.split(':').map(Number); return usarAlternativa(i, a); }
  const it = e.target.closest('.item'); if (!it) return;
  if (it.dataset.q === 'rev') return abrirEditor(REV[+it.dataset.i], { modo: 'rev', idx: +it.dataset.i });
  const m = todos().find(x => x.id === it.dataset.id); if (!m) return;
  if (m.estado === 'pasado') return toast('Ya está en Finanzas.xlsm: cambialo allá.');
  abrirEditor(completar(m), { modo: 'editar' });
});
function pintarCola() {
  const n = L.cola.length;
  $('cola-aviso').classList.toggle('hidden', !n);
  $('cola-aviso').textContent = navigator.onLine ? `⏳ ${n} sin subir todavía (se reintenta solo)` : `📴 Sin conexión · ${n} guardado${n === 1 ? '' : 's'} en el celular, se suben solos`;
  const pend = todos().filter(m => m.estado !== 'pasado').length;
  $('badge').textContent = pend; $('badge').classList.toggle('hidden', !pend);
}
/* ================= Tabla como en el Excel ================= */
let TABLA_N = 30;
function filasTabla() {
  const foto = L.cat?.actualizado || '';
  const app = todos().filter(m => m.estado !== 'pasado' || !L.cat?.recientes || (m.pasado_el || '') > foto).flatMap(m => {
    const base = { f: m.fecha, t: m.tipo, c: m.categoria, r: m.razon, d: m.donde, d2: m.donde2, l: m.localidad, usd: null, q: 'pend', cu: m.cuotas > 1 ? m.cuotas : null, nt: [m.revisar ? 'REVISAR' : '', m.nota].filter(Boolean).join(': ') };
    const v = n => m.moneda === 'USD' ? { usd: n } : { ars: n };
    if (m.tipo === 'Transferencia') return [{ ...base, ...v(m.monto), cta: m.cuenta, d: '', d2: '' }, { ...base, ...v(-m.monto), cta: m.cuenta_destino, d: '', d2: '' }];
    return [{ ...base, ...v(entraPlata(m) ? -m.monto : m.monto), cta: m.cuenta }];
  });
  // El Excel viene en el orden de la planilla: lo último anotado de cada día, último
  const excel = recientesVisibles().map((x, i) => ({ ...x, i }));
  return [...app, ...excel].sort((a, b) => b.f.localeCompare(a.f) || (a.q === 'pend' ? -1 : b.q === 'pend' ? 1 : b.i - a.i));
}
function pintarTabla() {
  const filas = filasTabla();
  $('tabla-wrap').classList.toggle('hidden', !filas.length);
  if (!filas.length) return;
  const ddmm = iso => iso.slice(8, 10) + '/' + iso.slice(5, 7);
  const num = x => x.usd != null ? 'US$ ' + nf.format(x.usd) : nf.format(x.ars ?? 0);
  $('tabla').innerHTML = '<thead><tr><th>Fecha</th><th>Tipo</th><th>Categoría</th><th>Razón</th><th>Dónde</th><th>Dónde 2</th><th class="n">ARS</th><th>Cuenta</th><th>Cuotas</th><th>Notas</th></tr></thead><tbody>' +
    filas.slice(0, TABLA_N).map(x => `<tr class="${x.q === 'pend' ? 'pend' : ''}">
      <td>${ddmm(x.f)}${x.q === 'pend' ? ' ⏳' : x.q === 'app' ? ' 📱' : x.q === 'claude' ? ' 🤖' : ''}</td><td>${esc(x.t)}</td><td>${esc(x.c)}</td><td>${esc(x.r)}</td>
      <td>${esc(x.d)}</td><td>${esc(x.d2)}</td><td class="n ${(x.usd ?? x.ars) < 0 ? 'neg' : ''}">${num(x)}</td><td>${esc(x.cta)}</td><td>${x.cu || ''}</td><td>${esc(x.nt || '')}</td></tr>`).join('') + '</tbody>';
  $('tabla-mas').classList.toggle('hidden', filas.length <= TABLA_N);
}
$('tabla-mas').onclick = () => { TABLA_N += 50; pintarTabla(); };
// Cómo está la compu que pasa todo al Excel (lo informa ella cada 15 min y en cada cambio)
function estadoPC() {
  const e = L.cat?.estado_pc; if (!e?.visto) return { txt: '', mal: false };
  const min = Math.round((Date.now() - new Date(e.visto)) / 60000);
  const hace = min < 1 ? 'recién' : min < 60 ? `hace ${min} min` : min < 48 * 60 ? `hace ${Math.round(min / 60)} h` : `hace ${Math.round(min / 1440)} días`;
  if (min > 35) return { txt: `🖥️ La compu no se conecta desde ${hace} (¿apagada?). Lo que cargues queda esperando y se pasa solo cuando la prendas.`, mal: true };
  if (e.error) return { txt: `⚠️ La compu no pudo pasar al Excel: ${e.error}`, mal: true };
  if (e.esperando_excel) return { txt: `⏳ La compu está esperando que cierres Finanzas.xlsm para pasar ${e.pendientes || ''} movimiento(s).`, mal: true };
  return { txt: `🖥️ Compu conectada · revisó ${hace}. Lo que cargues pasa al Excel en segundos.`, mal: false };
}
function pintarEstadoPC() {
  const { txt, mal } = estadoPC();
  for (const id of ['pc-estado', 'pc-estado-2']) { const el = $(id); if (!el) continue; el.textContent = txt; el.classList.toggle('hidden', !txt); el.classList.toggle('mal', mal); }
}
/* ================= Resumen del mes ================= */
// Dólar para pasar a pesos lo cargado en USD que todavía no está en el Excel: el de la última fila con los dos
function tcReciente() {
  const x = (L.cat?.recientes || []).filter(r => r.ars && r.usd).sort((a, b) => b.f.localeCompare(a.f))[0];
  return x ? Math.abs(x.ars / x.usd) : 0;
}
function pintarResumen() {
  const hoy = hoyISO(), mes = hoy.slice(0, 7), dia = +hoy.slice(8, 10);
  const [y, m] = mes.split('-').map(Number), diasMes = new Date(y, m, 0).getDate();
  const tc = tcReciente();
  // Mismas filas que la tabla (Excel + lo pendiente), solo gastos de este mes, en pesos con el signo del Excel
  const gs = filasTabla().filter(x => x.t === 'Gasto' && x.f.slice(0, 7) === mes)
    .map(x => ({ ...x, v: x.ars ?? (x.usd != null && tc ? x.usd * tc : 0) }));
  const total = gs.reduce((a, x) => a + x.v, 0);
  const gastado = gs.filter(x => x.v > 0).reduce((a, x) => a + x.v, 0), devuelto = -gs.filter(x => x.v < 0).reduce((a, x) => a + x.v, 0);
  $('r-titulo').textContent = 'Resumen de ' + new Date(y, m - 1, 1).toLocaleDateString('es-AR', { month: 'long' });
  $('r-total').textContent = money(total);
  $('r-desglose').textContent = devuelto ? `Gastaste ${money(gastado)} · te devolvieron −${money(devuelto)}` : '';
  $('r-desglose').classList.toggle('hidden', !devuelto);
  // Meses anteriores: cuánto llevabas a esta altura y cómo terminaron
  // (lo que carga Claude va aparte: llega recién cuando se actualiza el Excel)
  const prev = Object.entries(L.cat?.diario || {}).filter(([, d]) => d && d.dias).sort((a, b) => b[0].localeCompare(a[0]))
    .map(([k, d]) => { const mano = d.dias.reduce((a, v) => a + v, 0);
      return { k, mano, claude: d.claude || 0, fin: mano + (d.claude || 0), aHoy: d.dias.slice(0, Math.min(dia, d.dias.length)).reduce((a, v) => a + v, 0) }; })
    .filter(p => p.fin > 0);
  const totClaude = gs.filter(x => x.q === 'claude').reduce((a, x) => a + x.v, 0), totMano = total - totClaude;
  const nombre = k => new Date(+k.slice(0, 4), +k.slice(5, 7) - 1, 1).toLocaleDateString('es-AR', { month: 'long' });
  let sub = `${gs.filter(x => x.v > 0).length} gastos · ${money(total / dia)} por día`;
  if (prev[0]?.aHoy > 0) { const p = Math.round((totMano - prev[0].aHoy) / prev[0].aHoy * 100); sub += ` · ${p >= 0 ? '+' : ''}${p}% vs. ${nombre(prev[0].k)} a esta altura`; }
  $('r-sub').textContent = sub;
  // Proyección: lo que llevás × cómo crecieron los meses anteriores desde este día hasta el final.
  // Así cuenta que hay gastos fijos que caen a principio o a fin de mes. Sin historial, lineal.
  const ratios = prev.filter(p => p.aHoy > 0).map(p => p.fin / p.aHoy).sort((a, b) => a - b);
  const med = ratios.length ? ratios[Math.floor((ratios.length - 1) / 2)] : 0;
  const cl = prev.map(p => p.claude).sort((a, b) => a - b), clTipico = cl.length ? cl[Math.floor((cl.length - 1) / 2)] : 0;
  const clProy = Math.max(totClaude, clTipico);
  const proy = (dia >= diasMes ? totMano : totMano * (med || diasMes / dia)) + clProy;
  $('r-proy').textContent = money(Math.max(proy, total));
  $('r-proy-sub').textContent = (dia >= diasMes ? 'Último día del mes.' : ratios.length
    ? `Según cómo venís y cómo terminaron ${ratios.length === 1 ? 'el mes anterior' : `los últimos ${ratios.length} meses`} desde el día ${dia}.`
    : `Si seguís gastando ${money(total / dia)} por día.`) +
    (clProy > totClaude ? ` Suma ${money(clProy - totClaude)} de lo automático que carga Claude (lo de un mes típico).` : '') +
    (prev.length ? ' ' + prev.slice(0, 3).map(p => `${cap(nombre(p.k))}: ${money(p.fin)}`).join(' · ') : '');
  // Por categoría (neto)
  const porCat = {};
  for (const x of gs) porCat[x.c || 'Otros'] = (porCat[x.c || 'Otros'] || 0) + x.v;
  const arr = Object.entries(porCat).filter(([, v]) => Math.abs(v) >= 0.5).sort((a, b) => b[1] - a[1]);
  const pos = arr.reduce((a, [, v]) => a + Math.max(0, v), 0), max = Math.max(0, ...arr.map(([, v]) => v));
  $('r-cats').innerHTML = arr.length ? arr.map(([k, v]) => `<div class="bar"><div class="top"><span>${esc(k)}</span>
    <span style="white-space:nowrap" class="${v < 0 ? 'pos' : ''}">${v < 0 ? '−' + money(-v) : money(v)}${v > 0 && pos ? ` <span class="muted small">${Math.round(v / pos * 100)}%</span>` : ''}</span></div>
    <div class="track"><div class="fill" style="width:${v > 0 && max ? (v / max * 100).toFixed(1) : 0}%"></div></div></div>`).join('')
    : '<div class="muted">Todavía no hay gastos este mes.</div>';
}
// Lo que va del mes en la IA (OpenAI informa los tokens de cada uso; el precio está en la función finanzas-ia)
let GASTO_IA = null;
async function actualizarGastoIA() {
  if (!sb || !navigator.onLine) return;
  try { GASTO_IA = await API.gastoIA(); pintarGastoIA(); } catch (e) { console.warn(e); }
}
function pintarGastoIA() {
  const g = GASTO_IA; $('r-ia-card').classList.toggle('hidden', !g?.usos); if (!g?.usos) return;
  const usd = +g.usd, tc = tcReciente(), sin = g.usos - g.con_costo;
  $('r-ia').textContent = !g.con_costo ? 'Sin datos todavía' : 'US$ ' + (usd < 0.01 ? '< 0,01' : usd.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  $('r-ia-sub').textContent = [g.con_costo && tc && usd * tc >= 1 ? 'Unos ' + money(Math.round(usd * tc)) : '', `${g.usos} ${g.usos === 1 ? 'uso' : 'usos'} de 200`,
    sin ? `${sin} sin costo anotado` : ''].filter(Boolean).join(' · ') + '. Estimado, sin impuestos.';
}
function pintarTodo() { pintarAtajos(); pintarLista(); pintarCola(); pintarTabla(); pintarEstadoPC(); pintarResumen(); }

/* ================= Navegación y login ================= */
document.querySelector('nav').onclick = e => {
  const b = e.target.closest('button[data-v]'); if (!b) return;
  document.querySelectorAll('nav button[data-v]').forEach(x => x.classList.toggle('on', x === b));
  document.querySelectorAll('main > section').forEach(s => s.classList.toggle('hidden', s.id !== 'v-' + b.dataset.v));
  window.scrollTo(0, 0);
  if (b.dataset.v === 'resumen') actualizarGastoIA();
};
// Flechita "atrás" del celular: primero cierra el editor o vuelve a Cargar; en Cargar avisa y recién la segunda vez sale.
// El paso extra se agrega con un toque, porque Chrome ignora los que se agregan solos.
const armarAtras = () => { if (!history.state?.app) history.pushState({ app: 1 }, ''); };
document.addEventListener('click', armarAtras);
$('ia-texto').addEventListener('input', armarAtras);
window.addEventListener('popstate', () => {
  if (history.state?.app) return;
  if (!$('modal').classList.contains('hidden')) { cerrarEditor(); return armarAtras(); }
  const cargar = document.querySelector('nav button[data-v="cargar"]');
  if (!cargar.classList.contains('on')) { cargar.click(); return armarAtras(); }
  toast('Tocá atrás otra vez para salir');
});
$('salir-btn').onclick = async () => {
  if (L.cola.length && !confirm(`Hay ${L.cola.length} sin subir. Si salís se pierden. ¿Salir igual?`)) return;
  try { localStorage.removeItem(KEY()); localStorage.removeItem(KEY_B()); } catch (e) {}
  if (sb) await sb.auth.signOut().catch(() => {});
  location.reload();
};
function mostrarLogin(msg) {
  $('login').classList.remove('hidden');
  $('login-err').classList.toggle('hidden', !msg); $('login-err').textContent = msg || '';
}
$('btn-google').onclick = () => sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: location.origin + location.pathname, queryParams: { prompt: 'select_account' } } });

async function entrar(user) {
  USER = user; $('login').classList.add('hidden');
  cargarLocal(); iaPintar(); pintarTodo(); recuperarBorrador();
  try {
    if (!(await API.esDuenio())) { mostrarLogin('Esta app es privada y esa cuenta no tiene acceso.'); await sb.auth.signOut().catch(() => {}); return; }
  } catch (e) { if (navigator.onLine) console.warn(e); }
  await refrescar(); subirCola();
}

(async function inicio() {
  iaPintar();
  if (!sb) { USER = { id: 'local' }; cargarLocal(); pintarTodo(); recuperarBorrador(); return; }   // sin nube: modo prueba
  const p = new URLSearchParams(location.search + '&' + location.hash.slice(1));
  if (p.get('error_description')) {
    history.replaceState(null, '', location.pathname);
    return mostrarLogin(/autorizad|database error|saving new user/i.test(p.get('error_description')) ? 'Esa cuenta no tiene acceso.' : 'No se pudo entrar: ' + p.get('error_description'));
  }
  const { data } = await sb.auth.getSession().catch(() => ({ data: {} }));
  if (data?.session) entrar(data.session.user); else mostrarLogin();
  sb.auth.onAuthStateChange((ev, s) => { if (ev === 'SIGNED_IN' && s && USER?.id !== s.user.id) entrar(s.user); });
})();

if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => {});
}
