import * as store from './store.js';

const PROVIDER = (process.env.AI_PROVIDER || (process.env.AGNES_API_KEY ? 'agnes' : 'groq')).toLowerCase();
const CONFIG = {
  agnes: {
    base: process.env.AGNES_BASE_URL || (process.env.AI_BASE_URL?.includes('agnes-ai.com') ? process.env.AI_BASE_URL : 'https://apihub.agnes-ai.com/v1'),
    model: process.env.AGNES_MODEL || 'agnes-2.5-flash',
    key: process.env.AGNES_API_KEY,
  },
  groq: {
    base: process.env.GROQ_BASE_URL || process.env.AI_BASE_URL || 'https://api.groq.com/openai/v1',
    model: process.env.GROQ_MODEL || process.env.AI_MODEL || 'openai/gpt-oss-120b',
    key: process.env.GROQ_API_KEY || process.env.AI_API_KEY,
  },
};
const ACTIVE = CONFIG[PROVIDER] || CONFIG.groq;
const BASE = ACTIVE.base.replace(/\/$/, '');
const MODEL = ACTIVE.model;
const KEY = ACTIVE.key;
const MIN_SAMPLES = Number(process.env.MIN_SAMPLES || 10);
const TPM_LIMIT = Math.max(0, Number(process.env.AI_TPM_LIMIT ?? (PROVIDER === 'groq' ? 8000 : 0)));
const RPM_LIMIT = Math.max(0, Number(process.env.AI_RPM_LIMIT ?? (PROVIDER === 'agnes' ? 20 : 0)));
const PROMPT_BUDGET = Math.max(1000, Math.min(Number(process.env.AI_PROMPT_TOKEN_BUDGET || 5200), TPM_LIMIT > 0 ? TPM_LIMIT - 800 : 20000));
const MAX_OUTPUT = Math.max(64, Math.min(Number(process.env.AI_MAX_OUTPUT_TOKENS || 300), 1000));
const MAX_RETRIES = Math.max(0, Math.min(Number(process.env.AI_MAX_RETRIES || 2), 3));
const REQUEST_TIMEOUT_MS = Math.max(5000, Number(process.env.AI_TIMEOUT_MS || 35000));

const SYSTEM = `You are writing a WhatsApp reply as the account owner, who is away right now. You are not an assistant.
Write EXACTLY the way the owner writes in the examples: message length, casing, punctuation, slang, spelling habits, language and code-switching, emoji use, abbreviations, and how the owner talks to this specific person or group.
Rules:
- The examples are your only source of style and facts. Never invent plans, facts, promises, availability, opinions or personal details that are not visible in the examples or the conversation.
- Never say you are a bot or an AI. Never use assistant phrases like "How can I help".
- If a good reply needs information you do not have, or the message needs the owner personally (money, anything serious or sensitive, links, media, decisions), output exactly [SKIP].
- If the owner usually sends several short messages in a row, separate them with ||
- Output only the reply text, nothing else.`;

const fmt = (p) => (p.ctx ? `[them] ${p.ctx}\n[me] ${p.reply}` : `[me, unprompted] ${p.reply}`);

// A deliberately conservative estimate: ASCII text is budgeted at ~3 chars/token;
// non-ASCII characters are budgeted more heavily to account for emoji and CJK text.
function estimateTokens(value) {
  const s = String(value ?? '');
  let ascii = 0;
  let nonAscii = 0;
  for (const ch of s) {
    if (ch.codePointAt(0) <= 0x7f) ascii++;
    else nonAscii++;
  }
  return Math.ceil(ascii / 3 + nonAscii / 1.15) + 8;
}

// Process-wide rolling quota guard. Agnes documents RPM but not a universal TPM;
// Groq's default TPM cap is guarded locally. It cannot see other apps sharing the key.
const reservations = [];
let limiterTail = Promise.resolve();
async function reserveTokens(amount) {
  const task = limiterTail.then(async () => {
    while (true) {
      const now = Date.now();
      while (reservations.length && now - reservations[0].at >= 60000) reservations.shift();
      const used = reservations.reduce((sum, item) => sum + item.tokens, 0);
      const withinTpm = TPM_LIMIT <= 0 || used + amount <= TPM_LIMIT;
      const withinRpm = RPM_LIMIT <= 0 || reservations.length < RPM_LIMIT;
      if (withinTpm && withinRpm) {
        const reservation = { at: Date.now(), tokens: amount };
        reservations.push(reservation);
        return reservation;
      }
      const wait = Math.max(250, 60000 - (Date.now() - reservations[0].at) + 100);
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  });
  limiterTail = task.catch(() => {});
  return task;
}

function releaseTokens(reservation) {
  const index = reservations.indexOf(reservation);
  if (index !== -1) reservations.splice(index, 1);
}

function clipped(value, maxChars) {
  const s = String(value ?? '').trim();
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(0, maxChars - 16))} …[trimmed]`;
}

function buildPrompt({ group, incoming, own, other, recent }, budget) {
  const safeIncoming = incoming.slice(-8).map((i) => ({
    sender: clipped(i.sender || 'them', 80),
    text: clipped(i.text, 1400),
  }));
  let recentLines = recent.slice(-8).map((r) => `${r.s === 'me' ? 'Me' : clipped(r.s, 50)}: ${clipped(r.t, 500)}`);
  let liveIncoming = safeIncoming;
  const header = `Chat type: ${group ? 'group' : 'private chat'}`;
  const makeLive = () => `${header}\n\nRecent conversation (latest last):\n${recentLines.join('\n') || '(none)'}\n\nReply to this:\n${liveIncoming.map((i) => `${i.sender}: ${i.text}`).join('\n')}`;

  // Guarantee space for the current message before spending tokens on training examples.
  let prompt = makeLive();
  while (estimateTokens(prompt) > budget && recentLines.length > 1) {
    recentLines.shift();
    prompt = makeLive();
  }
  if (estimateTokens(prompt) > budget && liveIncoming.length > 1) {
    liveIncoming = liveIncoming.slice(-1);
    prompt = makeLive();
  }
  if (estimateTokens(prompt) > budget) {
    const latest = liveIncoming[liveIncoming.length - 1] || { sender: 'them', text: '' };
    let text = latest.text;
    let low = 0;
    let high = text.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      liveIncoming = [{ ...latest, text: text.slice(0, mid) + (mid < text.length ? ' …[trimmed]' : '') }];
      if (estimateTokens(makeLive()) <= budget) low = mid;
      else high = mid - 1;
    }
    liveIncoming = [{ ...latest, text: text.slice(0, low) + (low < text.length ? ' …[trimmed]' : '') }];
    prompt = makeLive();
  }

  const append = (heading, samples, perSampleCap, maxCount) => {
    let accepted = [];
    for (const sample of samples) {
      if (accepted.length >= maxCount) break;
      const line = clipped(fmt(sample), perSampleCap);
      const candidateEntries = [...accepted, line];
      const candidate = `${prompt}\n\n${heading}:\n${candidateEntries.join('\n---\n')}`;
      if (estimateTokens(candidate) <= budget) accepted = candidateEntries;
    }
    if (accepted.length) prompt = `${prompt}\n\n${heading}:\n${accepted.join('\n---\n')}`;
  };

  append('How the owner replies in THIS chat', [...own].reverse(), 850, 18);
  if (own.length < 8 || estimateTokens(prompt) < budget * 0.72) {
    append('Other-chat examples (style only; do not borrow facts)', [...other].reverse(), 450, 8);
  }
  return prompt;
}

function isOversize(status, body) {
  const s = String(body || '').toLowerCase();
  return status === 413 || /request too large|tokens per minute|context length|maximum context|too many tokens|prompt is too long/.test(s);
}

function retryDelay(status, body, attempt) {
  const text = String(body || '');
  const retryAfter = Number(text.match(/retry[- ]after[^0-9]*(\d+)/i)?.[1]);
  if (retryAfter > 0) return Math.min(retryAfter * 1000, 30000);
  return Math.min(1000 * (2 ** attempt), 8000);
}

export async function reply({ jid, group, incoming }) {
  const { own, other, recent } = store.examples(jid);
  if (own.length + other.length < MIN_SAMPLES) {
    const err = new Error(`Not enough training data yet (${own.length + other.length}/${MIN_SAMPLES} replies). Send .start training and chat normally first.`);
    err.code = 'NO_DATA';
    throw err;
  }
  if (!KEY) throw new Error(`${PROVIDER.toUpperCase()} API key is not set (check ${PROVIDER === 'agnes' ? 'AGNES_API_KEY' : 'GROQ_API_KEY'})`);

  let budget = PROMPT_BUDGET;
  let lastError;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const prompt = buildPrompt({ group, incoming, own, other, recent }, budget);
    const messages = [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: prompt },
    ];
    const estimated = estimateTokens(SYSTEM) + estimateTokens(prompt) + MAX_OUTPUT + 100;
    const reservation = await reserveTokens(TPM_LIMIT > 0 ? Math.min(TPM_LIMIT, estimated) : estimated);

    let res;
    let bodyText = '';
    try {
      res = await fetch(`${BASE}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        body: JSON.stringify({
          model: MODEL,
          temperature: 0.7,
          max_tokens: MAX_OUTPUT,
          messages,
          ...(PROVIDER === 'groq' && MODEL.includes('gpt-oss') ? { reasoning_effort: 'medium', include_reasoning: false } : {}),
        }),
      });
      if (!res.ok) bodyText = await res.text();
      else {
        const data = await res.json();
        let out = data.choices?.[0]?.message?.content?.trim() || '';
        out = out.replace(/^['"“]|['"”]$/g, '').trim();
        if (!out || /^\[?skip\]?$/i.test(out) || out.includes('[SKIP]')) return null;
        return out;
      }
    } catch (err) {
      lastError = err;
      if (attempt < MAX_RETRIES && (err.name === 'TimeoutError' || err.name === 'AbortError' || err.name === 'TypeError')) {
        await new Promise((resolve) => setTimeout(resolve, retryDelay(503, '', attempt)));
        continue;
      }
      throw err;
    }

    lastError = new Error(`AI API ${res.status}: ${bodyText.slice(0, 300)}`);
    if (isOversize(res.status, bodyText) && attempt < MAX_RETRIES) {
      releaseTokens(reservation);
      budget = Math.max(700, Math.floor(budget * 0.62));
      continue;
    }
    if ((res.status === 429 || res.status >= 500) && attempt < MAX_RETRIES) {
      if (res.status === 429) releaseTokens(reservation);
      await new Promise((resolve) => setTimeout(resolve, retryDelay(res.status, bodyText, attempt)));
      continue;
    }
    throw lastError;
  }
  throw lastError || new Error('AI request failed after retries');
}

export function providerInfo() {
  return { provider: PROVIDER, model: MODEL, baseUrl: BASE, promptBudget: PROMPT_BUDGET, tpmLimit: TPM_LIMIT || null, rpmLimit: RPM_LIMIT || null };
}
