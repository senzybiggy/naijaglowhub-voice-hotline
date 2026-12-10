// Local Conversation Relay simulator + assertions.
//
// Spawns the server on a scratch port (unless BASE_URL is set to an
// already-running server), then plays a scripted call over the websocket
// exactly as Twilio would: setup -> prompt -> text replies.
//
// Run: npm test

import { spawn } from 'node:child_process'
import WebSocket from 'ws'

const PORT = 18080 + Math.floor(Math.random() * 500)
const BASE = process.env.BASE_URL || `http://localhost:${PORT}`
const WS_URL = BASE.replace(/^http/, 'ws') + '/relay'

let passed = 0
let failed = 0
const allReplies = []

function check(name, condition, detail = '') {
  if (condition) { passed++; console.log(`  PASS  ${name}`) }
  else { failed++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}

async function waitForHealth(timeoutMs = 8000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${BASE}/health`)
      if (res.ok) return true
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200))
  }
  return false
}

function connect() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL)
    const pending = []
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString())
      if (pending.length) pending.shift()(msg)
    })
    ws.on('open', () => resolve({
      ws,
      send: (obj) => ws.send(JSON.stringify(obj)),
      nextReply: () => new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error('timed out waiting for reply')), 5000)
        pending.push((msg) => { clearTimeout(timer); res(msg) })
      }),
    }))
    ws.on('error', reject)
  })
}

async function say(call, utterance) {
  const replyPromise = call.nextReply()
  call.send({ type: 'prompt', voicePrompt: utterance, lang: 'en-US', last: true })
  const msg = await replyPromise
  allReplies.push(msg.token ?? '')
  return msg
}

async function main() {
  let child = null
  if (!process.env.BASE_URL) {
    child = spawn('node', ['src/server.js'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, PORT: String(PORT), GEMINI_API_KEY: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child.stdout.on('data', (d) => process.stdout.write(`[server] ${d}`))
    child.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`))
  }

  try {
    console.log(`\nNaijaGlowHub voice hotline — Conversation Relay simulation against ${BASE}\n`)
    check('server health endpoint responds', await waitForHealth())

    // 1. TwiML greeting
    const twimlRes = await fetch(`${BASE}/voice`, { method: 'POST' })
    const twiml = await twimlRes.text()
    check('POST /voice returns ConversationRelay TwiML', twiml.includes('<ConversationRelay'))
    check('welcome greeting is set in TwiML', /welcomeGreeting="[^"]*NaijaGlowHub/.test(twiml), twiml.slice(0, 200))
    check('relay websocket URL ends with /relay', /url="(wss?|ws):\/\/[^"]+\/relay"/.test(twiml))

    const call = await connect()
    call.send({
      type: 'setup', sessionId: 'VXtest', accountSid: 'ACtest',
      callSid: 'CAtest0001', from: '+2348000000000', to: '+18722412897',
      direction: 'inbound', callStatus: 'RINGING', customParameters: {},
    })

    // 2. Price question — correct figure, spoken in words
    let msg = await say(call, 'Hello, how much is the GlowPot?')
    check('reply is a final text token', msg.type === 'text' && msg.last === true)
    check('GlowPot price answered as twenty-three thousand naira', /twenty-three thousand naira/i.test(msg.token), msg.token)

    // 3. Comparison
    msg = await say(call, 'Compare the GlowPot and the rice cooker')
    check('comparison quotes both prices', /twenty-three thousand/i.test(msg.token) && /sixty-five thousand/i.test(msg.token), msg.token)

    // 4. Delivery — approved wording, never free
    msg = await say(call, 'Is delivery free?')
    check('delivery answered with approved wording', msg.token.includes('Delivery is arranged and confirmed when you order on WhatsApp'), msg.token)

    // 5. Unlisted item -> pre-order, no invented price
    msg = await say(call, 'Do you sell a microwave?')
    check('unlisted item routed to pre-order', /pre-order/i.test(msg.token), msg.token)
    check('no price invented for unlisted item', !/₦|naira/i.test(msg.token), msg.token)
    msg = await say(call, 'Yes please')
    check('pre-order handoff gives WhatsApp number', /zero eight zero two/.test(msg.token), msg.token)

    // 6. Interrupt + DTMF handled gracefully (no crash, DTMF 0 answers)
    call.send({ type: 'interrupt', utteranceUntilInterrupt: 'The GlowBlend', durationUntilInterruptMs: 400 })
    const dtmfReply = call.nextReply()
    call.send({ type: 'dtmf', digit: '0' })
    msg = await dtmfReply
    allReplies.push(msg.token ?? '')
    check('interrupt tolerated, DTMF 0 gives WhatsApp number', /zero eight zero two/.test(msg.token), msg.token)

    // 7. Order intent: product -> qty -> name -> area -> confirm -> handoff
    msg = await say(call, 'I want to order the GlowBlend Pro')
    check('order start asks quantity with price', /twenty-five thousand naira/i.test(msg.token) && /how many/i.test(msg.token), msg.token)
    msg = await say(call, 'Two')
    check('order asks for name', /name/i.test(msg.token), msg.token)
    msg = await say(call, 'My name is Adaeze')
    check('order asks delivery area', /area/i.test(msg.token), msg.token)
    msg = await say(call, 'Ikeja, Lagos')
    check('order confirmation summary with correct total (2 x ₦25,000)',
      /fifty thousand naira/i.test(msg.token) && /Adaeze/.test(msg.token) && /Ikeja/.test(msg.token), msg.token)
    check('confirmation asks before finalising', /shall i prepare/i.test(msg.token), msg.token)
    msg = await say(call, 'Yes')
    check('order ends with WhatsApp handoff', /whatsapp/i.test(msg.token) && /zero eight zero two/.test(msg.token), msg.token)
    check('agent does not claim order placed or paid',
      /not placed yet/i.test(msg.token) && !/order (is )?(placed|confirmed)/i.test(msg.token), msg.token)

    // 8. Side question during confirmation (live-test bug, Dec 10):
    //    "is delivery free?" must be answered, then confirmation
    //    re-asked with the order intact and still completable.
    msg = await say(call, 'I want to order the GlowPot')
    msg = await say(call, 'One')
    msg = await say(call, 'My name is Chidi')
    msg = await say(call, 'Surulere, Lagos')
    check('second order reaches confirmation', /shall i prepare/i.test(msg.token), msg.token)
    msg = await say(call, 'Is delivery free?')
    check('delivery question during confirmation gets approved answer',
      msg.token.includes('Delivery is arranged and confirmed when you order on WhatsApp'), msg.token)
    check('confirmation re-asked after side question, details kept',
      /shall i prepare/i.test(msg.token) && /Chidi/.test(msg.token) && /Surulere/.test(msg.token), msg.token)
    msg = await say(call, 'Yes')
    check('order still completable after side question',
      /not placed yet/i.test(msg.token) && /GlowPot/.test(msg.token) && /Chidi/.test(msg.token), msg.token)

    // 9. Price question during quantity collection.
    msg = await say(call, 'I want to order the rice cooker')
    check('rice cooker order asks quantity', /how many/i.test(msg.token), msg.token)
    msg = await say(call, 'How much is the GlowBlend Pro?')
    check('price question during quantity answered correctly',
      /twenty-five thousand naira/i.test(msg.token), msg.token)
    check('quantity re-asked after price question', /how many/i.test(msg.token), msg.token)
    msg = await say(call, 'One')
    check('quantity accepted after side question, name asked', /name/i.test(msg.token), msg.token)
    msg = await say(call, 'Cancel')
    check('cancel during name step is graceful', /cancelled/i.test(msg.token), msg.token)

    // 10. Cancel during confirmation: graceful, no handoff claim.
    msg = await say(call, 'I want to order the baby bag')
    msg = await say(call, 'One')
    msg = await say(call, 'My name is Funke')
    msg = await say(call, 'Yaba, Lagos')
    check('third order reaches confirmation', /shall i prepare/i.test(msg.token), msg.token)
    msg = await say(call, 'No, cancel it')
    check('cancel during confirmation is graceful', /cancelled/i.test(msg.token) && /nothing has been ordered/i.test(msg.token), msg.token)
    check('cancel makes no WhatsApp order handoff claim',
      !/message us on whatsapp/i.test(msg.token) && !/prepared/i.test(msg.token), msg.token)

    // 11. Change quantity during confirmation re-reads the summary.
    msg = await say(call, 'I want to order the solar-ready iron')
    msg = await say(call, 'One')
    msg = await say(call, 'My name is Tunde')
    msg = await say(call, 'Lekki, Lagos')
    msg = await say(call, 'Change quantity to three')
    check('change quantity updates total (3 x ₦26,000) and re-asks confirmation',
      /seventy-eight thousand naira/i.test(msg.token) && /shall i prepare/i.test(msg.token), msg.token)
    msg = await say(call, 'Yes')
    check('changed order completes with new quantity', /3 solar-ready iron/i.test(msg.token), msg.token)

    // 12. Side question during pre-order confirmation.
    msg = await say(call, 'Do you sell a microwave?')
    check('pre-order flow starts again', /pre-order/i.test(msg.token), msg.token)
    msg = await say(call, 'Is delivery free?')
    check('delivery question during pre-order answered, pre-order re-asked',
      msg.token.includes('Delivery is arranged and confirmed when you order on WhatsApp') &&
      /shall i prepare that pre-order/i.test(msg.token), msg.token)
    msg = await say(call, 'Yes please')
    check('pre-order still completable after side question', /zero eight zero two/.test(msg.token), msg.token)

    // 13. Intent switch out of pre-order confirm (live-call bug,
    //     Dec 10 recording): pivot to a catalogue order must start
    //     that order with quantity captured, not loop on yes/no.
    msg = await say(call, 'Do you sell microwaves?')
    check('pre-order offer for microwave', /shall i prepare that pre-order/i.test(msg.token), msg.token)
    msg = await say(call, 'I want to order two GlowBlend Pro')
    check('pivot from pre-order starts GlowBlend order, switch acknowledged',
      /GlowBlend Pro/i.test(msg.token) && /instead/i.test(msg.token) && /drop the microwave/i.test(msg.token), msg.token)
    check('quantity captured on pivot, name asked (not quantity again)',
      /2 GlowBlend Pro/i.test(msg.token) && /your name/i.test(msg.token) && !/how many/i.test(msg.token), msg.token)
    msg = await say(call, 'My name is Dammy')
    msg = await say(call, 'Lekki, Lagos')
    check('pivoted order reaches confirmation with correct total',
      /fifty thousand naira/i.test(msg.token) && /shall i prepare/i.test(msg.token), msg.token)
    msg = await say(call, 'Yes')
    check('pivoted order completes with WhatsApp handoff',
      /not placed yet/i.test(msg.token) && /zero eight zero two/.test(msg.token), msg.token)

    // 14. "No" at pre-order confirm exits gracefully to open chat.
    msg = await say(call, 'Do you sell microwaves?')
    check('pre-order offer again', /shall i prepare that pre-order/i.test(msg.token), msg.token)
    msg = await say(call, 'No')
    check('no at pre-order confirm exits gracefully',
      /no problem/i.test(msg.token) && /what else can i help/i.test(msg.token), msg.token)
    msg = await say(call, 'How much is the GlowPot?')
    check('price question works immediately after pre-order exit',
      /twenty-three thousand naira/i.test(msg.token), msg.token)

    // 15. Product switch during order confirmation.
    msg = await say(call, 'I want to order the GlowBlend Pro')
    msg = await say(call, 'One')
    msg = await say(call, 'My name is Ada')
    msg = await say(call, 'Ikeja, Lagos')
    check('order reaches confirmation before switch', /shall i prepare/i.test(msg.token), msg.token)
    msg = await say(call, 'Actually I want to order the GlowPot instead')
    check('switch at confirmation changes product and total, re-asks',
      /GlowPot/i.test(msg.token) && /twenty-three thousand naira/i.test(msg.token) &&
      /shall i prepare/i.test(msg.token) && /Ada/.test(msg.token), msg.token)
    msg = await say(call, 'Yes')
    check('switched order completes for the new product',
      /not placed yet/i.test(msg.token) && /GlowPot/.test(msg.token), msg.token)

    // 16. Explicit pre-order intent during an order switches flows;
    //     a mere inquiry ("do you sell...?") does not.
    msg = await say(call, 'I want to order the GlowPot')
    check('order starts before pre-order pivot', /how many/i.test(msg.token), msg.token)
    msg = await say(call, 'Actually, I want to pre-order a microwave instead')
    check('explicit pre-order pivot drops order, offers pre-order',
      /drop the GlowPot order/i.test(msg.token) && /shall i prepare that pre-order/i.test(msg.token), msg.token)
    msg = await say(call, 'No thanks')
    check('pre-order pivot can be declined gracefully', /no problem/i.test(msg.token), msg.token)

    // 17. First-turn greeting (caller barges in over welcomeGreeting
    //     with "hello?") restarts short, without repeating the full
    //     welcome. Fresh connection = fresh agent.
    const call2 = await connect()
    call2.send({
      type: 'setup', sessionId: 'VXtest2', accountSid: 'ACtest',
      callSid: 'CAtest0002', from: '+2348000000000', to: '+18722412897',
      direction: 'inbound', callStatus: 'RINGING', customParameters: {},
    })
    msg = await say(call2, 'Hello?')
    check('first-turn greeting is a short restart, no duplicated welcome',
      /welcome to NaijaGlowHub/i.test(msg.token) && /what are you looking for/i.test(msg.token) &&
      !/seven products/i.test(msg.token), msg.token)
    call2.ws.close()

    // 18. Global guardrail across the whole call
    check('no "free delivery" anywhere in replies', !allReplies.some((r) => /free delivery|delivery is free/i.test(r)))

    call.ws.close()
  } finally {
    if (child) child.kill()
  }

  console.log(`\n${passed} passed, ${failed} failed\n`)
  process.exit(failed ? 1 : 0)
}

main().catch((err) => { console.error(err); process.exit(1) })
