// Remembers messages the bot sent so WhatsApp "retry" requests can be answered.
// Without this, the phone shows "Waiting for this message" and never decrypts the bot's replies.
const cache = new Map();

export function remember(sent) {
  const id = sent?.key?.id;
  if (!id || !sent.message) return sent;
  cache.set(id, sent.message);
  if (cache.size > 1000) cache.delete(cache.keys().next().value);
  return sent;
}

export const recall = (key) => cache.get(key?.id);
