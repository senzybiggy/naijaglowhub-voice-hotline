// NaijaGlowHub catalogue — copied from the live agent storefront
// (~/workspace/naijaglowhub-agent-storefront/src/data/catalogue.json, Dec 4 2026)
// so the voice hotline and the web storefront quote identical prices.
// The listed range is the ONLY priced range. Anything else home-related is
// pre-order via WhatsApp; no price exists for it until the team confirms one.

export const STORE = {
  name: 'NaijaGlowHub',
  whatsappDisplay: '0802 509 1054',
  // Spoken digit-by-digit so TTS reads it clearly on a phone call.
  whatsappSpoken: 'zero eight zero two, five zero nine, one zero five four',
  whatsappLink: 'https://wa.me/2348025091054',
}

// The one approved delivery sentence. Delivery is NEVER free.
export const DELIVERY_ANSWER =
  'Delivery is arranged and confirmed when you order on WhatsApp.'

export const PRODUCTS = [
  {
    id: 'glowpot',
    name: 'GlowPot',
    price: 23000,
    oneLiner: 'An electric cooking pot for everyday home cooking.',
    description: 'An electric cooking pot for everyday meals — soups, stews and family cooking at home.',
    keywords: ['glowpot', 'cooking pot', 'pot', 'cooker'],
  },
  {
    id: 'folding-washing-machine',
    name: 'Multi-Functional Folding Washing Machine',
    shortName: 'folding washing machine',
    price: 45000,
    oneLiner: 'A compact washing machine that folds flat for storage.',
    description: 'A compact washing machine that folds flat for storage — a fit for small flats and anyone short on space.',
    keywords: ['washing machine', 'washer', 'laundry', 'folding'],
  },
  {
    id: 'glowblend-pro',
    name: 'GlowBlend Pro',
    price: 25000,
    oneLiner: 'A blender for smoothies, soups and food prep.',
    description: 'A blender for fruit smoothies, soups, sauces and everyday blending tasks in the kitchen.',
    keywords: ['glowblend', 'blender', 'blend', 'smoothie'],
  },
  {
    id: 'solar-ready-iron',
    name: 'Solar-Ready Energy-Saving Iron, 300W',
    shortName: 'solar-ready iron',
    price: 26000,
    oneLiner: 'A 300W iron that is solar-ready.',
    description: 'A 300W electric iron that is solar-ready, so pressing clothes does not have to wait for grid power.',
    keywords: ['iron', 'pressing', 'solar'],
  },
  {
    id: 'electric-rice-cooker',
    name: 'Electric Rice Cooker',
    shortName: 'rice cooker',
    price: 65000,
    oneLiner: 'An electric cooker for rice and grains.',
    description: 'An electric cooker for rice and grains, for everyday family meals.',
    keywords: ['rice cooker', 'rice'],
  },
  {
    id: 'glowwarm-lunch-box',
    name: 'GlowWarm Smart Multi-Layer Electric Heating Lunch Box',
    shortName: 'GlowWarm lunch box',
    price: 32000,
    oneLiner: 'A multi-layer electric lunch box that heats food.',
    description: 'An electric lunch box with multiple layers that heats the food packed inside it.',
    keywords: ['glowwarm', 'lunch box', 'lunchbox', 'food warmer'],
  },
  {
    id: 'multifunctional-baby-bag',
    name: 'Multifunctional Baby Bag',
    shortName: 'baby bag',
    price: 35000,
    oneLiner: 'A multifunctional bag for baby items.',
    description: 'A multifunctional bag made for carrying baby items.',
    keywords: ['baby bag', 'diaper bag', 'nappy bag'],
  },
]

const ONES = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
  'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen']
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety']

function under1000(n) {
  const parts = []
  if (n >= 100) parts.push(`${ONES[Math.floor(n / 100)]} hundred`)
  const rest = n % 100
  if (rest >= 20) parts.push(TENS[Math.floor(rest / 10)] + (rest % 10 ? `-${ONES[rest % 10]}` : ''))
  else if (rest > 0) parts.push(ONES[rest])
  return parts.join(' ')
}

/** 23000 -> "twenty-three thousand naira" (voice-clear price). */
export function spokenNaira(amount) {
  if (amount === 0) return 'zero naira'
  const parts = []
  const millions = Math.floor(amount / 1_000_000)
  const thousands = Math.floor((amount % 1_000_000) / 1000)
  const rest = amount % 1000
  if (millions) parts.push(`${under1000(millions)} million`)
  if (thousands) parts.push(`${under1000(thousands)} thousand`)
  if (rest) parts.push(under1000(rest))
  return `${parts.join(' ')} naira`
}

export function displayNaira(amount) {
  return `₦${amount.toLocaleString('en-NG')}`
}

/** Find catalogue products mentioned in caller speech (longest names first). */
export function findProducts(text) {
  const hay = ` ${String(text ?? '').toLowerCase()} `
  const found = []
  const claimed = new Set()
  const sorted = [...PRODUCTS].sort((a, b) => b.name.length - a.name.length)
  for (const p of sorted) {
    const names = [p.name.toLowerCase(), ...(p.shortName ? [p.shortName.toLowerCase()] : [])]
    if (names.some((n) => hay.includes(n))) { found.push(p); claimed.add(p.id) }
  }
  if (found.length === 0) {
    for (const p of PRODUCTS) {
      if (claimed.has(p.id)) continue
      // Word-boundary keyword match; shared keywords (e.g. "cooker") only
      // count when nothing matched by name, mirroring the storefront logic.
      const hit = p.keywords.some((k) => new RegExp(`\\b${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(hay))
      if (hit) { found.push(p); claimed.add(p.id) }
    }
  }
  const order = new Map(PRODUCTS.map((p, i) => [p.id, i]))
  return found.sort((a, b) => order.get(a.id) - order.get(b.id))
}
