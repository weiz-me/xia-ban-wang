// 瞎掰王 —— 大家都用手机加入，每人自己选当猜者还是演员。演员里只有一个知道真实意思，其他人瞎掰。
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const WORDS = require('./words');

const PORT = process.env.PORT || 3100;
const PUB = path.join(__dirname, 'public');
const MAX_PLAYERS = 16;
const CANDIDATES = 8; // 每轮候选词数量
const MAX_CANDIDATES = 12; // 提名后最多几个

const G = {
  players: [], // {id, name, score, pref: 'guess' | 'act'}
  hostId: null,
  phase: 'lobby', // lobby | choose | explain | reveal
  roundNo: 0,
  round: null,
  used: new Set(),
  settings: {
    level: 1, // 0 混合 · 1 简单 · 2 中等 · 3 困难
    kind: 'all', // all 全部 · short 短的 · long 长的 · 其余见 words.js 的标签
    pickMode: 'choose', // choose 大家投票选词 · random 随机
  },
};

const clients = new Set();
const online = new Map();
const byId = (id) => G.players.find((p) => p.id === id);
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

// 从当前难度里抽 k 个没玩过的词（都玩过后重新开始）。exclude: 不要的词；只有真正选中的词才记为玩过
const KINDS = ['all', 'short', 'long', 's', 'a', 'o', 'p', 'd', 'f', 'b', 't', 'g', 'x', 'j'];
const len = (w) => [...w.word].length;
function matchKind(w, kind) {
  if (kind === 'all') return true;
  if (kind === 'short') return len(w) <= 2;
  if (kind === 'long') return len(w) >= 4;
  return w.tags.includes(kind);
}
// 当前设置下的词池；组合太少时先放宽难度，再放宽类型
function poolIdx() {
  const { level, kind } = G.settings;
  const pick = (lv, kd) => WORDS.map((w, i) => i).filter((i) => (!lv || WORDS[i].level === lv) && matchKind(WORDS[i], kd));
  let p = pick(level, kind);
  if (p.length >= CANDIDATES) return { idx: p, note: '' };
  p = pick(0, kind);
  if (p.length >= CANDIDATES) return { idx: p, note: '这个难度里这类词不多，混入了其他难度' };
  return { idx: pick(level, 'all'), note: '这类词太少，改用这个难度的全部词' };
}
function drawWords(k, exclude = []) {
  const pool = poolIdx().idx.filter((i) => !exclude.includes(WORDS[i].word));
  let fresh = pool.filter((i) => !G.used.has(i));
  if (fresh.length < k) { for (const i of pool) G.used.delete(i); fresh = pool.slice(); }
  return shuffle(fresh).slice(0, k).map((i) => WORDS[i]);
}
const markUsed = (w) => G.used.add(WORDS.indexOf(w));

function startRound() {
  const guesserIds = G.players.filter((p) => p.pref === 'guess').map((p) => p.id);
  const actorIds = G.players.filter((p) => p.pref !== 'guess').map((p) => p.id);
  if (!guesserIds.length) throw new Error('还没有人选当猜者');
  if (actorIds.length < 2) throw new Error('至少要 2 个演员（1 真 1 假）');
  G.roundNo++;
  G.round = {
    guesserIds, actorIds,
    truthId: actorIds[Math.floor(Math.random() * actorIds.length)],
    card: null, candidates: null, wordVotes: {}, votes: {}, gained: {},
  };
  newWord();
}

function newWord() {
  const r = G.round;
  r.votes = {}; r.wordVotes = {};
  if (G.settings.pickMode === 'choose') { r.candidates = drawWords(CANDIDATES, r.card ? [r.card.word] : []); r.card = null; G.phase = 'choose'; }
  else { r.card = drawWords(1, r.card ? [r.card.word] : [])[0]; markUsed(r.card); r.candidates = null; G.phase = 'explain'; }
}

function resolve() {
  const r = G.round;
  const add = (id, n) => { const p = byId(id); if (p) { p.score += n; r.gained[id] = (r.gained[id] || 0) + n; } };
  for (const gid of r.guesserIds) {
    const t = r.votes[gid];
    if (!t) continue;
    if (t === r.truthId) { add(gid, 1); add(r.truthId, 1); } else add(t, 1);
  }
  G.phase = 'reveal';
}

// 选词投票：所有在线的本轮玩家都投了就自动定词
function wordVoters() {
  const r = G.round;
  return [...r.guesserIds, ...r.actorIds].filter((id) => byId(id) && (online.get(id) || 0) > 0);
}
function maybeFinishWordVote() {
  const r = G.round;
  const voters = wordVoters();
  if (voters.length && voters.every((id) => r.wordVotes[id])) finishWordVote();
}
function finishWordVote() {
  const r = G.round;
  const tally = r.candidates.map((w) => Object.values(r.wordVotes).filter((x) => x === w.word).length);
  const max = Math.max(...tally);
  const top = r.candidates.filter((w, i) => tally[i] === max);
  r.card = top[Math.floor(Math.random() * top.length)];
  markUsed(r.card);
  r.candidates = null; r.wordVotes = {};
  G.phase = 'explain';
}

function view(id) {
  const me = byId(id);
  const r = G.round;
  const v = {
    phase: G.phase,
    roundNo: G.roundNo,
    me: me ? { id: me.id, name: me.name, isHost: me.id === G.hostId } : null,
    players: G.players.map((p) => ({ id: p.id, name: p.name, score: p.score, pref: p.pref, online: (online.get(p.id) || 0) > 0, isHost: p.id === G.hostId })),
    settings: G.settings,
    maxPlayers: MAX_PLAYERS,
  };
  if (r) {
    const role = !me ? null : r.guesserIds.includes(me.id) ? 'guesser' : me.id === r.truthId ? 'truth' : r.actorIds.includes(me.id) ? 'bluff' : 'watch';
    v.myRole = role;
    v.round = { guesserIds: r.guesserIds, actorIds: r.actorIds, votedIds: Object.keys(r.votes) };
    if (r.card) Object.assign(v.round, { word: r.card.word, hint: r.card.hint || '', level: r.card.level });
    if (G.phase === 'choose') {
      v.round.candidates = r.candidates.map((w) => ({ word: w.word, hint: w.hint || '', level: w.level,
        voters: Object.keys(r.wordVotes).filter((pid) => r.wordVotes[pid] === w.word) }));
      v.round.myWordVote = me ? r.wordVotes[me.id] || null : null;
      v.round.wordVoterIds = wordVoters();
      const pi = poolIdx();
      v.round.library = pi.idx.map((i) => ({ word: WORDS[i].word, level: WORDS[i].level, used: G.used.has(i) }));
      v.round.poolNote = pi.note;
    }
    if (role === 'truth' && r.card) v.round.def = r.card.def;
    if (role === 'guesser') v.round.myVote = r.votes[me.id] || null;
    if (G.phase === 'reveal') Object.assign(v.round, { def: r.card.def, truthId: r.truthId, votes: r.votes, gained: r.gained });
  }
  return v;
}

function send(c) { c.res.write(`data: ${JSON.stringify(view(c.id))}\n\n`); }
function broadcast() { for (const c of clients) send(c); }

function action(p, b) {
  const isHost = p.id === G.hostId;
  const r = G.round;
  const isGuesser = r && r.guesserIds.includes(p.id);
  const host = () => { if (!isHost) throw new Error('只有房主能操作'); };
  switch (b.type) {
    case 'start':
      host();
      if (G.phase !== 'lobby') throw new Error('已经开始了');
      startRound();
      break;
    case 'wordVote': {
      if (G.phase !== 'choose') throw new Error('现在不能投词');
      if (!r.guesserIds.includes(p.id) && !r.actorIds.includes(p.id)) throw new Error('你这一轮没上场');
      const w = r.candidates[b.index];
      if (!w) throw new Error('没有这个词');
      r.wordVotes[p.id] = w.word;
      maybeFinishWordVote();
      break;
    }
    case 'endWordVote':
      host();
      if (G.phase !== 'choose') throw new Error('现在不在选词');
      finishWordVote();
      break;
    case 'rerollOne': {
      if (G.phase !== 'choose') throw new Error('现在不能换');
      const i = b.index;
      if (!r.candidates[i]) throw new Error('没有这个词');
      const [w] = drawWords(1, r.candidates.map((c) => c.word));
      if (!w) throw new Error('这个难度没有更多词了');
      const old = r.candidates[i].word;
      for (const pid of Object.keys(r.wordVotes)) if (r.wordVotes[pid] === old) delete r.wordVotes[pid];
      r.candidates[i] = w;
      break;
    }
    case 'nominate': { // 从词库提名一个词并投给它
      if (G.phase !== 'choose') throw new Error('现在不能选词');
      if (!r.guesserIds.includes(p.id) && !r.actorIds.includes(p.id)) throw new Error('你这一轮没上场');
      const w = WORDS.find((x) => x.word === b.word);
      if (!w) throw new Error('词库里没有这个词');
      if (!r.candidates.some((c) => c.word === w.word)) {
        if (r.candidates.length >= MAX_CANDIDATES) throw new Error(`候选词最多 ${MAX_CANDIDATES} 个，先投现有的吧`);
        r.candidates.push(w);
      }
      r.wordVotes[p.id] = w.word;
      maybeFinishWordVote();
      break;
    }
    case 'reroll':
      if (G.phase !== 'choose') throw new Error('现在不能换');
      r.candidates = drawWords(CANDIDATES, r.candidates.map((c) => c.word));
      r.wordVotes = {};
      break;
    case 'swap':
      if (G.phase !== 'explain') throw new Error('现在不能换词');
      newWord();
      break;
    case 'vote':
      if (G.phase !== 'explain' || !isGuesser) throw new Error('现在不是你猜');
      if (!r.actorIds.includes(b.targetId)) throw new Error('只能选演的人');
      r.votes[p.id] = b.targetId;
      if (r.guesserIds.every((gid) => r.votes[gid] || !byId(gid))) resolve();
      break;
    case 'reveal':
      host();
      if (G.phase !== 'explain') throw new Error('现在不能揭晓');
      resolve();
      break;
    case 'next':
      if (G.phase !== 'reveal') throw new Error('本轮还没结束');
      startRound();
      break;
    case 'lobby':
      host();
      G.phase = 'lobby'; G.round = null;
      break;
    case 'resetScores':
      host();
      for (const q of G.players) q.score = 0;
      G.phase = 'lobby'; G.round = null; G.roundNo = 0;
      break;
    case 'settings': {
      host();
      const s = G.settings;
      if (b.level !== undefined) { if (![0, 1, 2, 3].includes(b.level)) throw new Error('难度不对'); s.level = b.level; }
      if (b.kind !== undefined) { if (!KINDS.includes(b.kind)) throw new Error('类型不对'); s.kind = b.kind; }
      if (b.pickMode !== undefined) { if (!['choose', 'random'].includes(b.pickMode)) throw new Error('选词方式不对'); s.pickMode = b.pickMode; }
      break;
    }
    case 'pref':
      if (!['guess', 'act'].includes(b.pref)) throw new Error('只能选猜者或演员');
      if (G.phase === 'choose' || G.phase === 'explain') throw new Error('这一轮结束后才能换角色');
      p.pref = b.pref;
      break;
    case 'kick':
      host();
      if (G.phase !== 'lobby') throw new Error('请先回到大厅再移除');
      G.players = G.players.filter((q) => q.id !== b.targetId);
      break;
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
        if (c.id) { online.set(c.id, (online.get(c.id) || 1) - 1); if (G.phase === 'choose') maybeFinishWordVote(); broadcast(); }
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
      const p = { id: crypto.randomUUID(), name, score: 0, pref: G.players.some((q) => q.pref === 'guess') ? 'act' : 'guess' };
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
