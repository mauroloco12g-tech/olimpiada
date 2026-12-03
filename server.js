const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const HTML = fs.readFileSync(path.join(__dirname, 'index.html'));
const DATA_DIR = path.join(__dirname, 'datos');
const DATA_FILE = path.join(DATA_DIR, 'registro.json');
const FORMATOS = ['cuentas', 'problemas', 'mixto'];

const AJUSTES_DEF = { rondas: 10, tiempoMin: 5, tiempoMax: 60, tiempoDef: 15, nombresPublicos: false };
let registro = { partidas: [], perfiles: {}, ajustes: { ...AJUSTES_DEF } };
try { registro = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch (e) {}
registro.ajustes = { ...AJUSTES_DEF, ...(registro.ajustes || {}) };
const ajustes = () => registro.ajustes;
const ADMIN_PASS = process.env.ADMIN_PASSWORD || '';
const tokens = new Map();
const intentosFallidos = new Map();
const iniciales = n => { const p = String(n).trim().split(/\s+/); return p.length === 1 ? p[0] : p[0] + ' ' + p[p.length - 1][0] + '.'; };
function bloqueadoPorIntentos(ip) {
  const r = intentosFallidos.get(ip);
  if (!r) return false;
  if (Date.now() > r.hasta) { intentosFallidos.delete(ip); return false; }
  return r.n >= 5;
}
function registrarFallo(ip) {
  const r = intentosFallidos.get(ip) || { n: 0, hasta: Date.now() + 15 * 60000 };
  r.n++; intentosFallidos.set(ip, r);
}
const csv = filas => '\uFEFF' + filas.map(f => f.map(v => '"' + String(v ?? '').replace(/"/g, '""') + '"').join(',')).join('\r\n');
const claveDe = nombre => String(nombre).trim().toLowerCase();

function guardar() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify(registro));
    fs.renameSync(DATA_FILE + '.tmp', DATA_FILE);
  } catch (e) { console.log('No pude guardar el registro:', e.message); }
}

function leerCuerpo(req) {
  return new Promise(resolve => {
    let d = '';
    req.on('data', c => { d += c; if (d.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch (e) { resolve({}); } });
  });
}
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}
function autorizado(req) {
  const t = req.headers['x-admin-token'];
  const v = t && tokens.get(t);
  if (!v || v < Date.now()) { tokens.delete(t); return false; }
  return true;
}
function recalcularPerfiles() {
  const perfiles = {};
  registro.partidas.forEach(p => {
    p.nombres.forEach((n, i) => {
      const k = claveDe(n);
      const pf = perfiles[k] || (perfiles[k] = { clave: k, nombre: n, partidas: 0, victorias: 0, derrotas: 0, empates: 0, rondas: 0 });
      const gi = p.ganadorIdx !== undefined ? p.ganadorIdx : (p.ganador ? p.nombres.indexOf(p.ganador) : null);
      pf.partidas++;
      pf.rondas += p.puntos[i] || 0;
      if (gi === null || gi < 0) pf.empates++;
      else if (gi === i) pf.victorias++;
      else pf.derrotas++;
    });
  });
  registro.perfiles = perfiles;
  guardar();
}

async function rutaAdmin(req, res, ruta) {
  if (!ADMIN_PASS) return json(res, 503, { error: 'Define la variable ADMIN_PASSWORD en el servidor.' });
  if (ruta === '/api/admin/login' && req.method === 'POST') {
    const ip = req.socket.remoteAddress || 'x';
    if (bloqueadoPorIntentos(ip)) return json(res, 429, { error: 'Demasiados intentos. Espera 15 minutos e inténtalo de nuevo.' });
    const b = await leerCuerpo(req);
    const a = Buffer.from(String(b.password || '')), e = Buffer.from(ADMIN_PASS);
    if (a.length !== e.length || !require('crypto').timingSafeEqual(a, e)) { registrarFallo(ip); return json(res, 401, { error: 'Contraseña incorrecta' }); }
    intentosFallidos.delete(ip);
    const token = require('crypto').randomBytes(24).toString('hex');
    tokens.set(token, Date.now() + 8 * 3600 * 1000);
    return json(res, 200, { token });
  }
  if (!autorizado(req)) return json(res, 401, { error: 'Sesión no válida. Vuelve a entrar.' });
  const b = req.method === 'POST' ? await leerCuerpo(req) : {};
  if (ruta === '/api/admin/exportar') {
    const tipo = new URL(req.url, 'http://x').searchParams.get('tipo');
    let filas;
    if (tipo === 'usuarios') {
      filas = [['Nombre', 'Partidas', 'Victorias', 'Derrotas', 'Empates', 'Rondas ganadas']]
        .concat(Object.values(registro.perfiles).map(p => [p.nombre, p.partidas, p.victorias, p.derrotas || 0, p.empates || 0, p.rondas || 0]));
    } else if (tipo === 'partidas') {
      filas = [['Fecha', 'Sala', 'Nivel', 'Jugadores', 'Puntos', 'Ganador']]
        .concat(registro.partidas.map(p => [new Date(p.fecha).toLocaleString('es-MX'), p.sala, p.nivel || '', p.nombres.join(' / '), p.puntos.join(' / '), p.ganador || 'Empate']));
    } else return json(res, 400, { error: 'Tipo de exportación no válido' });
    res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${tipo}.csv"` });
    return res.end(csv(filas));
  }
  if (ruta === '/api/admin/resumen') {
    return json(res, 200, {
      usuarios: Object.values(registro.perfiles).sort((x, y) => y.partidas - x.partidas),
      partidas: registro.partidas.slice(0, 300),
      ajustes: ajustes(),
      salas: salas.size,
      totalPartidas: registro.partidas.length
    });
  }
  if (ruta === '/api/admin/usuario/borrar') {
    delete registro.perfiles[String(b.clave || '')];
    guardar(); return json(res, 200, { ok: true });
  }
  if (ruta === '/api/admin/usuario/reiniciar') {
    const pf = registro.perfiles[String(b.clave || '')];
    if (pf) Object.assign(pf, { partidas: 0, victorias: 0, derrotas: 0, empates: 0, rondas: 0 });
    guardar(); return json(res, 200, { ok: true });
  }
  if (ruta === '/api/admin/usuario/renombrar') {
    const pf = registro.perfiles[String(b.clave || '')];
    const nuevo = String(b.nuevo || '').trim().slice(0, 16);
    if (!pf || !nuevo) return json(res, 400, { error: 'Datos no válidos' });
    const viejoNombre = pf.nombre;
    delete registro.perfiles[b.clave];
    pf.nombre = nuevo;
    const nueva = claveDe(nuevo);
    pf.clave = nueva;
    registro.perfiles[nueva] = pf;
    registro.partidas.forEach(p => {
      p.nombres = p.nombres.map(n => n === viejoNombre ? nuevo : n);
    });
    guardar(); return json(res, 200, { ok: true });
  }
  if (ruta === '/api/admin/partida/borrar') {
    const i = Number(b.indice);
    if (!Number.isInteger(i) || i < 0 || i >= registro.partidas.length) return json(res, 400, { error: 'Partida no válida' });
    registro.partidas.splice(i, 1);
    recalcularPerfiles();
    return json(res, 200, { ok: true });
  }
  if (ruta === '/api/admin/ajustes') {
    const a = ajustes();
    const n = k => Math.round(Number(b[k]));
    if (b.rondas !== undefined && n('rondas') >= 1 && n('rondas') <= 50) a.rondas = n('rondas');
    if (b.tiempoMin !== undefined && n('tiempoMin') >= 3) a.tiempoMin = n('tiempoMin');
    if (b.tiempoMax !== undefined && n('tiempoMax') <= 300) a.tiempoMax = n('tiempoMax');
    if (a.tiempoMin > a.tiempoMax) a.tiempoMax = a.tiempoMin;
    if (typeof b.nombresPublicos === 'boolean') a.nombresPublicos = b.nombresPublicos;
    if (b.tiempoDef !== undefined) a.tiempoDef = Math.min(a.tiempoMax, Math.max(a.tiempoMin, n('tiempoDef')));
    guardar(); return json(res, 200, { ok: true, ajustes: a });
  }
  if (ruta === '/api/admin/reiniciarRanking') {
    registro.perfiles = {}; registro.partidas = []; guardar();
    return json(res, 200, { ok: true });
  }
  return json(res, 404, { error: 'No existe' });
}

const server = http.createServer(async (req, res) => {
  const ruta = req.url.split('?')[0];
  if (ruta.startsWith('/api/admin/')) {
    try { return await rutaAdmin(req, res, ruta); }
    catch (e) { console.log('Error en administración:', e.message); return json(res, 500, { error: 'Error interno: ' + e.message }); }
  }
  if (ruta === '/admin') {
    try {
      const pagina = fs.readFileSync(path.join(__dirname, 'admin.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(pagina);
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<h2>Falta el archivo admin.html</h2><p>Sube admin.html a la misma carpeta que server.js en GitHub y vuelve a publicar.</p>');
    }
  }
  if (ruta === '/api/ranking') {
    const lista = Object.values(registro.perfiles)
      .map(p => ({ nombre: ajustes().nombresPublicos ? p.nombre : iniciales(p.nombre), partidas: p.partidas, victorias: p.victorias, derrotas: p.derrotas || 0, empates: p.empates || 0, rondas: p.rondas || 0 }))
      .sort((a, b) => b.victorias - a.victorias || b.partidas - a.partidas)
      .slice(0, 200);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    return res.end(JSON.stringify(lista));
  }
  if (ruta === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(HTML);
  }
  res.writeHead(404); res.end();
});
const wss = new WebSocketServer({ server });

// Niveles: rangos de los operandos para cada operación
const NIVELES = {
  pr1: { nom: 'Principiante 1', sr: [1, 10],     m1: [1, 5],    m2: [1, 10],   d: [2, 5],    k: [1, 10] },
  pr2: { nom: 'Principiante 2', sr: [1, 50],     m1: [1, 10],   m2: [1, 10],   d: [2, 10],   k: [1, 12] },
  in1: { nom: 'Intermedio 1',   sr: [10, 200],   m1: [2, 9],    m2: [10, 20],  d: [2, 10],   k: [2, 20] },
  in2: { nom: 'Intermedio 2',   sr: [100, 500],  m1: [10, 30],  m2: [2, 12],   d: [2, 12],   k: [10, 50] },
  av1: { nom: 'Avanzado 1',     sr: [100, 999],  m1: [10, 50],  m2: [10, 50],  d: [6, 20],   k: [10, 60] },
  av2: { nom: 'Avanzado 2',     sr: [1000, 9999], m1: [100, 400], m2: [11, 30], d: [10, 30],  k: [20, 99] },
  av3: { nom: 'Avanzado 3',     sr: [1000, 99999], m1: [100, 999], m2: [10, 99], d: [10, 99],  k: [10, 99] }
};
const OPS = ['suma', 'resta', 'mult', 'div', 'perim', 'area', 'fsuma', 'fresta', 'fmult', 'orden'];

const rnd = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
const pick = arr => arr[Math.floor(Math.random() * arr.length)];

const EXTRA = {
  pr1: { lado: [2, 9], den: [2, 4], ordN: 3, ordR: [1, 50] },
  pr2: { lado: [2, 15], den: [2, 6], ordN: 4, ordR: [1, 100] },
  in1: { lado: [5, 30], den: [2, 8], ordN: 4, ordR: [10, 500] },
  in2: { lado: [5, 50], den: [3, 10], ordN: 5, ordR: [100, 999] },
  av1: { lado: [10, 80], den: [4, 12], ordN: 5, ordR: [100, 9999] },
  av2: { lado: [20, 150], den: [6, 16], ordN: 6, ordR: [1000, 99999] },
  av3: { lado: [50, 300], den: [8, 20], ordN: 6, ordR: [1000, 999999] }
};
const gcdN = (a, b) => (b ? gcdN(b, a % b) : Math.abs(a));
function fraccion(n, d) {
  const k = gcdN(n, d) || 1;
  n /= k; d /= k;
  return d === 1 ? String(n) : n + '/' + d;
}
// Normaliza respuestas para comparar: fracciones simplificadas, listas sin espacios, números sin ceros de más
function normR(x) {
  const t = String(x).trim().replace(/\s+/g, '');
  const m = t.match(/^(-?\d+)\/(\d+)$/);
  if (m) return fraccion(+m[1], +m[2]);
  if (t.includes(',')) return t.split(',').map(v => String(Number(v))).join(',');
  if (/^-?\d+(\.\d+)?$/.test(t)) return String(Number(t));
  return t;
}
function opcionesPara(tipo, ans) {
  const set = new Set([ans]);
  if (tipo === 'frac') {
    const [n0, d0] = ans.includes('/') ? ans.split('/').map(Number) : [Number(ans), 1];
    for (let i = 0; set.size < 4 && i < 80; i++) {
      const c = fraccion(Math.max(0, n0 + rnd(-3, 3)), Math.max(1, d0 + rnd(-2, 2)));
      if (normR(c) !== normR(ans)) set.add(c);
    }
  } else if (tipo === 'lista') {
    const base = ans.split(',').map(v => v.trim());
    for (let i = 0; set.size < 4 && i < 80; i++) {
      const perm = [...base].sort(() => Math.random() - 0.5).join(', ');
      if (normR(perm) !== normR(ans)) set.add(perm);
    }
  } else {
    const v = Number(ans), margen = Math.max(2, Math.round(v * 0.2));
    for (let i = 0; set.size < 4 && i < 100; i++) {
      const c = v + rnd(-margen, margen);
      if (c >= 0 && c !== v) set.add(String(c));
    }
  }
  return [...set].sort(() => Math.random() - 0.5);
}

function generar(ops, nivel, formato) {
  const L = NIVELES[nivel] || NIVELES.pr1;
  const E = EXTRA[nivel] || EXTRA.pr1;
  const op = pick(ops);
  const esProblema = (formato === 'problemas' || (formato === 'mixto' && Math.random() < 0.5)) && ['suma', 'resta', 'mult', 'div'].includes(op);
  let q, ans, tipo = 'num', problema = false;
  if (esProblema) {
    problema = true;
    if (op === 'suma') {
      const a = rnd(...L.sr), b = rnd(...L.sr);
      q = pick([
        `Ana tiene ${a} canicas y gana ${b} más. ¿Cuántas canicas tiene ahora?`,
        `En una tienda vendieron ${a} boletos por la mañana y ${b} por la tarde. ¿Cuántos boletos vendieron en total?`,
        `Pedro ahorró ${a} pesos la semana pasada y ${b} esta semana. ¿Cuánto tiene ahorrado?`
      ]);
      ans = a + b;
    } else if (op === 'resta') {
      let a = rnd(...L.sr), b = rnd(...L.sr); if (b > a) [a, b] = [b, a];
      q = pick([
        `Luis tenía ${a} dulces y regaló ${b}. ¿Cuántos dulces le quedan?`,
        `Un tren llevaba ${a} pasajeros y en la siguiente estación bajaron ${b}. ¿Cuántos pasajeros quedan?`,
        `María tenía ${a} hojas y usó ${b} para una tarea. ¿Cuántas hojas le sobran?`
      ]);
      ans = a - b;
    } else if (op === 'mult') {
      const a = rnd(...L.m1), b = rnd(...L.m2);
      q = pick([
        `Hay ${a} cajas con ${b} lápices cada una. ¿Cuántos lápices hay en total?`,
        `Un estadio tiene ${a} filas con ${b} asientos cada una. ¿Cuántos asientos hay?`,
        `Cada bolsa tiene ${b} caramelos. Si compramos ${a} bolsas, ¿cuántos caramelos son?`
      ]);
      ans = a * b;
    } else {
      const d = rnd(...L.d), k = rnd(...L.k);
      q = pick([
        `Se reparten ${d * k} galletas en partes iguales entre ${d} niños. ¿Cuántas recibe cada niño?`,
        `Una maestra tiene ${d * k} hojas y las reparte por igual entre ${d} grupos. ¿Cuántas hojas recibe cada grupo?`
      ]);
      ans = k;
    }
  } else if (op === 'suma' || op === 'resta') {
    let a = rnd(...L.sr), b = rnd(...L.sr);
    if (op === 'suma') { q = `${a} + ${b}`; ans = a + b; }
    else { if (b > a) [a, b] = [b, a]; q = `${a} − ${b}`; ans = a - b; }
  } else if (op === 'mult') {
    const a = rnd(...L.m1), b = rnd(...L.m2);
    q = `${a} × ${b}`; ans = a * b;
  } else if (op === 'div') {
    const d = rnd(...L.d), k = rnd(...L.k);
    q = `${d * k} ÷ ${d}`; ans = k;
  } else if (op === 'perim') {
    problema = true;
    const f = rnd(0, 2);
    if (f === 0) { const a = rnd(...E.lado), b = rnd(...E.lado); q = `Un rectángulo mide ${a} cm de largo y ${b} cm de ancho. ¿Cuál es su perímetro en cm?`; ans = 2 * (a + b); }
    else if (f === 1) { const l = rnd(...E.lado); q = `Un cuadrado tiene lados de ${l} cm. ¿Cuál es su perímetro en cm?`; ans = 4 * l; }
    else { const a = rnd(...E.lado), b = rnd(...E.lado), c = rnd(...E.lado); q = `Un triángulo tiene lados de ${a} cm, ${b} cm y ${c} cm. ¿Cuál es su perímetro en cm?`; ans = a + b + c; }
  } else if (op === 'area') {
    problema = true;
    const f = rnd(0, 2);
    if (f === 0) { const a = rnd(...E.lado), b = rnd(...E.lado); q = `Un rectángulo mide ${a} cm de largo y ${b} cm de ancho. ¿Cuál es su área en cm²?`; ans = a * b; }
    else if (f === 1) { const l = rnd(...E.lado); q = `Un cuadrado tiene lados de ${l} cm. ¿Cuál es su área en cm²?`; ans = l * l; }
    else { const b = 2 * rnd(Math.ceil(E.lado[0] / 2), Math.floor(E.lado[1] / 2)), h = rnd(...E.lado); q = `Un triángulo tiene base de ${b} cm y altura de ${h} cm. ¿Cuál es su área en cm²?`; ans = b * h / 2; }
  } else if (op === 'fsuma' || op === 'fresta' || op === 'fmult') {
    tipo = 'frac';
    let d1 = rnd(...E.den), d2 = nivel === 'pr1' ? d1 : rnd(...E.den);
    let a = rnd(1, d1 - 1), c = rnd(1, d2 - 1);
    if (op === 'fsuma') { q = `${a}/${d1} + ${c}/${d2}`; ans = fraccion(a * d2 + c * d1, d1 * d2); }
    else if (op === 'fresta') {
      if (a * d2 < c * d1) { [a, c] = [c, a]; [d1, d2] = [d2, d1]; }
      q = `${a}/${d1} − ${c}/${d2}`; ans = fraccion(a * d2 - c * d1, d1 * d2);
    } else { q = `${a}/${d1} × ${c}/${d2}`; ans = fraccion(a * c, d1 * d2); }
  } else {
    tipo = 'lista'; problema = true;
    const n = E.ordN, set = new Set();
    while (set.size < n) set.add(rnd(...E.ordR));
    const vals = [...set];
    const asc = Math.random() < 0.5;
    const ordenados = [...vals].sort((x, y) => x - y);
    if (!asc) ordenados.reverse();
    q = `Ordena de ${asc ? 'menor a mayor' : 'mayor a menor'}: ${vals.join(', ')}`;
    ans = ordenados.join(', ');
  }
  const opts = opcionesPara(tipo, String(ans));
  return { q, ans: String(ans), opts, problema, tipo };
}

const send = (ws, o) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };
const puntos = s => s.jugadores.map(j => j.puntos);
const nombres = s => s.jugadores.map(j => j.nombre);

function difundirSala(s) {
  const lista = s.jugadores.map(j => ({ i: j.idx, n: j.nombre }));
  s.jugadores.forEach(j => send(j.ws, { t: 'sala', code: s.code, estado: s.estado, jugadores: lista, miIdx: j.idx, host: s.host === j, config: s.config }));
}

function iniciar(s) {
  s.estado = 'juego';
  s.ronda = 0;
  s.jugadores.forEach(j => { j.puntos = 0; });
  s.jugadores.forEach(j => send(j.ws, { t: 'inicio' }));
  setTimeout(() => nuevaRonda(s), 1500);
}

function nuevaRonda(s) {
  if (s.estado !== 'juego') return;
  s.ronda++;
  if (s.ronda > s.config.rondas) return finalizar(s, false);
  const p = generar(s.config.ops, s.config.nivel, s.config.formato);
  const LIMITE_MS = s.config.tiempo * 1000;
  s.r = { ans: p.ans, bloq: new Set(), abierta: true, limite: Date.now() + LIMITE_MS };
  const opts = s.config.modo === 'opcion' ? p.opts : null;
  s.jugadores.forEach(j => send(j.ws, { t: 'ronda', n: s.ronda, total: s.config.rondas, enun: p.q, opts, modo: s.config.modo, problema: p.problema, tipo: p.tipo, limite: LIMITE_MS, puntos: puntos(s), nombres: nombres(s) }));
  clearTimeout(s.timer);
  s.timer = setTimeout(() => cerrarRonda(s, null), LIMITE_MS);
}

function cerrarRonda(s, ganador) {
  if (!s.r || !s.r.abierta) return;
  s.r.abierta = false;
  clearTimeout(s.timer);
  if (ganador) ganador.puntos++;
  s.jugadores.forEach(j => send(j.ws, { t: 'cierre', ganador: ganador ? ganador.idx : null, ans: s.r.ans, puntos: puntos(s) }));
  s.timer = setTimeout(() => nuevaRonda(s), 2000);
}

function finalizar(s, abandono) {
  if (s.estado === 'fin') return;
  s.estado = 'fin';
  clearTimeout(s.timer);
  const candidatos = abandono ? s.jugadores.filter(j => j.conectado) : s.jugadores;
  let ganador = null;
  if (candidatos.length === 1) ganador = candidatos[0];
  else if (candidatos.length > 1) {
    const mx = Math.max(...candidatos.map(j => j.puntos));
    const top = candidatos.filter(j => j.puntos === mx);
    if (top.length === 1) ganador = top[0];
  }
  const fecha = new Date().toISOString();
  registro.partidas.unshift({ fecha, sala: s.code, nivel: s.config.nivel, ops: s.config.ops, nombres: nombres(s), puntos: puntos(s), ganador: ganador ? ganador.nombre : null, ganadorIdx: ganador ? ganador.idx : null });
  registro.partidas = registro.partidas.slice(0, 500);
  s.jugadores.forEach(j => {
    const clave = claveDe(j.nombre);
    const perfil = registro.perfiles[clave] || (registro.perfiles[clave] = { clave, nombre: j.nombre, partidas: 0, victorias: 0, derrotas: 0, empates: 0, rondas: 0 });
    perfil.nombre = j.nombre;
    perfil.partidas++;
    perfil.rondas += j.puntos;
    if (ganador === null) perfil.empates = (perfil.empates || 0) + 1;
    else if (ganador === j) perfil.victorias++;
    else perfil.derrotas = (perfil.derrotas || 0) + 1;
  });
  guardar();
  s.revancha = new Set();
  s.jugadores.forEach(j => send(j.ws, { t: 'fin', ganador: ganador ? ganador.idx : null, nombres: nombres(s), puntos: puntos(s), abandono }));
}

function sinRespuestasPendientes(s) {
  return s.jugadores.filter(x => x.conectado && !s.r.bloq.has(x.idx)).length === 0;
}

function manejar(s, j, m) {
  if (m.t === 'config') {
    if (s.estado === 'espera' && s.host === j) {
      const ops = OPS.filter(o => Array.isArray(m.ops) && m.ops.includes(o));
      s.config.ops = ops.length ? ops : ['suma'];
      if (NIVELES[m.nivel]) s.config.nivel = m.nivel;
      if (m.modo === 'opcion' || m.modo === 'escribir') s.config.modo = m.modo;
      if (FORMATOS.includes(m.formato)) s.config.formato = m.formato;
      if ([10, 20, 30].includes(Number(m.rondas))) s.config.rondas = Number(m.rondas);
      const t = Math.round(+m.tiempo);
      if (!isNaN(t)) s.config.tiempo = Math.min(ajustes().tiempoMax, Math.max(ajustes().tiempoMin, t));
      difundirSala(s);
    }
    return;
  }
  if (m.t === 'start') {
    if (s.estado === 'espera' && s.host === j && s.jugadores.length >= 2) { difundirSala(s); iniciar(s); }
    return;
  }
  if (m.t === 'again') {
    if (s.estado !== 'fin' || s.jugadores.length < 2) return;
    const primera = s.revancha.size === 0;
    s.revancha.add(j.idx);
    if (primera) s.jugadores.filter(x => x !== j).forEach(x => send(x.ws, { t: 'invita', nombre: j.nombre }));
    if (s.revancha.size === s.jugadores.length) {
      s.revancha = new Set();
      iniciar(s);
    } else {
      s.jugadores.forEach(x => send(x.ws, { t: 'revancha', listos: s.revancha.size, yo: s.revancha.has(x.idx) }));
    }
    return;
  }
  if (m.t === 'resp' && s.estado === 'juego' && s.r && s.r.abierta && !s.r.bloq.has(j.idx)) {
    if (normR(m.val) === normR(s.r.ans)) return cerrarRonda(s, j);
    s.r.bloq.add(j.idx);
    send(j.ws, { t: 'fallo' });
    if (sinRespuestasPendientes(s)) cerrarRonda(s, null);
  }
}

const conexiones = new Map();
const retos = new Map();
const MAX_CONEXIONES = 25;
let idCx = 1;

function lobbyLista(exceptoId) {
  return [...conexiones.values()].filter(c => c.nombre && !c.j && c.id !== exceptoId).map(c => ({ id: c.id, nombre: c.nombre }));
}
function difundirLobby() {
  conexiones.forEach(c => { if (c.nombre && !c.j) send(c.ws, { t: 'lobby', lista: lobbyLista(c.id), total: conexiones.size }); });
}

function entrarSala(ctx, codigo, nombre) {
  const code = String(codigo || '').toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 12);
  if (!code) return send(ctx.ws, { t: 'err', msg: 'Escribe el código de la sala.' });
  let s = salas.get(code);
  if (!s) {
    s = { code, jugadores: [], estado: 'espera', host: null, revancha: new Set(), ronda: 0, r: null, timer: null,
      config: { ops: ['suma', 'resta', 'mult', 'div'], nivel: 'pr1', modo: 'opcion', tiempo: ajustes().tiempoDef, formato: 'cuentas', rondas: ajustes().rondas } };
    salas.set(code, s);
  }
  if (s.estado !== 'espera') return send(ctx.ws, { t: 'err', msg: 'Esa partida ya empezó. Usa otro código.' });
  if (s.jugadores.length >= 4) return send(ctx.ws, { t: 'err', msg: 'La sala está llena (máximo 4 jugadores).' });
  const j = { ws: ctx.ws, idx: s.jugadores.length, nombre, conectado: true, puntos: 0 };
  s.jugadores.push(j);
  if (!s.host) s.host = j;
  ctx.j = j; ctx.s = s;
  difundirSala(s);
  difundirLobby();
}

wss.on('connection', ws => {
  if (conexiones.size >= MAX_CONEXIONES) {
    send(ws, { t: 'err', msg: 'El servidor está lleno (máximo 25 personas conectadas). Intenta de nuevo en unos minutos.' });
    return ws.close();
  }
  const ctx = { ws, id: idCx++, nombre: '', s: null, j: null };
  conexiones.set(ctx.id, ctx);
  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    if (m.t === 'hola') {
      if (ctx.j) return;
      ctx.nombre = String(m.nombre || '').trim().slice(0, 16) || 'Jugador';
      send(ws, { t: 'listo', id: ctx.id, nombre: ctx.nombre });
      return difundirLobby();
    }
    if (m.t === 'join') {
      if (ctx.j) return;
      if (!ctx.nombre) ctx.nombre = String(m.nombre || '').trim().slice(0, 16) || 'Jugador';
      return entrarSala(ctx, m.sala, ctx.nombre);
    }
    if (m.t === 'retar') {
      if (ctx.j || !ctx.nombre) return;
      const objetivo = conexiones.get(Number(m.a));
      if (!objetivo || !objetivo.nombre || objetivo.j) return send(ws, { t: 'err', msg: 'Ese jugador ya no está disponible.' });
      const id = Math.random().toString(36).slice(2, 10);
      const timer = setTimeout(() => {
        if (retos.has(id)) { retos.delete(id); send(ws, { t: 'reto_expirado', nombre: objetivo.nombre }); }
      }, 30000);
      retos.set(id, { de: ctx, a: objetivo, timer });
      send(objetivo.ws, { t: 'reto', retoId: id, de: ctx.nombre });
      return send(ws, { t: 'reto_enviado', nombre: objetivo.nombre });
    }
    if (m.t === 'aceptar' || m.t === 'rechazar') {
      const r = retos.get(m.retoId);
      if (!r || r.a !== ctx) return;
      clearTimeout(r.timer);
      retos.delete(m.retoId);
      if (m.t === 'rechazar') return send(r.de.ws, { t: 'reto_rechazado', nombre: ctx.nombre });
      if (r.de.j || ctx.j) return;
      const code = 'RET' + Math.random().toString(36).slice(2, 6).toUpperCase().replace(/[^A-Z0-9]/g, 'X');
      entrarSala(r.de, code, r.de.nombre);
      entrarSala(ctx, code, ctx.nombre);
      return;
    }
    if (ctx.j && ctx.s) manejar(ctx.s, ctx.j, m);
  });
  ws.on('close', () => {
    conexiones.delete(ctx.id);
    retos.forEach((r, id) => {
      if (r.de === ctx || r.a === ctx) { clearTimeout(r.timer); retos.delete(id); }
    });
    const s = ctx.s, j = ctx.j;
    if (s && j) {
      j.conectado = false;
      if (s.estado === 'espera') {
        s.jugadores = s.jugadores.filter(x => x !== j);
        s.jugadores.forEach((x, i) => { x.idx = i; });
        if (s.host === j) s.host = s.jugadores[0] || null;
        if (s.jugadores.some(x => x.conectado)) difundirSala(s);
      } else if (s.estado === 'juego') {
        const conectados = s.jugadores.filter(x => x.conectado);
        s.jugadores.forEach(x => send(x.ws, { t: 'salio', nombre: j.nombre }));
        if (conectados.length < 2) finalizar(s, true);
        else if (s.r && s.r.abierta && sinRespuestasPendientes(s)) cerrarRonda(s, null);
      }
      if (!s.jugadores.some(x => x.conectado)) salas.delete(s.code);
    }
    difundirLobby();
  });
});

const salas = new Map();
server.listen(PORT, () => console.log(`Duelo Matemático en http://localhost:${PORT}`));
