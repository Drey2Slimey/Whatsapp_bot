import makeWASocket, {
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  DisconnectReason,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import fs from 'fs';
import { bus } from './events.js';
import * as store from './store.js';
import { attach } from './afk.js';
import { remember, recall } from './cache.js';

const SESSION = './session';
const logger = pino({ level: process.env.LOG_LEVEL || 'silent' });
const BROWSER = ['Ubuntu', 'Opera', '100.0.4815.0']; // tuple WhatsApp accepts during pairing
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const backoff = (n) => Math.min(3000 * 2 ** Math.max(0, n - 1), 30000);

export { bus };
let sock = null;
let authState = null;
let qrReady = false;
let retries = 0;
let reconnectTimer = null;
let versionCache = null;

export const getSock = () => sock;
export const isPaired = () => !!authState?.creds?.registered;
export const isConnected = () => !!sock?.user;

// Baileys ships a hard-coded WhatsApp Web version; fetch the current one instead.
async function waVersion() {
  if (versionCache && Date.now() - versionCache.at < 600000) return versionCache.version;
  try {
    const { version } = await fetchLatestBaileysVersion();
    if (Array.isArray(version) && version.length === 3) {
      versionCache = { version, at: Date.now() };
      return version;
    }
  } catch (e) {
    console.error('[version]', e.message);
  }
  return versionCache?.version;
}

function schedule(delay) {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => start().catch((e) => {
    console.error('[wa] reconnect failed:', e.message);
    retries++;
    schedule(backoff(retries));
  }), delay);
}

function wipeSession() {
  fs.rmSync(SESSION, { recursive: true, force: true });
  store.set('welcomed', false);
  store.set('afk', false);
}

export async function start() {
  clearTimeout(reconnectTimer);
  const { state, saveCreds } = await useMultiFileAuthState(SESSION);
  const version = await waVersion();
  authState = state;
  qrReady = false;

  const s = makeWASocket({
    ...(version ? { version } : {}),
    // cached key store keeps the Signal sessions consistent (prevents "Waiting for this message")
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
    logger,
    browser: BROWSER,
    printQRInTerminal: false,
    keepAliveIntervalMs: 10000,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    getMessage: async (key) => recall(key) ?? { conversation: '' },
  });
  sock = s;

  s.ev.on('creds.update', () => {
    Promise.resolve(saveCreds()).catch((e) => console.error('[creds]', e.message));
  });
  attach(s);

  s.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (sock !== s) return; // ignore events from replaced sockets
    if (qr) qrReady = true; // handshake finished, a pairing code can be requested

    if (connection === 'open') {
      retries = 0;
      console.log('[wa] connected as', s.user?.id);
      await sleep(3000);
      await onOpen().catch((e) => console.error('[wa] welcome failed:', e.message));
    }

    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode ?? lastDisconnect?.error?.data?.statusCode;
      console.log(`[wa] connection closed (code ${code ?? 'none'})`);
      if (code === DisconnectReason.loggedOut) {
        console.log('[wa] logged out, wiping session');
        wipeSession();
        schedule(1000);
      } else if (code === DisconnectReason.restartRequired) {
        schedule(500); // normal right after pairing
      } else {
        retries++;
        schedule(backoff(retries));
      }
    }
  });
}

async function onOpen() {
  if (store.get().welcomed) return;
  const me = jidNormalizedUser(sock.user.id);
  const number = me.split('@')[0];
  const time = new Date().toUTCString();

  const text =
    `✅ *SLIMEY AFK BOT: PAIRING SUCCESSFUL*\n\n` +
    `Your WhatsApp account has been linked securely.\n\n` +
    `▫️ *Bot:* Stain Afk Bot\n` +
    `▫️ *Paired number:* +${number}\n` +
    `▫️ *Session:* Single session, active\n` +
    `▫️ *Linked at:* ${time}\n\n` +
    `*Getting started*\n` +
    `1. Send *.start training* and keep chatting normally so the bot can learn your style.\n` +
    `2. Send *.stop training* when you have enough samples.\n` +
    `3. Send *.afk on* when you step away.\n\n` +
    `Type *.menu* at any time to see all commands.\n\n` +
    `🔒 Only you can control this bot. Send commands from your own account.`;

  remember(await sock.sendMessage(me, { text }));
  store.set('welcomed', true);
  bus.emit('paired', number);
}

// Returns { code, custom } where custom=false means WhatsApp refused the custom code.
export async function requestCode(number) {
  if (!sock) throw new Error('WhatsApp socket is not ready yet, try again in a few seconds.');
  if (isPaired()) throw new Error('A session is already paired. Use /logout first.');
  for (let i = 0; i < 40 && !qrReady; i++) await sleep(500);
  if (!qrReady) throw new Error('Connection is not ready yet, try again in a few seconds.');

  const wanted = String(process.env.PAIRING_CODE || 'SLIMEYAFK').trim().toUpperCase();
  if (/^[A-Z0-9]{8}$/.test(wanted)) {
    try {
      return { code: await sock.requestPairingCode(number, wanted), custom: true };
    } catch (e) {
      console.error('[wa] custom pairing code failed, falling back:', e.message);
    }
  }
  return { code: await sock.requestPairingCode(number), custom: false };
}

export async function logout() {
  try {
    await sock?.logout();
  } catch {
    wipeSession();
    schedule(1000);
  }
}
