# WhatsApp Answering Bot

A cloud-hostable personal WhatsApp assistant prototype. It uses a linked-device connection through the unofficial Baileys WhatsApp Web library. This is **not an official Meta integration** and may stop working or expose the account to restrictions when WhatsApp changes its systems. Use only with an account you control, and review WhatsApp's current terms before connecting.

## Safety defaults

- The allowlist starts empty. Chats not explicitly enabled are ignored before message text is passed to the AI.
- Automatic sending is off by default (`AUTO_SEND=false`). Enable it only after connecting, reviewing the dashboard, and explicitly opting in.
- New chats and groups are never auto-enabled.
- Style import extracts only messages authored by the configured `mineLabel`; other participants' message text is not saved as style samples.
- WhatsApp session credentials, database files, and API keys must never be committed to Git.
- Keep the dashboard private and use a strong `DASHBOARD_PASSWORD`. HTTPS is required when deployed.

## Requirements

- Node.js 26 LTS or newer.
- A persistent disk for `.data/` (the WhatsApp linked-device session and SQLite database must survive restarts).
- An OpenAI API key if AI replies are desired. API usage may cost money; this project does not enable paid hosting or billing automatically.

## Run locally

```bash
cp .env.example .env
# Edit .env and set a long DASHBOARD_PASSWORD and OPENAI_API_KEY
npm install
npm start
```

Open `http://localhost:3000` and sign in with `DASHBOARD_PASSWORD`. If you have a second screen, scan the QR code using WhatsApp → Linked devices → Link a device. If you only have one phone, use the dashboard's pairing-code form: in WhatsApp open **Settings → Linked devices → Link a device → Link with phone number instead**, then enter the phone number with country code in the dashboard and type the generated code into WhatsApp.

## Configure safely

1. Keep `AUTO_SEND=false` while connecting and testing.
2. Add the exact chat JIDs you want to allow. Groups use IDs ending in `@g.us`; individual chats normally use `@s.whatsapp.net`.
3. Review the allowlist. It starts empty and is not populated automatically.
4. Import an exported chat `.txt` file with your own sender label to build a style profile. Only messages matching that label are retained; incoming messages in the export are discarded. Do not upload exports containing sensitive conversations unless you are comfortable storing your own outgoing samples on this server.
5. Test suggested replies with sending disabled. Only then set `AUTO_SEND=true` and restart.

## Cloud deployment

Deploy the Node service to a host that provides an always-on process and persistent disk. Many free tiers sleep, remove persistent storage, or have usage limits, so **24/7 operation for $0 cannot be guaranteed**. Do not attach a payment method or enable automatic billing unless you choose to. Set environment variables in the host dashboard; never put secrets in this repository.

## Current limitations

- Baileys is an unofficial WhatsApp Web protocol client; it is not supported by Meta.
- WhatsApp chat exports are imported one at a time as `.txt` files. Media is not imported.
- Chat discovery depends on events received while connected; some chats may need their JID added manually.
- This is an initial prototype, not a hardened multi-user service. Do not expose it publicly without HTTPS, a strong password, and additional security review.
