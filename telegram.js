import TelegramBot from 'node-telegram-bot-api';
import * as wa from './wa.js';
import * as store from './store.js';

export function startTelegram() {
  const token = process.env.TG_BOT_TOKEN;
  const owner = String(process.env.TG_OWNER_ID || '');
  if (!token) {
    console.log('[tg] TG_BOT_TOKEN missing, Telegram pairing disabled');
    return;
  }

  const bot = new TelegramBot(token, { polling: true });
  bot.on('polling_error', (e) => console.error('[tg]', e.message));

  const guard = (fn) => async (msg, match) => {
    const id = String(msg.from.id);
    if (!owner) {
      return bot.sendMessage(msg.chat.id, `Set TG_OWNER_ID=${id} in your .env / startup variables, then restart the bot.`);
    }
    if (id !== owner) return bot.sendMessage(msg.chat.id, '⛔ Not authorized.');
    try {
      await fn(msg, match);
    } catch (e) {
      bot.sendMessage(msg.chat.id, '❌ ' + e.message);
    }
  };

  bot.onText(
    /^\/start/,
    guard((msg) =>
      bot.sendMessage(
        msg.chat.id,
        '🤖 *Slimey Afk Bot*\n\n' +
          '`/pair 2348106220196` pair your WhatsApp (country code, no +)\n' +
          '`/status` session status\n' +
          '`/logout` unlink the session',
        { parse_mode: 'Markdown' }
      )
    )
  );

  bot.onText(
    /^\/pair(?:\s+(.+))?$/,
    guard(async (msg, m) => {
      const number = (m[1] || '').replace(/\D/g, '');
      if (number.length < 7 || number.length > 15) {
        return bot.sendMessage(msg.chat.id, 'Usage: `/pair 2348106220196` (country code, digits only)', { parse_mode: 'Markdown' });
      }
      await bot.sendMessage(msg.chat.id, '⏳ Requesting pairing code...');
      const { code, custom } = await wa.requestCode(number);
      const pretty = code.match(/.{1,4}/g).join('-');
      await bot.sendMessage(
        msg.chat.id,
        `🔑 Pairing code: \`${pretty}\`\n\nWhatsApp → Settings → Linked devices → Link a device → *Link with phone number instead*, then enter the code.` + (custom ? '' : '\n\n(WhatsApp would not accept the custom code, so this one is generated.)'),
        { parse_mode: 'Markdown' }
      );
    })
  );

  bot.onText(
    /^\/status/,
    guard((msg) => {
      const st = store.get();
      const c = store.counts();
      return bot.sendMessage(
        msg.chat.id,
        `Paired: ${wa.isPaired() ? 'yes' : 'no'}\nConnected: ${wa.isConnected() ? 'yes' : 'no'}\nAFK: ${st.afk ? 'on' : 'off'}\nTraining: ${st.training ? 'on' : 'off'}\nLearned: ${c.pairs} replies / ${c.chats} chats`
      );
    })
  );

  bot.onText(
    /^\/logout/,
    guard(async (msg) => {
      await wa.logout();
      await bot.sendMessage(msg.chat.id, '👋 Session removed. Use /pair to link again.');
    })
  );

  wa.bus.on('paired', (number) => {
    if (owner) bot.sendMessage(owner, `✅ Paired successfully as +${number}. A confirmation was sent to your WhatsApp DM.`);
  });
}
