// NaijaGlowHub voice ordering hotline — Twilio Conversation Relay backend.
//
//   POST /voice   Twilio voice webhook -> TwiML <Connect><ConversationRelay>
//   WS   /relay   Conversation Relay websocket (setup/prompt/interrupt/dtmf)
//   GET  /health  liveness probe for the host
//
// Protocol shapes verified against Twilio docs (Dec 10, 2026):
// https://www.twilio.com/docs/voice/conversationrelay/websocket-messages
// Incoming: setup {callSid, from, to, customParameters}, prompt
// {voicePrompt, lang, last}, dtmf {digit}, interrupt
// {utteranceUntilInterrupt, durationUntilInterruptMs}, error {description}.
// Outgoing: text {token, last} — last:true ends the talk cycle.

import http from 'node:http'
import { WebSocketServer } from 'ws'
import { VoiceAgent, WELCOME_GREETING } from './agent.js'
import { PRODUCTS } from './catalogue.js'

const PORT = Number(process.env.PORT || 8080)

function xmlEscape(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** Public wss:// URL Twilio should connect back to. Env wins; else Host header. */
function relayUrl(req) {
  if (process.env.RELAY_WSS_URL) return process.env.RELAY_WSS_URL
  const host = process.env.PUBLIC_HOST || req.headers.host || `localhost:${PORT}`
  const proto = process.env.PUBLIC_HOST
    ? 'wss'
    : (req.headers['x-forwarded-proto'] === 'https' ? 'wss' : 'ws')
  return `${proto}://${host}/relay`
}

function twiml(req) {
  const hints = PRODUCTS.map((p) => p.shortName ?? p.name).join(',')
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <ConversationRelay url="${xmlEscape(relayUrl(req))}"
      welcomeGreeting="${xmlEscape(WELCOME_GREETING)}"
      dtmfDetection="true"
      interruptible="true"
      language="en-US"
      hints="${xmlEscape(hints)}" />
  </Connect>
</Response>`
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost')
  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    return res.end(JSON.stringify({ ok: true, service: 'naijaglowhub-voice-hotline' }))
  }
  if (url.pathname === '/voice' && (req.method === 'POST' || req.method === 'GET')) {
    // Drain the webhook body (Twilio form params) — not needed for TwiML.
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/xml' })
      res.end(twiml(req))
    })
    return
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' })
  res.end('Not found')
})

const wss = new WebSocketServer({ server, path: '/relay' })

wss.on('connection', (ws, req) => {
  const agent = new VoiceAgent()
  let callSid = 'unknown'
  console.log(`[relay] websocket connected from ${req.socket.remoteAddress}; llm=${agent.llmEnabled ? agent.geminiModel : 'fallback'}`)

  const sendText = (token) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'text', token, last: true }))
  }

  ws.on('message', async (raw) => {
    let msg
    try { msg = JSON.parse(raw.toString()) } catch {
      console.error('[relay] non-JSON message ignored')
      return
    }
    switch (msg.type) {
      case 'setup':
        callSid = msg.callSid || callSid
        console.log(`[relay] setup callSid=${callSid} from=${msg.from} to=${msg.to} direction=${msg.direction}`)
        // welcomeGreeting in TwiML is spoken by Twilio; nothing to send here.
        break
      case 'prompt': {
        if (msg.last === false) break // partial transcript; wait for the full turn
        const utterance = msg.voicePrompt ?? ''
        console.log(`[relay] prompt callSid=${callSid}: ${JSON.stringify(utterance)}`)
        try {
          const reply = await agent.respond(utterance)
          console.log(`[relay] reply callSid=${callSid}: ${JSON.stringify(reply)}`)
          sendText(reply)
        } catch (err) {
          console.error('[relay] agent error:', err)
          sendText('Sorry, something went wrong on my side. Please try again, or message us on WhatsApp.')
        }
        break
      }
      case 'interrupt':
        // Caller barged in over TTS. Twilio already stopped playback;
        // just note what was heard and wait for the next prompt.
        console.log(`[relay] interrupt callSid=${callSid} heard=${JSON.stringify(msg.utteranceUntilInterrupt ?? '')}`)
        break
      case 'dtmf': {
        console.log(`[relay] dtmf callSid=${callSid} digit=${msg.digit}`)
        if (msg.digit === '0') {
          sendText('You can reach the NaijaGlowHub team on WhatsApp at zero eight zero two, five zero nine, one zero five four. Or keep talking to me here.')
        }
        break
      }
      case 'error':
        console.error(`[relay] conversation relay error callSid=${callSid}: ${msg.description}`)
        break
      default:
        console.log(`[relay] unhandled message type=${msg.type} callSid=${callSid}`)
    }
  })

  ws.on('close', (code) => console.log(`[relay] websocket closed callSid=${callSid} code=${code}`))
  ws.on('error', (err) => console.error(`[relay] websocket error callSid=${callSid}:`, err.message))
})

server.listen(PORT, () => {
  console.log(`[server] NaijaGlowHub voice hotline listening on :${PORT} (POST /voice, WS /relay, GET /health)`)
  console.log(`[server] LLM: ${process.env.GEMINI_API_KEY ? `Gemini (${process.env.GEMINI_MODEL || 'gemini-2.5-flash'})` : 'deterministic fallback (no GEMINI_API_KEY set)'}`)
})
