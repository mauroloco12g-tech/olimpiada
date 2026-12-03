const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const DIR = __dirname;
const BANCO = JSON.parse(fs.readFileSync(path.join(DIR, 'preguntas.json'), 'utf8'));
const HTML = fs.readFileSync(path.join(DIR, 'index.html'));
const RANK_FILE = path.join(DIR, 'datos', 'ranking.json');
const TIEMPO = 15;
const PAUSA = 2500;
const NUMS = [5, 10, 20, 30];

let ranking = {};
try { ranking = JSON.parse(fs.readFileSync(RANK_FILE, 'utf8')); } catch (e) {}

function guardarRanking() {
  try {
    fs.mkdirSync(path.dirname(RANK_FILE), { recursive: true });
    fs.writeFileSync(RANK_FILE + '.tmp', JSON.stringify(ranking));
    fs.renameSync(RANK_FILE + '.tmp', RANK_FILE);
  } catch (e) { console.log('No pude guardar el ranking:', e.message); }
}

const salas = new Map();
let siguienteId = 1;

const limpiarNombre = n => String(n || '').replace(/[<>]/g, '').trim().slice(0, 16);
function mezclar(a) {
  const b = [...a];
  for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; }
  return b;
}
const rankingLista = () =>
  Object.values(ranking).sort((a, b) => b.victorias - a.victorias || b.aciertos - a.aciertos).slice(0, 100);

const server = http.createServer((req, res) => {
  const ruta = req.url.split('?')[0];
  const json = obj => { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
  if (ruta === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(HTML); }
  if (ruta === '/api/meta') return json({ bloques: BANCO.bloques, tiempo: TIEMPO, numeros: NUMS });
  if (ruta === '/api/ranking') return json(rankingLista());
  res.writeHead(404); res.end();
});

const wss = new WebSocketServer({ server });

function enviar(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }
function enviarJ(J, obj) { enviar(J.ws, obj); }

function difundirSala(code) {
  const s = salas.get(code); if (!s) return;
  const lista = [...s.jugadores.values()].map(j => ({ id: j.id, nombre: j.nombre, ocupado: !!j.partida, retoPendiente: !!j.reto }));
  for (const j of s.jugadores.values()) enviarJ(j, { t: 'sala', codigo: code, yo: j.id, jugadores: lista });
}

function salirSala(ws) {
  const code = ws.sala; if (!code) return;
  const s = salas.get(code); ws.sala = null; if (!s) return;
  const J = s.jugadores.get(ws.id); if (!J) return;
  if (J.partida) terminarPartida(J.partida, ws.id);
  s.jugadores.delete(ws.id);
  for (const o of s.jugadores.values()) if (o.reto && o.reto.de === ws.id) o.reto = null;
  if (s.jugadores.size === 0) salas.delete(code); else difundirSala(code);
}

function entrarSala(ws, codigo, nombre) {
  salirSala(ws);
  let code = String(codigo || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  if (!code) code = Math.random().toString(36).slice(2, 6).toUpperCase();
  let s = salas.get(code);
  if (!s) { s = { codigo: code, jugadores: new Map() }; salas.set(code, s); }
  if (s.jugadores.size >= 12) { enviar(ws, { t: 'error', msg: 'La sala está llena (máximo 12 jugadores).' }); return; }
  s.jugadores.set(ws.id, { id: ws.id, nombre, ws, partida: null, reto: null });
  ws.sala = code;
  enviar(ws, { t: 'entraste', codigo: code });
  difundirSala(code);
}

function retar(ws, m) {
  const s = salas.get(ws.sala); if (!s) return;
  const J = s.jugadores.get(ws.id), T = s.jugadores.get(Number(m.a));
  if (!J || !T || T.id === J.id) return;
  if (J.partida || T.partida) return enviar(ws, { t: 'error', msg: 'Ese jugador ya está en un reto.' });
  if (T.reto) return enviar(ws, { t: 'error', msg: 'Ese jugador ya tiene un reto pendiente.' });
  const n = NUMS.includes(Number(m.n)) ? Number(m.n) : 10;
  const b = Number(m.bloque);
  const bloque = b >= 0 && b < BANCO.bloques.length ? b : -1;
  T.reto = { de: J.id, n, bloque };
  enviarJ(T, { t: 'reto', de: J.id, nombre: J.nombre, n, bloque, bloqueNombre: bloque < 0 ? 'Todas las materias' : BANCO.bloques[bloque] });
  enviar(ws, { t: 'info', msg: `Reto enviado a ${T.nombre}.` });
  difundirSala(s.codigo);
}

function responderReto(ws, m) {
  const s = salas.get(ws.sala); if (!s) return;
  const T = s.jugadores.get(ws.id); if (!T || !T.reto) return;
  const r = T.reto; T.reto = null;
  const J = s.jugadores.get(r.de);
  if (!J || J.partida || T.partida) return difundirSala(s.codigo);
  if (!m.aceptar) { enviarJ(J, { t: 'info', msg: `${T.nombre} rechazó el reto.` }); return difundirSala(s.codigo); }
  iniciarPartida(s, J, T, r.n, r.bloque);
}

function iniciarPartida(s, A, B, n, bloque) {
  let pool = BANCO.preguntas.filter(p => bloque < 0 || p.b === bloque);
  pool = mezclar(pool).slice(0, Math.min(n, pool.length));
  const preg = pool.map(p => {
    const orden = mezclar([0, 1, 2, 3]);
    return { q: p.q, texto: p.texto || null, o: orden.map(k => p.o[k]), c: orden.indexOf(p.c) };
  });
  const M = {
    jugs: [A, B], preg, i: 0, total: preg.length, sala: s,
    aciertos: { [A.id]: 0, [B.id]: 0 }, tiempo: { [A.id]: 0, [B.id]: 0 },
    resp: {}, t0: 0, timer: null, resuelta: false, cerrada: false
  };
  A.partida = M; B.partida = M;
  const bloqueNombre = bloque < 0 ? 'Todas las materias' : BANCO.bloques[bloque];
  for (const J of M.jugs) enviarJ(J, { t: 'inicio', total: M.total, rivales: M.jugs.filter(x => x !== J).map(x => ({ id: x.id, nombre: x.nombre })), bloque: bloqueNombre, tiempo: TIEMPO });
  difundirSala(s.codigo);
  enviarPregunta(M);
}

const marcador = M => M.jugs.map(J => ({ id: J.id, nombre: J.nombre, aciertos: M.aciertos[J.id] }));

function enviarPregunta(M) {
  const p = M.preg[M.i];
  M.resp = {}; M.resuelta = false; M.t0 = Date.now();
  for (const J of M.jugs) enviarJ(J, { t: 'pregunta', i: M.i, total: M.total, q: p.q, texto: p.texto, o: p.o, tiempo: TIEMPO, marcador: marcador(M) });
  clearTimeout(M.timer);
  M.timer = setTimeout(() => resolver(M), TIEMPO * 1000 + 300);
}

function responder(ws, m) {
  const s = ws.sala && salas.get(ws.sala);
  const J = s && s.jugadores.get(ws.id);
  if (!J || !J.partida) return;
  const M = J.partida;
  if (M.resuelta || M.cerrada || M.resp[J.id] !== undefined) return;
  M.resp[J.id] = { r: Number(m.r), ms: Date.now() - M.t0 };
  if (M.jugs.every(x => M.resp[x.id] !== undefined)) resolver(M);
}

function resolver(M) {
  if (M.resuelta || M.cerrada) return;
  M.resuelta = true; clearTimeout(M.timer);
  const p = M.preg[M.i];
  for (const J of M.jugs) {
    const rr = M.resp[J.id];
    if (rr && rr.r === p.c) M.aciertos[J.id]++;
    M.tiempo[J.id] += rr ? rr.ms / 1000 : TIEMPO;
  }
  for (const J of M.jugs) {
    const rr = M.resp[J.id];
    enviarJ(J, { t: 'revela', i: M.i, correcta: p.c, textoCorrecta: p.o[p.c], tuya: rr ? rr.r : -1, ok: !!rr && rr.r === p.c, marcador: marcador(M) });
  }
  M.i++;
  setTimeout(() => {
    if (M.cerrada) return;
    if (M.i < M.total) enviarPregunta(M); else terminarPartida(M, null);
  }, PAUSA);
}

function terminarPartida(M, abandonoId) {
  if (M.cerrada) return;
  M.cerrada = true; clearTimeout(M.timer);
  const res = M.jugs.map(J => ({ id: J.id, nombre: J.nombre, aciertos: M.aciertos[J.id], tiempo: Math.round(M.tiempo[J.id]) }));
  let ganadorId = null;
  if (abandonoId !== null) {
    const rival = M.jugs.find(x => x.id !== abandonoId);
    ganadorId = rival ? rival.id : null;
  } else {
    const [r1, r2] = res;
    if (r1.aciertos !== r2.aciertos) ganadorId = r1.aciertos > r2.aciertos ? r1.id : r2.id;
    else if (r1.tiempo !== r2.tiempo) ganadorId = r1.tiempo < r2.tiempo ? r1.id : r2.id;
  }
  for (const r of res) {
    const clave = r.nombre.toLowerCase();
    const rec = ranking[clave] || { nombre: r.nombre, partidas: 0, victorias: 0, derrotas: 0, empates: 0, aciertos: 0, preguntas: 0 };
    rec.nombre = r.nombre;
    rec.partidas++;
    rec.aciertos += r.aciertos;
    rec.preguntas += M.total;
    if (ganadorId === null) rec.empates++;
    else if (ganadorId === r.id) rec.victorias++;
    else rec.derrotas++;
    ranking[clave] = rec;
  }
  guardarRanking();
  for (const J of M.jugs) {
    J.partida = null;
    enviarJ(J, { t: 'fin', resultados: res, ganadorId, abandono: abandonoId !== null, yo: J.id, preguntas: M.total });
  }
  difundirSala(M.sala.codigo);
}

wss.on('connection', ws => {
  ws.id = siguienteId++;
  ws.sala = null;
  ws.on('message', raw => {
    let m; try { m = JSON.parse(String(raw)); } catch (e) { return; }
    if (m.t === 'entrar') {
      const nombre = limpiarNombre(m.nombre);
      if (!nombre) return enviar(ws, { t: 'error', msg: 'Escribe un nombre.' });
      entrarSala(ws, m.sala, nombre);
    } else if (m.t === 'salir') { salirSala(ws); enviar(ws, { t: 'salio' }); }
    else if (m.t === 'retar') retar(ws, m);
    else if (m.t === 'responderReto') responderReto(ws, m);
    else if (m.t === 'resp') responder(ws, m);
  });
  ws.on('close', () => salirSala(ws));
});

server.listen(PORT, () => console.log('Retos del conocimiento en http://localhost:' + PORT));
