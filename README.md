# Slimey AFK Bot

WhatsApp AFK auto-reply bot with Telegram pairing and learned reply style.

## AI provider setup

The recommended default is Agnes AI:

```env
AI_PROVIDER=agnes
AGNES_API_KEY=your_agnes_api_key
AGNES_BASE_URL=https://apihub.agnes-ai.com/v1
AGNES_MODEL=agnes-2.5-flash
AI_RPM_LIMIT=20
AI_PROMPT_TOKEN_BUDGET=5200
AI_MAX_OUTPUT_TOKENS=300
AI_MAX_RETRIES=2
```

Agnes uses the OpenAI-compatible `/chat/completions` endpoint. The selected model is `agnes-2.5-flash`.

To use Groq instead:

```env
AI_PROVIDER=groq
GROQ_API_KEY=your_groq_api_key
GROQ_MODEL=openai/gpt-oss-120b
AI_TPM_LIMIT=8000
```

The bot also supports the older `GROQ_API_KEY`, `GROQ_MODEL`, and `AI_BASE_URL` settings for existing Groq deployments. Agnes settings are intentionally separate so an old Groq model name, endpoint, or key is not accidentally sent to Agnes.

## WhatsApp commands

Send these commands from the paired owner's WhatsApp account (prefix with a dot):

- `.menu` — show commands and current status
- `.afk on` / `.afk off` — enable or disable AFK replies globally
- `.work groups on` / `.work groups off` — independently enable or disable AFK replies in groups
- `.work dms on` / `.work dms off` — independently enable or disable AFK replies in direct messages
- `.start training` / `.stop training` — control learning

Short aliases `.groups on/off` and `.dms on/off` are also supported. Group replies still require a mention or a reply to the owner. Both chat scopes default to ON to preserve the previous behavior. Turning a scope OFF cancels queued replies in that scope. Training continues to collect examples in both scopes.

## Request protection

- Selects recent examples from the current chat first, then optional style-only examples from other chats.
- Enforces a conservative prompt token estimate before sending requests.
- Keeps the latest incoming message when older context must be trimmed.
- Applies a process-wide rolling provider quota guard (Agnes RPM by default; Groq TPM by default).
- Retries oversized prompts with less context and retries transient 429/5xx failures with backoff.
- Bounds the per-chat incoming AFK burst queue.

The local quota guard only sees requests made by this Node.js process. Other applications using the same API key share the provider's quota independently. Confirm your account's current Agnes plan limits in the Agnes console; public limits can change.

## Existing data and credentials

Do not replace your existing `.env` or `data/store.json` during deployment. Put the Agnes key in the server's `.env` file. This ZIP contains `.env.example` only and does not contain live credentials or training data.

## Run

```bash
npm install
npm start
```
