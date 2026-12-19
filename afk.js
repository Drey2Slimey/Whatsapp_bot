import { generateMessageID, jidNormalizedUser, normalizeMessageContent } from '@whiskeysockets/baileys';
import * as store from './store.js';
import { reply as aiReply } from './ai.js';
import { remember } from './cache.js';

const MAX_THINK = Number(process.env.MAX_THINK_MS || 45000);
const MIN_SAMPLES = Number(process.env.MIN_SAMPLES || 10);
const DEBUG = process.env.DEBUG === '1'; // set DEBUG=1 in .env to log every incoming message
const MAX_QUEUE_ITEMS = Math.max(1, Number(process.env.AI_MAX_QUEUE_ITEMS || 8));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);
const clamp = (n, a, b) => Math.min(b, Math.max(a, n));
const num = (j) => (j || '').split('@')[0].split(':')[0];

let dm = null; // set in attach(): sends a log line to your own DM (Message yourself)
const notices = new Map();
// repeated problems (no training data, AI errors) are sent at most once per 10 minutes
function notify(key, text, mentions = []) {
  if (Date.now() - (notices.get(key) || 0) < 600000) return;
  notices.set(key, Date.now());
  dm?.(text, mentions);
}

const sentIds = new Set(); // ids of messages the bot sent itself (never train on these)
const queues = new Map(); // jid -> { items, timer }
const epoch = new Map(); // jid -> counter, bumped when the owner takes over manually
  const scopeEpoch = { groups: 0, dms: 0 }; // invalidates in-flight replies when a scope is switched off

function contentOf(m) {
  return normalizeMessageContent(m.message) || {};
}
function textOf(c) {
  return (
    c.conversation ||
    c.extendedTextMessage?.text ||
    c.imageMessage?.caption ||
    c.videoMessage?.caption ||
    ''
  );
}

export function attach(sock) {
  const me = () => [num(sock.user?.id), num(sock.user?.lid)].filter(Boolean);
  const isMe = (j) => !!j && me().includes(num(j));
  const selfJid = () => jidNormalizedUser(sock.user.id);

  async function send(jid, text, opts = {}, mentions = []) {
    const id = generateMessageID();
    sentIds.add(id);
    setTimeout(() => sentIds.delete(id), 120000);
    const content = { text, ...(mentions.length ? { mentions } : {}) };
    return remember(await sock.sendMessage(jid, content, { messageId: id, ...opts }));
  }

  dm = (text, mentions = []) => {
    if (!sock.user) return;
    send(selfJid(), text, {}, mentions).catch((e) => console.error('[afk] log DM failed:', e.message));
  };

  // ---- real @tags: "@<phone>" in the text + the phone JID in `mentions` makes WhatsApp show the contact name ----
  const lidCache = new Map();
  async function toPhoneJid(jid) {
    if (!jid) return null;
    if (!jid.endsWith('@lid')) return jid.endsWith('@s.whatsapp.net') ? jidNormalizedUser(jid) : null;
    if (lidCache.has(jid)) return lidCache.get(jid);
    for (const wait of [0, 500, 1500]) {
      if (wait) await sleep(wait);
      try {
        const pn = await sock.signalRepository?.lidMapping?.getPNForLID(jid);
        if (pn) {
          const clean = jidNormalizedUser(pn);
          lidCache.set(jid, clean);
          return clean;
        }
      } catch {}
    }
    return null;
  }

  async function tagOf(item) {
    const alt = item.senderAlt?.endsWith('@s.whatsapp.net') ? jidNormalizedUser(item.senderAlt) : null;
    const pn = alt || (await toPhoneJid(item.senderJid));
    if (pn) return { label: '@' + pn.split('@')[0], jid: pn };
    return { label: `*${/^\d+$/.test(item.sender) ? 'a contact' : item.sender}*`, jid: null }; // never show a raw LID
  }

  const menu = () => {
    const st = store.get();
    const c = store.counts();
    return (
      `🤖 Slimey AFK BOT*\n\n` +
      `*.menu*: show this menu\n` +
      `*.afk on*: bot answers for you\n` +
      `*.afk off*: you answer yourself\n` +
      `*.work groups on/off*: enable or disable AFK replies in groups\n` +
      `*.work dms on/off*: enable or disable AFK replies in DMs\n` +
      `*.start training*: learn from your texts\n` +
      `*.stop training*: stop learning\n\n` +
      `*Status*\n` +
      `AFK: ${st.afk ? '🟢 ON' : '🔴 OFF'}\n` +
      `Groups: ${st.workGroups ? '🟢 ON' : '🔴 OFF'}\n` +
      `DMs: ${st.workDms ? '🟢 ON' : '🔴 OFF'}\n` +
      `Training: ${st.training ? '🟢 ON' : '🔴 OFF'}\n` +
      `Learned: ${c.pairs} replies across ${c.chats} chats`
    );
  };

  async function nameOf(jid, mentions) {
    if (jid.endsWith('@g.us')) {
      try {
        return '👥 ' + (await sock.groupMetadata(jid)).subject;
      } catch {
        return '👥 a group';
      }
    }
    const pn = await toPhoneJid(jid);
    if (pn) {
      mentions.push(pn);
      return '👤 @' + pn.split('@')[0];
    }
    return '👤 ' + (store.get().chats[jid]?.name || 'a contact');
  }

  const fmtDur = (ms) => (ms < 90000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60000)} min`);
  const pct = (x) => `${Math.round(x * 100)}%`;

  async function summaryText(s, mentions = []) {
    const items = s?.items || [];
    const a = store.analyze(items);
    const total = store.counts();
    const mins = Math.max(1, Math.round((Date.now() - (s?.start || Date.now())) / 60000));

    if (!a) {
      return (
        `📊 *TRAINING SUMMARY*\n\n` +
        `Session length: ${mins} min\n` +
        `No new replies were captured. Send messages in your chats while training is on.\n\n` +
        `Total learned so far: ${total.pairs} replies across ${total.chats} chats`
      );
    }

    const lines = [];
    let i = 1;
    for (const c of a.topChats) lines.push(`${i++}. ${await nameOf(c.jid, mentions)}: ${c.n} replies, avg ${c.avg} chars`);

    const out = [
      `📊 *TRAINING SUMMARY*`,
      ``,
      `⏱ Session length: ${mins} min`,
      `📝 Replies learned: ${a.n} across ${a.chats} chats (${a.groups} groups)`,
      `📚 Total learned: ${total.pairs} replies across ${total.chats} chats`,
      ``,
      `*Your style*`,
      `• Reply length: avg ${a.avgLen} chars (~${a.avgWords} words), median ${a.medLen}`,
      `• Starts lowercase: ${pct(a.lowerPct)}`,
      `• Ends with punctuation: ${pct(a.punctPct)}`,
      `• Uses emoji: ${pct(a.emojiPct)} of replies`,
      `• Follow-up bursts: ${pct(a.burstPct)}`,
    ];
    if (a.medDelay != null) out.push(`• Median reply delay: ${fmtDur(a.medDelay)}`);
    if (a.topWords.length) out.push(``, `*Most used words*`, a.topWords.map(([w, c]) => `${w} (${c})`).join(', '));
    if (a.topEmojis.length) out.push(``, `*Favorite emojis*`, a.topEmojis.map(([e, c]) => `${e} ×${c}`).join('  '));
    out.push(``, `*Where you chatted*`, ...lines, ``);
    out.push(
      total.pairs >= MIN_SAMPLES
        ? `✅ Enough data to go AFK. Send *.afk on* when ready.`
        : `⚠️ Need ${MIN_SAMPLES - total.pairs} more replies before I will answer anyone.`
    );
    return out.join('\n');
  }

  async function command(text, chatJid) {
    const t = text.toLowerCase().replace(/\s+/g, ' ').trim().replace(/^\.\s+/, '.');
    const target = chatJid; // answer in whichever chat the command was typed in
    const say = async (s, mentions = []) => {
      try {
        await send(target, s, {}, mentions);
      } catch (e) {
        console.error('[afk] reply failed:', e.message);
      }
    };
    switch (t) {
      case '.menu':
        await say(menu());
        return true;
      case '.afk on': {
        const c = store.counts();
        store.set('afk', true);
        await say(
          '🟢 AFK mode is *ON*. I will reply when someone messages you, mentions you, or replies to you.' +
            (c.pairs < 10 ? `\n\n⚠️ Only ${c.pairs} replies learned so far. I stay silent until I have enough. Use *.start training*.` : '')
        );
        return true;
      }
      case '.afk off':
        store.set('afk', false);
        for (const [jid, q] of queues) {
          clearTimeout(q.timer);
          queues.delete(jid);
        }
        await say('🔴 AFK mode is *OFF*. You are back in control.');
        return true;
      case '.work groups on':
      case '.groups on':
        store.set('workGroups', true);
        await say('🟢 Group replies are *ON*. I will respond in groups when you are mentioned or someone replies to you.');
        return true;
      case '.work groups off':
      case '.groups off':
        store.set('workGroups', false);
        scopeEpoch.groups++;
        for (const jid of [...queues.keys()]) {
          if (jid.endsWith('@g.us')) {
            const q = queues.get(jid);
            if (q) clearTimeout(q.timer);
            queues.delete(jid);
            epoch.set(jid, (epoch.get(jid) || 0) + 1);
          }
        }
        await say('🔴 Group replies are *OFF*. I will no longer answer in groups.');
        return true;
      case '.work dms on':
      case '.dms on':
        store.set('workDms', true);
        await say('🟢 DM replies are *ON*. I will answer incoming direct messages while AFK is enabled.');
        return true;
      case '.work dms off':
      case '.dms off':
        store.set('workDms', false);
        scopeEpoch.dms++;
        for (const jid of [...queues.keys()]) {
          if (!jid.endsWith('@g.us')) {
            const q = queues.get(jid);
            if (q) clearTimeout(q.timer);
            queues.delete(jid);
            epoch.set(jid, (epoch.get(jid) || 0) + 1);
          }
        }
        await say('🔴 DM replies are *OFF*. I will no longer answer direct messages.');
        return true;
      case '.start training':
        if (!store.get().training) store.startSession();
        store.set('training', true);
        await say('🎓 Training *started*. Chat normally. I am learning how you reply, to whom, and how fast. Send *.stop training* when done and I will send you a summary.');
        return true;
      case '.stop training': {
        if (!store.get().training) {
          await say('Training is not running. Send *.start training* first.');
          return true;
        }
        store.set('training', false);
        const session = store.endSession();
        await say('🛑 Training *stopped*. Preparing your summary...');
        const mentions = [];
        const summary = await summaryText(session, mentions);
        await say(summary, mentions);
        return true;
      }
    }
    return false;
  }

  function cancel(jid) {
    epoch.set(jid, (epoch.get(jid) || 0) + 1);
    const q = queues.get(jid);
    if (q) {
      clearTimeout(q.timer);
      queues.delete(jid);
    }
  }

  function enqueue(jid, item) {
    const q = queues.get(jid) || { items: [], timer: null };
    q.items.push(item);
    // Keep a bounded burst per chat; the newest messages are most relevant.
    if (q.items.length > MAX_QUEUE_ITEMS) q.items.splice(0, q.items.length - MAX_QUEUE_ITEMS);
    clearTimeout(q.timer);
    q.timer = setTimeout(() => run(jid).catch((e) => console.error('[afk run]', e.message)), rand(4000, 8000));
    queues.set(jid, q);
  }

  async function run(jid) {
    const q = queues.get(jid);
    queues.delete(jid);
    if (!q) return;

    const e = epoch.get(jid) || 0;
    const isGroup = !!q.items[0].group;
    const scopeVersion = scopeEpoch[isGroup ? 'groups' : 'dms'];
    const alive = () => {
      const settings = store.get();
      return settings.afk && (isGroup ? settings.workGroups : settings.workDms) &&
        scopeEpoch[isGroup ? 'groups' : 'dms'] === scopeVersion &&
        (epoch.get(jid) || 0) === e;
    };

    const who = await tagOf(q.items[0]);
    const whoMentions = who.jid ? [who.jid] : [];

    let out;
    try {
      out = await aiReply({ jid, group: q.items[0].group, incoming: q.items });
    } catch (err) {
      console.error('[afk] could not reply:', err.message);
      notify(err.code || 'ai-error', `⚠️ Stain Afk Bot could not reply to ${who.label}: ${err.message}`, whoMentions);
      return;
    }
    if (!alive()) return;
    if (!out) {
      console.log(`[afk] AI chose not to reply to ${q.items[0].sender} (needs you personally)`);
      dm?.(`⏭️ Skipped ${who.label}: not sure how you would answer this, so reply yourself.\n"${q.items[q.items.length - 1].text.slice(0, 120)}"`, whoMentions);
      return;
    }
    if (!alive()) return;
    console.log(`[afk] replying to ${q.items[0].sender} in ${jid}`);

    const parts = out.split('||').map((s) => s.trim()).filter(Boolean).slice(0, 4);
    const { delay } = store.stats(jid);

    // time it takes you to notice and open the chat
    await sleep(clamp(delay * rand(0.4, 0.8), 2500, MAX_THINK));
    if (!alive()) return;
    await sock.readMessages(q.items.map((i) => i.msg.key));
    await sleep(rand(600, 1800));

    const last = q.items[q.items.length - 1];
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (!alive()) return;
      await sock.presenceSubscribe(jid);
      await sock.sendPresenceUpdate('composing', jid);
      await sleep(rand(5000, 7000)); // typing indicator for 5-7s
      if (!alive()) return;
      await sock.sendPresenceUpdate('paused', jid);
      await send(jid, p, last.group && i === 0 ? { quoted: last.msg } : {});
      store.recordBot(jid, p);
      await sleep(rand(500, 1500));
    }
    dm?.(`📨 Replied to ${who.label}${q.items[0].group ? ' (group)' : ''}:\n${parts.join('\n')}`, whoMentions);
  }

  async function handle(m) {
    const jid = m.key.remoteJid;
    if (!jid || jid === 'status@broadcast' || jid.endsWith('@newsletter') || jid.endsWith('@broadcast')) return;
    if (sentIds.has(m.key.id)) return;

    const c = contentOf(m);
    const text = textOf(c).trim();
    if (!text) return;

    const ts = (Number(m.messageTimestamp) || Date.now() / 1000) * 1000;
    const group = jid.endsWith('@g.us');
    if (m.key.fromMe && text.startsWith('.')) console.log(`[afk] command received: ${text} (chat ${jid})`);

    // ---- messages from the owner ----
    if (m.key.fromMe) {
      if (text.startsWith('.') && (await command(text, jid))) return;
      if (isMe(jid)) return; // never train on the notes-to-self chat
      cancel(jid); // owner took over, drop any pending bot reply
      store.recordOut(jid, text, ts);
      return;
    }

    // ---- messages from others ----
    const sender = m.pushName || num(m.key.participant || jid);
    const senderJid = group ? m.key.participant : jid;
    const senderAlt = group ? m.key.participantAlt : m.key.remoteJidAlt; // phone JID when WhatsApp gives it
    store.recordIn(jid, sender, text, ts, group);
    const settings = store.get();
    if (!settings.afk) return;
    // Scope switches only control AFK replies; training continues to learn in either chat type.
    if (group && !settings.workGroups) return;
    if (!group && !settings.workDms) return;

    const ctx = Object.values(c).find((v) => v && typeof v === 'object' && v.contextInfo)?.contextInfo;
    const mentioned = ctx?.mentionedJid?.some(isMe);
    const repliedToMe = !!ctx?.quotedMessage && isMe(ctx?.participant);

    if (group && !(mentioned || repliedToMe)) return;
    console.log(`[afk] queued reply to ${sender} (${group ? 'group' : 'dm'})`);
    enqueue(jid, { sender, senderJid, senderAlt, text, group, msg: m });
  }

  const seen = new Set();
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    for (const m of messages) {
      const id = m.key?.id;
      const ts = (Number(m.messageTimestamp) || Date.now() / 1000) * 1000;
      const fresh = Date.now() - ts < 60000;
      if (DEBUG) {
        const c = contentOf(m);
        console.log(`[afk] upsert type=${type} fromMe=${m.key?.fromMe} chat=${m.key?.remoteJid} fresh=${fresh} kind=${Object.keys(c)[0] || 'none'}`);
      }
      // live messages are 'notify'; your own phone's messages can arrive as a fresh 'append'
      if (type !== 'notify' && !(type === 'append' && fresh)) continue;
      if (id) {
        if (seen.has(id)) continue;
        seen.add(id);
        setTimeout(() => seen.delete(id), 300000);
      }
      try {
        await handle(m);
      } catch (e) {
        console.error('[afk] handler error:', e);
      }
    }
  });
}
