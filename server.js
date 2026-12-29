// 瞎掰王 —— 大家都用手机加入。每轮一人当猜者，其余人里只有一个人知道词的真实意思，其他人瞎掰。
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const WORDS = require('./words');

const PORT = process.env.PORT || 3100;
const PUB = path.join(__dirname, 'public');
const MAX_PLAYERS = 12;

const G = {
  players: [], // {id, name, score}
  hostId: null,
  phase: 'lobby', // lobby | explain | reveal
  roundNo: 0,
  guesserIdx: -1,
  round: null, // {guesserId, truthId, card, pickId, gained: {id: pts}}
  used: new Set(),
  level: 1, // 0 混合 · 1 简单 · 2 中等 · 3 困难
  history: [],
};

const clients = new Set();
const online = new Map();
const byId = (id) => G.players.find((p) => p.id === id);

function drawCard() {
  const pool = WORDS.map((w, i) => i).filter((i) => !G.level || WORDS[i].level === G.level);
  let fresh = pool.filter((i) => !G.used.has(i));
  if (!fresh.length) { for (const i of pool) G.used.delete(i); fresh = pool; }
  const i = fresh[Math.floor(Math.random() * fresh.length)];
  G.used.add(i);
  return WORDS[i];
}

function startRound() {
  if (G.players.length < 3) throw new Error('至少需要 3 个人');
  G.guesserIdx = (G.guesserIdx + 1) % G.players.length;
  const guesser = G.players[G.guesserIdx];
  const others = G.players.filter((p) => p.id !== guesser.id);
  const truth = others[Math.floor(Math.random() * others.length)];
  G.roundNo++;
  G.phase = 'explain';
  G.round = { guesserId: guesser.id, truthId: truth.id, card: drawCard(), pickId: null, gained: {}, ids: G.players.map((p) => p.id) };
}

function pick(targetId) {
  const r = G.round;
  const target = byId(targetId);
  if (!target || targetId === r.guesserId || !r.ids.includes(targetId)) throw new Error('选错人了');
  r.pickId = targetId;
  const add = (id, n) => { const p = byId(id); if (p) { p.score += n; r.gained[id] = (r.gained[id] || 0) + n; } };
  if (targetId === r.truthId) { add(r.guesserId, 1); add(r.truthId, 1); }
  else add(targetId, 1);
  G.phase = 'reveal';
  G.history.unshift({ roundNo: G.roundNo, word: r.card.word, correct: targetId === r.truthId });
}

function view(id) {
  const me = byId(id);
  const r = G.round;
  const v = {
    phase: G.phase,
    roundNo: G.roundNo,
    me: me ? { id: me.id, name: me.name, isHost: me.id === G.hostId } : null,
    players: G.players.map((p) => ({ id: p.id, name: p.name, score: p.score, online: (online.get(p.id) || 0) > 0, isHost: p.id === G.hostId })),
    minPlayers: 3,
    level: G.level,
  };
  if (r) {
    v.round = { guesserId: r.guesserId, ids: r.ids, word: r.card.word, hint: r.card.hint || '', level: r.card.level };
    if (me && r.ids.includes(me.id)) {
      v.myRole = me.id === r.guesserId ? 'guesser' : me.id === r.truthId ? 'truth' : 'bluff';
      if (v.myRole === 'truth') v.round.def = r.card.def;
    }
    if (G.phase === 'reveal') Object.assign(v.round, { def: r.card.def, truthId: r.truthId, pickId: r.pickId, gained: r.gained });
  }
  return v;
}

function send(c) { c.res.write(`data: ${JSON.stringify(view(c.id))}\n\n`); }
function broadcast() { for (const c of clients) send(c); }

function action(p, b) {
  const isHost = p.id === G.hostId;
  switch (b.type) {
    case 'start':
      if (!isHost) throw new Error('只有房主能开始');
      if (G.phase !== 'lobby') throw new Error('已经开始了');
      startRound();
      break;
    case 'pick':
      if (G.phase !== 'explain' || p.id !== G.round.guesserId) throw new Error('现在不是你猜');
      pick(b.targetId);
      break;
    case 'swap': // 换一个词（重新随机知情者）
      if (G.phase !== 'explain' || (p.id !== G.round.guesserId && !isHost)) throw new Error('只有猜者或房主能换词');
      G.guesserIdx--; G.roundNo--;
      startRound();
      break;
    case 'next':
      if (G.phase !== 'reveal') throw new Error('本轮还没结束');
      startRound();
      break;
    case 'lobby':
      if (!isHost) throw new Error('只有房主能操作');
      G.phase = 'lobby'; G.round = null;
      break;
    case 'resetScores':
      if (!isHost) throw new Error('只有房主能操作');
      for (const q of G.players) q.score = 0;
      G.phase = 'lobby'; G.round = null; G.roundNo = 0; G.guesserIdx = -1; G.history = [];
      break;
    case 'level':
      if (!isHost) throw new Error('只有房主能选难度');
      if (![0, 1, 2, 3].includes(b.level)) throw new Error('难度不对');
      G.level = b.level;
      break;
    case 'kick': {
      if (!isHost) throw new Error('只有房主能踢人');
      if (G.phase !== 'lobby') throw new Error('请先回到大厅再踢人');
      G.players = G.players.filter((q) => q.id !== b.targetId);
      break;
    }
    default:
      throw new Error('未知操作');
  }
}

function removePlayer(id) {
  if (G.phase !== 'lobby') throw new Error('游戏进行中不能离开，请让房主先回大厅');
  G.players = G.players.filter((p) => p.id !== id);
  if (G.hostId === id) G.hostId = G.players[0]?.id || null;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let d = '';
    req.on('data', (c) => { d += c; if (d.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch (e) { reject(e); } });
  });
}
function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}
function lanUrls() {
  return Object.values(os.networkInterfaces()).flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => `http://${i.address}:${PORT}`);
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && url.pathname === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const c = { res, id: url.searchParams.get('id') };
      clients.add(c);
      if (c.id) online.set(c.id, (online.get(c.id) || 0) + 1);
      broadcast();
      req.on('close', () => {
        clients.delete(c);
        if (c.id) { online.set(c.id, (online.get(c.id) || 1) - 1); broadcast(); }
      });
      return;
    }
    if (url.pathname === '/healthz') return json(res, 200, { ok: true });

    if (req.method === 'POST' && url.pathname === '/api/join') {
      const b = await readBody(req);
      if (b.id && byId(b.id)) return json(res, 200, { id: b.id });
      const name = String(b.name || '').trim().slice(0, 10);
      if (!name) return json(res, 400, { error: '请输入名字' });
      if (G.players.length >= MAX_PLAYERS) return json(res, 400, { error: '人数已满' });
      if (G.players.some((p) => p.name === name)) return json(res, 400, { error: '这个名字已被使用' });
      const p = { id: crypto.randomUUID(), name, score: 0 };
      G.players.push(p); // 中途加入也可以，下一轮开始参与
      if (!G.hostId) G.hostId = p.id;
      broadcast();
      return json(res, 200, { id: p.id });
    }
    if (req.method === 'POST' && url.pathname === '/api/leave') {
      const b = await readBody(req);
      removePlayer(b.id);
      broadcast();
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/action') {
      const b = await readBody(req);
      const p = byId(b.id);
      if (!p) return json(res, 400, { error: '找不到玩家，请重新加入' });
      action(p, b);
      broadcast();
      return json(res, 200, { ok: true });
    }
    if (req.method === 'GET') {
      const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      const fp = path.join(PUB, path.normalize(file));
      if (!fp.startsWith(PUB) || !fs.existsSync(fp)) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'content-type': MIME[path.extname(fp)] || 'application/octet-stream', 'cache-control': 'no-store' });
      return fs.createReadStream(fp).pipe(res);
    }
    res.writeHead(404); res.end();
  } catch (e) {
    json(res, 400, { error: e.message || String(e) });
  }
});

setInterval(() => { for (const c of clients) c.res.write(': ping\n\n'); }, 20000);

server.listen(PORT, '0.0.0.0', () => {
  console.log('\n🎭 瞎掰王服务器已启动\n');
  console.log(`  本机:     http://localhost:${PORT}`);
  for (const u of lanUrls()) console.log(`  手机加入: ${u}`);
  console.log('\n  手机和电脑连同一个 WiFi，按 Ctrl+C 结束\n');
});
