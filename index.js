const { default: makeWASocket, useMultiFileAuthState, DisconnectReason } = require('@whiskeysockets/baileys');
const pino = require('pino');

const PHONE = process.env.PHONE_NUMBER || '2348106220196';
const KAIZEN_KEY = process.env.KAIZEN_API_KEY || '';

async function askSlimey(userText) {
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (KAIZEN_KEY) headers['Authorization'] = `Bearer ${KAIZEN_KEY}`;
    const res = await fetch('https://chat.kaizen.name.ng/v1/ask', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: 'smollm2:360m',
        system: 'You are Slimey, a chill and friendly personal WhatsApp assistant for Drey. Speak in clear English only, no Pidgin. Be relaxed, funny, and natural. Keep replies short, 1 to 3 lines, unless asked for more. Never say you are an AI.',
        prompt: userText,
        temperature: 0.7,
        max_tokens: 256
      })
    });
    const data = await res.json();
    if (res.status === 429) return 'Slow down a little, I can only reply 5 times per minute.';
    if (!res.ok) return 'Something went wrong, try again.';
    return data.response || 'I hear you, say that again.';
  } catch (e) {
    return 'My connection glitched, send that again.';
  }
}

async function startSlimey() {
  const { state, saveCreds } = await useMultiFileAuthState('session');
  const sock = makeWASocket({
    logger: pino({ level: 'silent' }),
    auth: state,
    printQRInTerminal: false,
    browser: ['Slimey', 'Chrome', '1.0']
  });
  sock.ev.on('creds.update', saveCreds);
  if (!sock.authState.creds.registered) {
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(PHONE);
        console.log('SLIMEY PAIRING CODE:', code);
      } catch (e) { console.log('Pairing error:', e.message); }
    }, 3000);
  }
  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect } = update;
    if (connection === 'close') {
      const shouldReconnect = lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
      if (shouldReconnect) startSlimey();
    } else if (connection === 'open') {
      console.log('SLIMEY PAIRED SUCCESSFULLY');
    }
  });
  let aiOn = true;
  sock.ev.on('messages.upsert', async ({ messages }) => {
    const msg = messages[0];
    if (!msg.message || msg.key.fromMe) return;
    const from = msg.key.remoteJid;
    const text = msg.message.conversation || msg.message.extendedTextMessage?.text || '';
    if (!text) return;
    const low = text.toLowerCase().trim();
    if (low === '.menu') {
      await sock.sendMessage(from, { text: `SLIMEY\nSTATUS: Paired\nOWNER: Drey\nAI: ${aiOn ? 'ON' : 'OFF'} (Kaizen)\n\n.menu - Show this\n.ai on / .ai off\n.ping - Check if alive` });
      return;
    }
    if (low === '.ping') { await sock.sendMessage(from, { text: 'Slimey is alive.' }); return; }
    if (low === '.ai on') { aiOn = true; await sock.sendMessage(from, { text: 'Slimey AI is ON' }); return; }
    if (low === '.ai off') { aiOn = false; await sock.sendMessage(from, { text: 'Slimey AI is OFF' }); return; }
    if (aiOn) {
      await sock.sendPresenceUpdate('composing', from);
      const reply = await askSlimey(text);
      await sock.sendMessage(from, { text: reply });
    }
  });
}
startSlimey();
