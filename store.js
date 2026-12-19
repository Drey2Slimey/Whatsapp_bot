import fs from 'fs';

fs.mkdirSync('./data', { recursive: true });
const FILE = './data/store.json';

const base = { afk: false, training: false, workGroups: true, workDms: true, welcomed: false, chats: {}, session: null };
let db = base;
try {
  db = { ...base, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) };
} catch {}

let timer;
const save = () => {
  clearTimeout(timer);
  timer = setTimeout(() => fs.writeFileSync(FILE, JSON.stringify(db)), 800);
};

export const get = () => db;
export const set = (k, v) => {
  db[k] = v;
  save();
};

const chat = (jid) => (db.chats[jid] ??= { pairs: [], delays: [], pending: [], recent: [], lastOut: null });
const cap = (a, n) => {
  while (a.length > n) a.shift();
};
const med = (a) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] : null);

// ---- training sessions ----
export function startSession() {
  db.session = { start: Date.now(), items: [] };
  save();
}
export function endSession() {
  const s = db.session;
  db.session = null;
  save();
  return s;
}

// Someone else sent a message in this chat
export function recordIn(jid, sender, text, ts, group = false) {
  const c = chat(jid);
  if (!group && sender) c.name = sender;
  c.pending.push({ s: sender, t: text, ts });
  cap(c.pending, 8);
  c.recent.push({ s: sender, t: text });
  cap(c.recent, 12);
  save();
}

// The bot itself replied (never used as training data)
export function recordBot(jid, text) {
  const c = chat(jid);
  c.pending = [];
  c.lastOut = null;
  c.recent.push({ s: 'me', t: text });
  cap(c.recent, 12);
  save();
}

// The owner typed this manually. Learn from it if training is on.
export function recordOut(jid, text, ts) {
  const c = chat(jid);
  c.recent.push({ s: 'me', t: text });
  cap(c.recent, 12);

  if (db.training) {
    let delay = null;
    let burst = false;

    if (c.pending.length) {
      // a reply to something: learn the pair and the reply delay
      const last = c.pending[c.pending.length - 1];
      delay = ts - last.ts;
      if (delay > 0) {
        c.delays.push(delay);
        cap(c.delays, 100);
      } else delay = null;
      c.pairs.push({ ctx: c.pending.map((p) => `${p.s}: ${p.t}`).join('\n'), reply: text, ts });
    } else if (c.lastOut && ts - c.lastOut < 20000 && c.pairs.length) {
      burst = true; // follow-up message in a burst
      c.pairs[c.pairs.length - 1].reply += ' || ' + text;
    } else {
      c.pairs.push({ ctx: '', reply: text, ts }); // unprompted text
    }
    cap(c.pairs, 300);

    if (db.session) db.session.items.push({ jid, t: text, d: delay, b: burst, ts });
  }

  c.pending = [];
  c.lastOut = ts;
  save();
}

export function stats(jid) {
  const c = chat(jid);
  const all = Object.values(db.chats).flatMap((x) => x.delays);
  return { delay: med(c.delays) ?? med(all) ?? 8000 };
}

export function examples(jid) {
  const c = chat(jid);
  const own = c.pairs.slice(-40);
  let other = [];
  if (own.length < 15) {
    other = Object.entries(db.chats)
      .filter(([j]) => j !== jid)
      .flatMap(([, x]) => x.pairs.slice(-10))
      .sort((a, b) => b.ts - a.ts)
      .slice(0, 30);
  }
  return { own, other, recent: c.recent.slice(-10) };
}

export function counts() {
  const list = Object.values(db.chats);
  return {
    pairs: list.reduce((n, c) => n + c.pairs.length, 0),
    chats: list.filter((c) => c.pairs.length).length,
  };
}

// ---- analysis of one training session ----
export function analyze(items) {
  const n = items.length;
  if (!n) return null;

  const pct = (x) => x / n;
  const lens = items.map((i) => i.t.length);
  const words = items.flatMap((i) => i.t.toLowerCase().match(/[\p{L}\p{N}']+/gu) || []);

  const top = (arr, min, k) => {
    const f = new Map();
    for (const w of arr) f.set(w, (f.get(w) || 0) + 1);
    return [...f.entries()].filter(([, c]) => c >= min).sort((a, b) => b[1] - a[1]).slice(0, k);
  };

  const emojis = items.flatMap((i) => i.t.match(/\p{Extended_Pictographic}/gu) || []);
  const letterStart = items.filter((i) => /^\p{L}/u.test(i.t));
  const delays = items.filter((i) => i.d != null).map((i) => i.d);

  const per = new Map();
  for (const i of items) {
    const p = per.get(i.jid) || { jid: i.jid, n: 0, len: 0 };
    p.n++;
    p.len += i.t.length;
    per.set(i.jid, p);
  }
  const topChats = [...per.values()]
    .sort((a, b) => b.n - a.n)
    .slice(0, 5)
    .map((p) => ({ jid: p.jid, n: p.n, avg: Math.round(p.len / p.n) }));

  return {
    n,
    chats: per.size,
    groups: [...per.keys()].filter((j) => j.endsWith('@g.us')).length,
    avgLen: Math.round(lens.reduce((a, b) => a + b, 0) / n),
    medLen: med(lens),
    avgWords: Math.round((words.length / n) * 10) / 10,
    lowerPct: letterStart.length ? letterStart.filter((i) => /^\p{Ll}/u.test(i.t)).length / letterStart.length : 0,
    punctPct: pct(items.filter((i) => /[.!?]$/.test(i.t)).length),
    emojiPct: pct(items.filter((i) => /\p{Extended_Pictographic}/u.test(i.t)).length),
    burstPct: pct(items.filter((i) => i.b).length),
    medDelay: med(delays),
    topWords: top(words, 3, 8),
    topEmojis: top(emojis, 2, 5),
    topChats,
  };
}
