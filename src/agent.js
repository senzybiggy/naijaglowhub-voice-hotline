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
    /i (?:really )?(?:want|need|would like|'d like) to (?:order|buy|pre-?order|get)\s+(?:a |an |the )?(.+)$/,
    /(?:pre-?order|order|buy|get me)\s+(?:a |an |the )?(.+)$/,
    /i (?:really )?(?:need|want)\s+(?:a |an |the )?(.+)$/,
    /how much (?:is|for)\s+(?:a |an |the )?(.+)$/,
  ]
  for (const re of patterns) {
    const m = t.match(re)
    if (m) {
      let item = m[1].replace(/\s+(please|for me|instead)$/, '').trim()
      // "order two microwaves" -> "microwaves" (quantity is not part of the item)
      item = item.replace(/^(?:one|two|three|four|five|six|seven|eight|nine|ten|\d{1,2})\s+/, '')
      if (!item || item.length > 80) continue
      // Reject non-items: infinitives ("i want to order"), pronouns
      // ("i want it"), bare quantities ("i want two" at the qty step).
      if (/^to\b/.test(item)) continue
      if (/^(it|that|this|one|some|any|them)$/.test(item)) continue
      if (item.split(/\s+/).every((w) => w in NUMBER_WORDS || /^\d+$/.test(w))) continue
      if (/\b(price|cost|delivery|deliver|whatsapp|number)\b/.test(item)) continue
      return item
    }
  }
  return null
}

function isQuestion(text) {
  const t = text.trim().toLowerCase()
  const words = t.split(/\s+/).filter(Boolean)
  if (words.length < 3) return false
  return t.endsWith('?') ||
    /^(what|how|where|when|why|who|which|is|are|do|does|did|can|could|will|would)\b/.test(t)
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
    const orderIntent = this.detectOrderIntent(text, t)
    if (orderIntent) {
      return this.startOrderReply(orderIntent.product, orderIntent.qty, 'Great choice. ')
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
    if (item) return this.preorderOfferReply(item)

    // Greeting. On the first turn Twilio has already spoken the
    // welcomeGreeting; if the caller barged in with "hello?" during
    // it, restart cleanly with a short greeting instead of repeating
    // the full welcome (overlap heard in the Dec 10 live recording).
    if (/^(hi|hello|hey|good (morning|afternoon|evening))\b/.test(t)) {
      if (this.history.length === 0) {
        return `Hello, and welcome to ${STORE.name}. What are you looking for today?`
      }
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

  /** The question the current structured flow is waiting on, re-asked
   *  verbatim after any side question so collected details are kept. */
  pendingPrompt() {
    if (this.order) {
      const o = this.order
      switch (o.step) {
        case 'qty': return `Back to your order: how many ${o.product.shortName ?? o.product.name} would you like?`
        case 'name': return 'Back to your order: may I have your name, please?'
        case 'area': return 'Back to your order: which area should delivery go to?'
        case 'confirm': return `Back to your order: ${o.qty} ${o.product.shortName ?? o.product.name}, ` +
          `total ${spokenNaira(o.product.price * o.qty)}, name ${o.name}, delivery area ${o.area}. ` +
          'Shall I prepare this order for WhatsApp? Please say yes or no.'
      }
    }
    if (this.preorder) {
      return `Back to the pre-order: shall I prepare that pre-order request for the ${this.preorder.item}? Please say yes or no.`
    }
    return 'What would you like to do?'
  }

  confirmSummary() {
    const o = this.order
    const total = o.product.price * o.qty
    return `Let me confirm. ${o.qty} ${o.product.shortName ?? o.product.name}, at ${spokenNaira(o.product.price)} each. ` +
      `Total, ${spokenNaira(total)}. Name, ${o.name}. Delivery area, ${o.area}. ` +
      `${DELIVERY_ANSWER} Shall I prepare this order for WhatsApp? Please say yes or no.`
  }

  /**
   * Deterministic answer to a recognisable side question asked in the
   * middle of a structured flow, or null if the utterance is not one.
   * Delivery / price / WhatsApp / unlisted-item answers never go to the
   * LLM, so the hard rules hold by construction.
   */
  explicitSideAnswer(text, t) {
    const mentioned = findProducts(text)

    // Delivery cost / free delivery / timing.
    if (/\b(deliver|delivery|shipping|dispatch)\b/.test(t) &&
        (/\b(free|cost|charges?|fee|how|when|is|are|do|does|can|could|will)\b/.test(t) || t.includes('?'))) {
      return DELIVERY_ANSWER
    }

    // Running total of the order being collected.
    if (/\btotal\b/.test(t) && this.order?.qty) {
      const o = this.order
      return `The total for ${o.qty} ${o.product.shortName ?? o.product.name} is ${spokenNaira(o.product.price * o.qty)}, before delivery.`
    }

    // WhatsApp / contact / human.
    if (/\b(whatsapp|contact|phone number|reach you|talk to someone|human)\b/.test(t)) {
      return `You can reach the ${STORE.name} team on WhatsApp at ${STORE.whatsappSpoken}. That is ${STORE.whatsappDisplay}.`
    }

    // Opening hours: not data we hold, so say so and route to WhatsApp.
    if (/\b(opening hours|what time|when do you (open|close)|are you open)\b/.test(t)) {
      return `I do not have the shop's opening hours. The team can confirm on WhatsApp at ${STORE.whatsappSpoken}.`
    }

    // What can you do?
    if (/\b(what can you do|how can you help|what do you do)\b/.test(t)) {
      return 'I can tell you our prices, compare products, help you prepare an order, or set up a pre-order for anything home-related that is not in our catalogue.'
    }

    // Catalogue listing.
    if (/\b(what do you (sell|have|stock)|what products|list (of )?products|catalogue|catalog)\b/.test(t)) {
      return `We have seven products with listed prices. ${catalogueListSpoken()}.`
    }

    // Comparison of two listed products.
    if (/\b(compare|difference|versus|vs|better|which)\b/.test(t) && mentioned.length >= 2) {
      const [a, b] = mentioned
      const cheaper = a.price === b.price ? null : (a.price < b.price ? a : b)
      const priceLine = cheaper
        ? `On price, the ${cheaper.shortName ?? cheaper.name} is cheaper, at ${spokenNaira(cheaper.price)}.`
        : `Both cost the same, ${spokenNaira(a.price)}.`
      return `The ${a.shortName ?? a.name} is ${spokenNaira(a.price)}. ${a.oneLiner} ` +
        `The ${b.shortName ?? b.name} is ${spokenNaira(b.price)}. ${b.oneLiner} ${priceLine}`
    }

    // Price / product question. "How much is it?" means the product in
    // the current order; in a pre-order there is never a price to quote.
    if (/\b(how much|price|cost|tell me about|what is|what's)\b/.test(t)) {
      if (mentioned.length >= 1) {
        return mentioned.map((p) => `The ${p.shortName ?? p.name} is ${spokenNaira(p.price)}. ${p.oneLiner}`).join(' ')
      }
      if (/\b(it|that|this)\b/.test(t) && this.order) {
        const p = this.order.product
        return `The ${p.shortName ?? p.name} is ${spokenNaira(p.price)}.`
      }
      if (this.preorder) {
        return `I cannot quote a price for the ${this.preorder.item}. The team will confirm the price and how long it will take on WhatsApp.`
      }
    }

    // Unlisted item: pre-order routing info only. The current flow is
    // NOT replaced, so an order in progress is never abandoned.
    if (mentioned.length === 0 &&
        /\b(do you (sell|have|stock|carry|offer)|can you (get|source|find|supply)|how much (is|for)|looking for|searching for)\b/.test(t)) {
      const item = extractPreorderItem(text)
      if (item) {
        return `We do not list the ${item} in our priced catalogue, so I cannot quote a price for it. ` +
          `But it can be pre-ordered: message the team on WhatsApp at ${STORE.whatsappSpoken}, ` +
          'say what you need, and they will confirm the price and how long it will take.'
      }
    }

    return null
  }

  /**
   * Answer a side question (deterministic first, Gemini behind the
   * guardrail filter for anything else that is clearly a question),
   * then re-ask the pending prompt. Returns null when the utterance
   * is not a side question and should be consumed as the answer.
   * `generic: false` skips the free-form fallback for steps whose
   * answer can itself be phrased as a question ("Can I have two?").
   */
  async sideQuestionReply(text, t, { generic = true } = {}) {
    const explicit = this.explicitSideAnswer(text, t)
    if (explicit) return `${explicit} ${this.pendingPrompt()}`
    if (!generic || !isQuestion(text)) return null
    if (this.llmEnabled) {
      const llmReply = await this.askGemini(text).catch((err) => {
        console.error('[agent] Gemini error, falling back:', err.message)
        return null
      })
      if (llmReply && !violatesRules(llmReply)) return `${llmReply} ${this.pendingPrompt()}`
      if (llmReply) console.error('[agent] Gemini reply rejected by guardrail:', violatesRules(llmReply))
    }
    return `I do not have that information, but the team can help on WhatsApp at ${STORE.whatsappSpoken}. ${this.pendingPrompt()}`
  }

  /**
   * Change requests inside an order ("change quantity to three",
   * "make it two instead", "switch to the GlowPot", "change name to
   * Ada", "change area to Lekki"). Returns a reply, or null.
   */
  orderChangeReply(text, t) {
    const o = this.order
    const afterChange = (what) => {
      if (o.step === 'confirm') return `Updated: ${what}. ${this.confirmSummary()}`
      if (o.step === 'qty' && o.qty) { o.step = 'name'; return `Updated: ${what}. May I have your name, please?` }
      return `Updated: ${what}. ${this.pendingPrompt()}`
    }

    if (/\b(change|adjust|update|make it|instead)\b/.test(t)) {
      const nameChange = t.match(/\b(?:change|update)\b.*\bname\b.*\bto\s+(.+)$/)
      if (nameChange) {
        o.name = nameChange[1].replace(/[.!?]+$/, '').trim()
        if (o.step === 'name') o.step = 'area'
        return afterChange(`name, ${o.name}`)
      }
      const areaChange = t.match(/\b(?:change|update)\b.*\b(?:area|address)\b.*\bto\s+(.+)$/)
      if (areaChange) {
        o.area = areaChange[1].replace(/[.!?]+$/, '').trim()
        if (o.step === 'area') o.step = 'confirm'
        return o.step === 'confirm'
          ? `Updated: delivery area, ${o.area}. ${this.confirmSummary()}`
          : afterChange(`delivery area, ${o.area}`)
      }
      const qtyChange = /\b(?:change|adjust|update)\b.*\b(?:quantity|qty|number)\b/.test(t) ||
        /\bmake it\s+(?:one|two|three|four|five|six|seven|eight|nine|ten|\d{1,2})\b/.test(t) ||
        /\b(?:one|two|three|four|five|six|seven|eight|nine|ten|\d{1,2})\s+instead\b/.test(t)
      if (qtyChange) {
        const qty = parseQuantity(text)
        if (qty) { o.qty = qty; return afterChange(`${qty} ${o.product.shortName ?? o.product.name}`) }
      }
      if (/\b(change|switch|swap)\b/.test(t)) {
        const mentioned = findProducts(text).filter((p) => p.id !== o.product.id)
        if (mentioned.length >= 1) {
          o.product = mentioned[0]
          return afterChange(`${o.product.shortName ?? o.product.name}, at ${spokenNaira(o.product.price)} each`)
        }
      }
    }
    return null
  }

  /**
   * Clear order intent for a catalogue product: order verb + listed
   * product, not a price question, not negated, not a comparison.
   * Returns {product, qty} or null. This takes precedence over
   * yes/no parsing in confirm states (live-call bug, Dec 10: a pivot
   * to "order two GlowBlend Pro" was swallowed by pre-order yes/no).
   */
  detectOrderIntent(text, t) {
    const mentioned = findProducts(text)
    if (mentioned.length === 0) return null
    if (/\b(how much|price|cost|tell me|what is)\b/.test(t)) return null
    if (/\b(compare|difference|versus|vs|better|which)\b/.test(t) && mentioned.length >= 2) return null
    if (/\b(don't|do not|never|not)\b[^.]*\b(order|buy|want|need)\b/.test(t)) return null
    if (/\bi (?:want|need|would like|'d like) to (?:know|ask|hear|see|check|find out)\b/.test(t)) return null
    const orderVerb = /\b(order|buy|purchase|get me|i want|i need|i would like|i'd like)\b/.test(t)
    if (!orderVerb) return null
    return { product: mentioned[0], qty: parseQuantity(text) }
  }

  /**
   * Explicit pre-order intent for an unlisted item ("pre-order a
   * microwave", "I want a freezer instead"). Mere inquiries ("do you
   * sell microwaves?") are NOT intent switches — those stay side
   * questions so an order in progress survives them.
   */
  detectPreorderIntent(text, t) {
    if (findProducts(text).length > 0) return null
    if (/\b(don't|do not|never|not)\b[^.]*\b(order|buy|want|need|pre-?order)\b/.test(t)) return null
    const explicit = /\bpre-?order\b/.test(t) ||
      /\b(order|buy|get me)\b/.test(t) ||
      /\bi (?:really )?(?:want|need|would like|'d like)\b/.test(t)
    if (!explicit) return null
    return extractPreorderItem(text)
  }

  /** Start (or restart) an order flow; qty already captured if stated. */
  startOrderReply(product, qty, prefix = '') {
    this.preorder = null
    this.order = { product, qty, name: null, area: null, step: qty ? 'name' : 'qty' }
    return prefix + (qty
      ? `${qty} ${product.shortName ?? product.name}, at ${spokenNaira(product.price)} each. May I have your name, please?`
      : `The ${product.shortName ?? product.name} is ${spokenNaira(product.price)}. How many would you like?`)
  }

  preorderOfferReply(item, prefix = '') {
    this.order = null
    this.preorder = { item, step: 'confirm' }
    return prefix +
      `We do not list the ${item} in our priced catalogue, so I cannot quote a price for it. ` +
      `But you can pre-order it. The team will confirm the price and how long it will take on WhatsApp. ` +
      `Shall I prepare that pre-order request for the ${item}?`
  }

  preorderHandoffReply() {
    const { item } = this.preorder
    console.log(`[agent] PRE-ORDER request prepared: ${item}`)
    this.preorder = null
    return `To send the pre-order, message us on WhatsApp at ${STORE.whatsappSpoken}, and say you would like to pre-order the ${item}. ` +
      `The team will confirm the price and how long it will take, and take your pre-order there. Is there anything else?`
  }

  /**
   * Intent switching from inside a structured flow. A clear new
   * intent abandons the current flow (acknowledged out loud, never
   * silently kept alongside) and starts the new one. Returns a
   * reply, or null to let the current flow handle the utterance.
   */
  intentSwitchReply(text, t) {
    const orderIntent = this.detectOrderIntent(text, t)
    if (orderIntent) {
      const { product, qty } = orderIntent
      if (this.preorder) {
        const dropped = this.preorder.item
        return this.startOrderReply(product, qty,
          `No problem, let's do the ${product.shortName ?? product.name} instead. ` +
          `I will drop the ${dropped} pre-order. `)
      }
      if (this.order) {
        const o = this.order
        if (product.id === o.product.id) {
          // Same product restated. A plain "yes" alongside it at
          // confirmation still finalises; a different quantity
          // updates the order and re-asks.
          if (qty && qty !== o.qty) {
            o.qty = qty
            if (o.step === 'qty') o.step = 'name'
            return o.step === 'confirm'
              ? `Updated: ${qty} ${o.product.shortName ?? o.product.name}. ${this.confirmSummary()}`
              : `Updated: ${qty} ${o.product.shortName ?? o.product.name}. ${this.pendingPrompt()}`
          }
          if (o.step === 'confirm' && /\b(yes|yeah|yep|correct|go ahead|please do|confirm)\b/.test(t)) return null
          return `Of course. ${this.pendingPrompt()}`
        }
        // Different product: switch, keeping name/area already given.
        o.product = product
        if (qty) o.qty = qty
        o.step = !o.qty ? 'qty' : !o.name ? 'name' : !o.area ? 'area' : 'confirm'
        const ack = `No problem, let's do the ${product.shortName ?? product.name} instead. `
        if (o.step === 'confirm') return ack + this.confirmSummary()
        const prompt = this.pendingPrompt().replace(/^Back to your order: /, '')
        return ack + prompt.charAt(0).toUpperCase() + prompt.slice(1)
      }
      return null
    }

    const preorderItem = this.detectPreorderIntent(text, t)
    if (preorderItem) {
      if (this.preorder) {
        // Singular/plural-insensitive: restating the same item
        // ("yes, pre-order the microwave" after "microwaves") is a yes.
        const norm = (s) => s.toLowerCase().replace(/s\b/g, '').trim()
        if (norm(preorderItem) === norm(this.preorder.item)) return this.preorderHandoffReply()
        return this.preorderOfferReply(preorderItem,
          `No problem, let's switch to the ${preorderItem} instead. `)
      }
      if (this.order) {
        const dropped = this.order.product.shortName ?? this.order.product.name
        return this.preorderOfferReply(preorderItem,
          `No problem, I will drop the ${dropped} order. `)
      }
    }
    return null
  }

  async continueOrder(text, t) {
    const o = this.order
    // A clear new intent (different product, or explicit pre-order)
    // switches flows before yes/no, cancel or change parsing sees it.
    const switched = this.intentSwitchReply(text, t)
    if (switched) return switched
    if (/^(stop|cancel)[.!]?$/.test(t) || /\b(cancel|never ?mind|forget it|stop the order|don't order|do not order|don't want|do not want)\b/.test(t)) {
      this.order = null
      return 'No problem, I have cancelled that. Nothing has been ordered. Is there anything else I can help with?'
    }
    const change = this.orderChangeReply(text, t)
    if (change) return change

    switch (o.step) {
      case 'qty': {
        const side = await this.sideQuestionReply(text, t, { generic: false })
        if (side) return side
        const qty = parseQuantity(text)
        if (qty) {
          o.qty = qty
          o.step = 'name'
          return `${qty} it is. May I have your name, please?`
        }
        return (await this.sideQuestionReply(text, t)) ??
          'Sorry, how many would you like? Please say a number, like one or two.'
      }
      case 'name': {
        const side = await this.sideQuestionReply(text, t)
        if (side) return side
        if (/^(hi|hello|hey)[.!?]?$/.test(t)) return `Hello! ${this.pendingPrompt()}`
        if (/^(yes|yeah|no|nope)[.!]?$/.test(t)) return 'Sorry, may I have your name, please?'
        o.name = text.replace(/^(my name is|i am|i'm|this is)\s+/i, '').replace(/[.!]+$/, '').trim()
        o.step = 'area'
        return `Thank you, ${o.name}. Which area should delivery go to? For example, Ikeja in Lagos.`
      }
      case 'area': {
        const side = await this.sideQuestionReply(text, t)
        if (side) return side
        if (/^(hi|hello|hey)[.!?]?$/.test(t)) return `Hello! ${this.pendingPrompt()}`
        if (/^(yes|yeah|no|nope)[.!]?$/.test(t)) return 'Sorry, which area should delivery go to?'
        o.area = text.replace(/^(i live in|i am in|i'm in|delivery to|to)\s+/i, '').replace(/[.!]+$/, '').trim()
        o.step = 'confirm'
        return this.confirmSummary()
      }
      case 'confirm': {
        // A side question wins over yes/no in the same breath
        // ("yes, but is delivery free?"): answer it, keep the order,
        // and re-ask for confirmation rather than finalising.
        const side = await this.sideQuestionReply(text, t, { generic: false })
        if (side) return side
        // A leading "no" wins over any yes-word later in the sentence
        // ("no, that's not correct" must never finalise). "No problem"
        // is not a refusal.
        if (/^(no|nope|not yet|no thanks)\b(?! problem)/.test(t)) {
          this.order = null
          return 'No problem, I have cancelled that. Nothing has been ordered. Is there anything else I can help with?'
        }
        const words = t.split(/\s+/).filter(Boolean).length
        const isYes = /\b(yes|yeah|yep|correct|go ahead|please do)\b/.test(t) ||
          (/\bconfirm\b/.test(t) && words <= 4)
        if (isYes) {
          const total = o.product.price * o.qty
          const summary = `${o.qty} ${o.product.name}, total ${displayNaira(total)}, name ${o.name}, area ${o.area}`
          console.log(`[agent] ORDER INTENT prepared: ${summary}`)
          this.order = null
          return `Your order is prepared, but not placed yet. To complete it, message us on WhatsApp at ${STORE.whatsappSpoken}, ` +
            `and send: ${o.qty} ${o.product.shortName ?? o.product.name}, name ${o.name}, delivery area ${o.area}. ` +
            `The team will confirm your order and delivery there. Thank you for calling ${STORE.name}.`
        }
        if (/\b(wait|hold on|one moment)\b/.test(t)) {
          return `Of course, take your time. ${this.pendingPrompt()}`
        }
        return (await this.sideQuestionReply(text, t)) ??
          'Please say yes to prepare the order for WhatsApp, or no to cancel. You can also ask me a question, or say change quantity.'
      }
      default:
        this.order = null
        return 'Sorry, something went wrong. What would you like to order?'
    }
  }

  async continuePreorder(text, t) {
    const p = this.preorder
    // Intent switching first: "I want to order two GlowBlend Pro"
    // during pre-order confirmation starts that order (quantity
    // captured) instead of being swallowed by yes/no parsing —
    // the exact loop from Dammy's live call, Dec 10 2026.
    const switched = this.intentSwitchReply(text, t)
    if (switched) return switched
    if (/^(stop|cancel)[.!]?$/.test(t) || /\b(cancel|never ?mind|forget it|don't want|do not want)\b/.test(t)) {
      this.preorder = null
      return `No problem. Remember, anything home-related that is not in our catalogue can be pre-ordered on WhatsApp at ${STORE.whatsappSpoken}. What else can I help with?`
    }
    const side = await this.sideQuestionReply(text, t, { generic: false })
    if (side) return side
    // "No" before "yes": "no please" is a refusal, not consent.
    if (/^(no|nope|not now|no thanks)\b(?! problem)/.test(t)) {
      this.preorder = null
      return `No problem. Remember, anything home-related that is not in our catalogue can be pre-ordered on WhatsApp at ${STORE.whatsappSpoken}. What else can I help with?`
    }
    if (/\b(yes|yeah|yep|please|go ahead|okay|ok)\b/.test(t)) {
      return this.preorderHandoffReply()
    }
    return (await this.sideQuestionReply(text, t)) ??
      `Shall I prepare that pre-order request for the ${p.item}? Please say yes or no.`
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
