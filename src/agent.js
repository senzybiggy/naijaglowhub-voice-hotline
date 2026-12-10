// The NaijaGlowHub voice agent brain.
//
// Two layers, one set of hard rules:
//  1. A deterministic state machine that owns the structured flows
//     (order intent collection, pre-order routing, delivery answer,
//     comparisons, price answers). It needs no API key and is what the
//     test harness exercises.
//  2. An optional Gemini layer for free-form questions when
//     GEMINI_API_KEY is set. Its replies pass a guardrail filter; any
//     reply that breaks a hard rule is discarded in favour of the
//     deterministic answer.
//
// HARD RULES (mirrored from the agent storefront, Dec 4 2026):
//  - Only the 7 listed products have prices. Never invent a price,
//    availability or specification for anything else.
//  - Anything home-related that is not listed is PRE-ORDER via WhatsApp;
//    the team confirms price and timeline there.
//  - Delivery is NEVER free. Approved wording only (DELIVERY_ANSWER).
//  - The agent prepares an order intent; it never claims an order is
//    placed or paid. WhatsApp completes the order.

import { PRODUCTS, STORE, DELIVERY_ANSWER, spokenNaira, displayNaira, findProducts } from './catalogue.js'

export const WELCOME_GREETING =
  `Hello, and welcome to ${STORE.name}. I can tell you our prices, compare products, ` +
  `or help you prepare an order. What are you looking for today?`

export function buildSystemPrompt() {
  const catalogue = PRODUCTS
    .map((p) => `- ${p.name}: ${displayNaira(p.price)} (${spokenNaira(p.price)}). ${p.description}`)
    .join('\n')
  return `You are the voice assistant for ${STORE.name}, a Nigerian home-appliances store, speaking with a caller on the phone.

CATALOGUE — the only products and prices that exist:
${catalogue}

HARD RULES:
- Answer ONLY from the catalogue above. Never invent a product, price, specification, stock level or timeline.
- If the caller asks about anything home-related that is not in the catalogue, explain it can be pre-ordered: they message the team on WhatsApp at ${STORE.whatsappDisplay}, say what they need, and the team confirms the price and how long it will take. Never quote a price for an unlisted item.
- Delivery is never free. If asked about delivery, say exactly: "${DELIVERY_ANSWER}"
- You prepare order intents only. Never say an order is placed, confirmed or paid. Orders are completed on WhatsApp at ${STORE.whatsappDisplay}.
- Voice style: short sentences. One or two sentences per reply. Speak prices in words, for example "twenty-three thousand naira". Speak the WhatsApp number digit by digit: ${STORE.whatsappSpoken}.
- If you do not know, say so plainly and offer the WhatsApp number.`
}

const NUMBER_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 }

function parseQuantity(text) {
  const t = text.toLowerCase()
  const digit = t.match(/\b(\d{1,2})\b/)
  if (digit) return Math.min(Math.max(Number(digit[1]), 1), 99)
  for (const [word, n] of Object.entries(NUMBER_WORDS)) {
    if (new RegExp(`\\b${word}\\b`).test(t)) return n
  }
  return null
}

function extractPreorderItem(text) {
  const t = text.toLowerCase().replace(/[?.!,]+$/, '').trim()
  const patterns = [
    /do you (?:sell|have|stock|carry|offer)\s+(?:a |an |the )?(.+)$/,
    /can you (?:get|source|find|order|supply)\s+(?:a |an |the )?(.+)$/,
    /(?:looking|searching) for\s+(?:a |an |the )?(.+)$/,
    /i (?:really )?(?:need|want)\s+(?:a |an |the )?(.+)$/,
    /how much (?:is|for)\s+(?:a |an |the )?(.+)$/,
  ]
  for (const re of patterns) {
    const m = t.match(re)
    if (m) {
      const item = m[1].replace(/\s+(please|for me)$/, '').trim()
      if (item && item.length <= 80 && !/\b(price|cost|delivery|deliver|whatsapp|number)\b/.test(item)) return item
    }
  }
  return null
}

function catalogueListSpoken() {
  return PRODUCTS.map((p) => `${p.shortName ?? p.name}, ${spokenNaira(p.price)}`).join('. ')
}

/** Guardrail: reject any LLM reply that breaks a hard rule. */
export function violatesRules(reply) {
  const t = reply.toLowerCase()
  if (/free delivery|delivery is free|free shipping/.test(t)) return 'free-delivery claim'
  if (/order (is )?(placed|confirmed)|payment (received|confirmed)|you have paid/.test(t)) return 'claims order/payment completed'
  // Any naira figure must be a catalogue price or a plausible multiple total.
  const allowed = new Set(PRODUCTS.map((p) => p.price))
  for (const p of PRODUCTS) for (let q = 2; q <= 10; q++) allowed.add(p.price * q)
  for (const m of reply.matchAll(/₦\s?([\d,]+)/g)) {
    if (!allowed.has(Number(m[1].replace(/,/g, '')))) return `unlisted price ₦${m[1]}`
  }
  return null
}

export class VoiceAgent {
  constructor({ geminiApiKey = process.env.GEMINI_API_KEY, geminiModel = process.env.GEMINI_MODEL || 'gemini-2.5-flash' } = {}) {
    this.geminiApiKey = geminiApiKey || null
    this.geminiModel = geminiModel
    this.history = [] // {role: 'user'|'model', text}
    this.order = null // {product, qty, name, area, step}
    this.preorder = null // {item, step}
  }

  get llmEnabled() { return Boolean(this.geminiApiKey) }

  /** Main entry: caller utterance -> spoken reply (string). */
  async respond(utterance) {
    const text = String(utterance ?? '').trim()
    if (!text) return 'Sorry, I did not catch that. Could you say it again?'
    const reply = await this.route(text)
    this.history.push({ role: 'user', text }, { role: 'model', text: reply })
    return reply
  }

  async route(text) {
    const t = text.toLowerCase()

    // --- Active structured flows own the conversation until done. ---
    if (this.order) return this.continueOrder(text, t)
    if (this.preorder) return this.continuePreorder(text, t)

    // Delivery: exactly the approved sentence, always.
    if (/\b(deliver|delivery|shipping|dispatch)\b/.test(t)) {
      return `${DELIVERY_ANSWER} Would you like to hear our products, or prepare an order?`
    }

    // Contact / WhatsApp.
    if (/\b(whatsapp|contact|phone number|reach you|talk to someone|human|agent)\b/.test(t) && !findProducts(text).length) {
      return `You can reach the ${STORE.name} team on WhatsApp at ${STORE.whatsappSpoken}. That is ${STORE.whatsappDisplay}. Is there a product I can help with first?`
    }

    const mentioned = findProducts(text)

    // Comparison of two listed products.
    if (/\b(compare|difference|versus|vs|better|which)\b/.test(t) && mentioned.length >= 2) {
      const [a, b] = mentioned
      const cheaper = a.price === b.price ? null : (a.price < b.price ? a : b)
      const priceLine = cheaper
        ? `On price, the ${cheaper.shortName ?? cheaper.name} is cheaper, at ${spokenNaira(cheaper.price)}.`
        : `Both cost the same, ${spokenNaira(a.price)}.`
      return `The ${a.shortName ?? a.name} is ${spokenNaira(a.price)}. ${a.oneLiner} ` +
        `The ${b.shortName ?? b.name} is ${spokenNaira(b.price)}. ${b.oneLiner} ${priceLine} Which one sounds right for you?`
    }

    // Order intent start: order verb + a listed product.
    const orderVerb = /\b(order|buy|purchase|get me|i want|i need|i would like|i'd like)\b/.test(t)
    const questionOnly = /\b(how much|price|cost|tell me|what is)\b/.test(t)
    if (mentioned.length >= 1 && orderVerb && !questionOnly) {
      const product = mentioned[0]
      const qty = parseQuantity(text)
      this.order = { product, qty, name: null, area: null, step: qty ? 'name' : 'qty' }
      return qty
        ? `Great choice. ${qty} ${product.shortName ?? product.name}, at ${spokenNaira(product.price)} each. May I have your name, please?`
        : `Great choice. The ${product.shortName ?? product.name} is ${spokenNaira(product.price)}. How many would you like?`
    }

    // Price / product question about a listed product.
    if (mentioned.length >= 1) {
      const lines = mentioned.map((p) => `The ${p.shortName ?? p.name} is ${spokenNaira(p.price)}. ${p.oneLiner}`)
      return `${lines.join(' ')} Would you like to order one, or hear about another product?`
    }

    // Catalogue listing.
    if (/\b(what do you (sell|have)|products|catalogue|catalog|list|range)\b/.test(t)) {
      return `We have seven products with listed prices. ${catalogueListSpoken()}. Which one would you like to know more about?`
    }

    // Unlisted item -> pre-order lane. Never a price.
    const item = extractPreorderItem(text)
    if (item) {
      this.preorder = { item, step: 'confirm' }
      return `We do not list the ${item} in our priced catalogue, so I cannot quote a price for it. ` +
        `But you can pre-order it. The team will confirm the price and how long it will take on WhatsApp. ` +
        `Shall I prepare that pre-order request for the ${item}?`
    }

    // Greeting.
    if (/^(hi|hello|hey|good (morning|afternoon|evening))\b/.test(t)) {
      return `Hello, and welcome to ${STORE.name}. Ask me about any of our seven products, or tell me what you would like to order.`
    }

    // Free-form: Gemini if configured, else a helpful deterministic fallback.
    if (this.llmEnabled) {
      const llmReply = await this.askGemini(text).catch((err) => {
        console.error('[agent] Gemini error, falling back:', err.message)
        return null
      })
      if (llmReply && !violatesRules(llmReply)) return llmReply
      if (llmReply) console.error('[agent] Gemini reply rejected by guardrail:', violatesRules(llmReply))
    }
    return `I can help with our seven listed products, their prices, comparisons, and preparing an order. ` +
      `For anything else, the team is on WhatsApp at ${STORE.whatsappSpoken}. What are you looking for?`
  }

  continueOrder(text, t) {
    const o = this.order
    if (/\b(cancel|stop|never ?mind|forget it)\b/.test(t)) {
      this.order = null
      return 'No problem, I have cancelled that. Is there anything else I can help with?'
    }
    switch (o.step) {
      case 'qty': {
        const qty = parseQuantity(text)
        if (!qty) return 'Sorry, how many would you like? Please say a number, like one or two.'
        o.qty = qty
        o.step = 'name'
        return `${qty} it is. May I have your name, please?`
      }
      case 'name': {
        o.name = text.replace(/^(my name is|i am|i'm|this is)\s+/i, '').replace(/[.!]+$/, '').trim()
        o.step = 'area'
        return `Thank you, ${o.name}. Which area should delivery go to? For example, Ikeja in Lagos.`
      }
      case 'area': {
        o.area = text.replace(/^(i live in|i am in|i'm in|delivery to|to)\s+/i, '').replace(/[.!]+$/, '').trim()
        o.step = 'confirm'
        const total = o.product.price * o.qty
        return `Let me confirm. ${o.qty} ${o.product.shortName ?? o.product.name}, at ${spokenNaira(o.product.price)} each. ` +
          `Total, ${spokenNaira(total)}. Name, ${o.name}. Delivery area, ${o.area}. ` +
          `${DELIVERY_ANSWER} Shall I prepare this order for WhatsApp? Please say yes or no.`
      }
      case 'confirm': {
        if (/\b(yes|yeah|yep|correct|confirm|go ahead|please do)\b/.test(t)) {
          const total = o.product.price * o.qty
          const summary = `${o.qty} ${o.product.name}, total ${displayNaira(total)}, name ${o.name}, area ${o.area}`
          console.log(`[agent] ORDER INTENT prepared: ${summary}`)
          this.order = null
          return `Your order is prepared, but not placed yet. To complete it, message us on WhatsApp at ${STORE.whatsappSpoken}, ` +
            `and send: ${o.qty} ${o.product.shortName ?? o.product.name}, name ${o.name}, delivery area ${o.area}. ` +
            `The team will confirm your order and delivery there. Thank you for calling ${STORE.name}.`
        }
        if (/\b(no|not yet|wait)\b/.test(t)) {
          this.order = null
          return 'No problem. Nothing has been ordered. Is there anything else I can help with?'
        }
        return 'Please say yes to prepare the order for WhatsApp, or no to cancel.'
      }
      default:
        this.order = null
        return 'Sorry, something went wrong. What would you like to order?'
    }
  }

  continuePreorder(text, t) {
    const p = this.preorder
    if (/\b(yes|yeah|yep|please|go ahead|okay|ok)\b/.test(t)) {
      console.log(`[agent] PRE-ORDER request prepared: ${p.item}`)
      this.preorder = null
      return `To send the pre-order, message us on WhatsApp at ${STORE.whatsappSpoken}, and say you would like to pre-order the ${p.item}. ` +
        `The team will confirm the price and how long it will take, and take your pre-order there. Is there anything else?`
    }
    this.preorder = null
    return `No problem. Remember, anything home-related that is not in our catalogue can be pre-ordered on WhatsApp at ${STORE.whatsappSpoken}. What else can I help with?`
  }

  /** Gemini generateContent call. Throws on HTTP/network failure. */
  async askGemini(text) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${this.geminiModel}:generateContent`
    const contents = [
      ...this.history.slice(-10).map((h) => ({ role: h.role, parts: [{ text: h.text }] })),
      { role: 'user', parts: [{ text }] },
    ]
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.geminiApiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: buildSystemPrompt() }] },
        contents,
        generationConfig: { temperature: 0.3, maxOutputTokens: 220 },
      }),
      signal: AbortSignal.timeout(8000),
    })
    if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`)
    const data = await res.json()
    const reply = data?.candidates?.[0]?.content?.parts?.map((p) => p.text).join(' ').trim()
    if (!reply) throw new Error('Gemini returned no text')
    return reply
  }
}
