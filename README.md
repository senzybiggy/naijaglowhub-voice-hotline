# NaijaGlowHub Voice Ordering Hotline

Twilio Voice AI Hackathon, **Track 1** entry backend. A caller dials
**+1 872-241-2897**, Twilio Conversation Relay handles speech-to-text and
text-to-speech, and this server is the brain: it answers product questions
from the NaijaGlowHub catalogue, compares products, prepares order intents,
routes unlisted items to pre-order, and hands off to WhatsApp
(**0802 509 1054**) to complete every order.

It mirrors the agent storefront's four capabilities
(`answer_product_question`, `compare_products`, `build_order_intent`,
`build_preorder_request`) and its hard rules:

- Only the 7 listed products have prices. Nothing is invented — no prices,
  specs, stock or timelines for anything else.
- Anything home-related that is not listed is **pre-order via WhatsApp**;
  the team confirms price and timeline there.
- Delivery is **never free**: "Delivery is arranged and confirmed when you
  order on WhatsApp."
- The agent prepares an order intent and confirms details with the caller
  first. It never claims an order is placed or paid.

## Architecture

```
Caller ──PSTN──▶ Twilio number +1 872-241-2897
                    │  voice webhook (POST)
                    ▼
              POST /voice ──▶ TwiML <Connect><ConversationRelay url="wss://HOST/relay"
                    │                              welcomeGreeting="…" dtmfDetection interruptible>
                    │  websocket (JSON messages)
                    ▼
              WS /relay ──▶ setup / prompt / interrupt / dtmf / error
                    │
                    ▼
              VoiceAgent (src/agent.js)
                ├─ deterministic state machine (order, pre-order, price,
                │  compare, delivery) — always available, no key needed
                └─ optional Gemini layer for free-form questions,
                   guardrail-filtered against the hard rules
```

Protocol shapes verified against Twilio's docs (Dec 10, 2026):
<https://www.twilio.com/docs/voice/conversationrelay/websocket-messages>

- Incoming: `setup` {callSid, from, to, customParameters}, `prompt`
  {voicePrompt, lang, last}, `dtmf` {digit}, `interrupt`
  {utteranceUntilInterrupt, durationUntilInterruptMs}, `error` {description}.
- Outgoing: `text` {token, last} — `last: true` ends the talk cycle.
  Partial prompts (`last: false`) are ignored until the turn completes.
  DTMF `0` speaks the WhatsApp number.

Files:

| File | What |
| --- | --- |
| `src/server.js` | HTTP + websocket server (`/voice`, `/relay`, `/health`). Only dependency: `ws`. |
| `src/agent.js` | Agent brain: state machine, system prompt, Gemini client, guardrails. |
| `src/catalogue.js` | The 7-product catalogue (copied from the storefront), spoken-price formatting. |
| `test/simulate.mjs` | Conversation Relay simulator + assertions. |

## Run locally

```bash
npm install
npm start            # listens on PORT (default 8080)
npm test             # spawns its own server on a scratch port, 20 assertions
```

The server runs and demos with **no API key** — the deterministic responder
covers prices, comparisons, orders, pre-orders and delivery. Add a Gemini
key only to make free-form questions smarter.

## Environment variables

| Var | Required | Purpose |
| --- | --- | --- |
| `PORT` | no (8080) | Listen port. Hosts inject this. |
| `PUBLIC_HOST` | in production | Public hostname, e.g. `naijaglowhub-hotline.onrender.com`. Used to build the `wss://…/relay` URL in TwiML. Without it, the Host header is used. |
| `RELAY_WSS_URL` | no | Full override for the relay websocket URL. |
| `GEMINI_API_KEY` | no | Google Gemini API key (free tier via Google AI Studio). Enables the LLM layer. Server-side only — never commit it. |
| `GEMINI_MODEL` | no | Defaults to `gemini-2.5-flash`. |

## Wire the Twilio number (once hosted)

1. Deploy this server somewhere with a public HTTPS/WSS URL (see Hosting).
   Set `PUBLIC_HOST` to that hostname (no scheme, no path).
2. Open the [Twilio Console](https://console.twilio.com) → **Phone Numbers**
   → **Manage** → **Active numbers**.
3. Click **+1 872-241-2897**.
4. Under **Voice Configuration** → **A call comes in**, choose **Webhook**,
   enter `https://YOUR-HOST/voice`, and set the method to **HTTP POST**.
5. Click **Save configuration**.
6. Call the number. You should hear the NaijaGlowHub welcome greeting.
   Try: "How much is the GlowPot?", "Do you sell a microwave?",
   "I want to order the GlowBlend Pro."
7. Watch the server logs — every setup, prompt and reply is logged with the
   call SID. Prepared order intents and pre-orders are logged too.

Notes:

- Conversation Relay requires the websocket URL to be `wss://` (TLS).
  Every host below provides TLS automatically.
- The optional SHAKEN/STIR, Voice Integrity, Branded Calling and CNAM
  registrations in the Console are for outbound calling reputation; they
  are not needed for this inbound hotline.
- Before any public launch, add `X-Twilio-Signature` validation on `/voice`
  and the websocket handshake (Twilio's "Configure your WebSocket server"
  guide) so only Twilio can drive the agent. Not required for the hackathon
  demo, but do not skip it for real customers.

## Hosting options (free tiers, websocket servers)

A voice call cannot wait for a cold start: if the server is asleep when
Twilio opens the websocket, the caller hears silence or the session fails
(error 64102). That is the deciding factor.

| Host | Free tier | Websockets | Cold start | Verdict |
| --- | --- | --- | --- | --- |
| **Render** (free web service) | 750 instance-hours/month, no card | Yes | **Sleeps after ~15 min idle; ~30–60s wake** | Workable for the hackathon if warmed up before demo/judging. First call after idle may fail. |
| **Fly.io** | No real free tier anymore; small always-on machine ≈ a few $/month, card required | Yes, excellent | None with `min_machines_running = 1` | Best call quality, but it is paid — conflicts with the no-paid-tools rule unless Dammy approves. |
| **Railway** | One-time trial credit, then Hobby plan ≈ $5/month | Yes | None on paid plan | Same paid caveat as Fly.io; simplest deploy of the three. |

**Recommendation:** start on **Render free** — it is genuinely free and
deploys from this repo with `npm start`. Before recording the demo video
and during the judging window, warm it with a request to `/health` (and
keep it warm with a periodic ping if needed; 750 hours covers a full month
of always-on for one service). If the hotline ever serves real customers,
move to a small always-on machine (Fly.io/Railway) so no caller ever hits
a sleeping server.

Render setup: New → Web Service → connect repo → build command
`npm install`, start command `npm start`, add env vars `PUBLIC_HOST`
(the `*.onrender.com` hostname Render assigns) and optionally
`GEMINI_API_KEY`.

## Status / open decisions

- [x] Server, agent brain, deterministic fallback, test harness (20/20).
- [ ] Hosting choice + deploy (Render free recommended above).
- [ ] Gemini API key (optional; free tier) — server works without it.
- [ ] Wire the number's voice webhook (steps above) and place a live test call.
- [ ] Demo video + Devpost submission (deadline Jan 25, 2027).
