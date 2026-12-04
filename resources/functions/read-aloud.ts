/**
 * Accessible "Read Aloud" ("Vorlesen lassen") controller backed by the
 * browser's built-in Web Speech API (`speechSynthesis`).
 *
 * Kept inside `resources/functions/` so `.stx` templates stay pure and never
 * touch `window` or `document` directly.
 */

const LANG_MAP: Record<string, string> = {
  de: 'de-DE',
  nl: 'nl-NL',
  en: 'en-US',
}

let activeStopCallback: (() => void) | null = null
let navigationHooked = false

function speechApi(): SpeechSynthesis | null {
  const synth = (globalThis as { speechSynthesis?: SpeechSynthesis }).speechSynthesis
  return synth && typeof synth.speak === 'function' ? synth : null
}

export function isSpeechSupported(): boolean {
  return speechApi() !== null && typeof (globalThis as { SpeechSynthesisUtterance?: unknown }).SpeechSynthesisUtterance === 'function'
}

export function isReadingAloud(): boolean {
  const synth = speechApi()
  return Boolean(synth && (synth.speaking || synth.pending))
}

export function stopReadAloud(): void {
  const synth = speechApi()
  if (synth) {
    try {
      synth.cancel()
    }
    catch {}
  }
  const cb = activeStopCallback
  activeStopCallback = null
  if (cb)
    cb()
}

function ensureNavigationCleanup(): void {
  if (navigationHooked)
    return
  navigationHooked = true
  const target = globalThis as { addEventListener?: (event: string, fn: () => void) => void }
  target.addEventListener?.('stx:navigate', stopReadAloud)
  target.addEventListener?.('beforeunload', stopReadAloud)
}

export function extractReadableText(selector = 'main'): string {
  const doc = (globalThis as { document?: Document }).document
  if (!doc)
    return ''
  const root = doc.querySelector(selector) ?? doc.querySelector('main') ?? doc.body
  if (!root)
    return ''

  const clone = root.cloneNode(true) as HTMLElement
  const skip = clone.querySelectorAll('script, style, noscript, svg, nav, [aria-hidden="true"], .sr-only, .read-aloud-btn')
  for (const el of skip)
    el.remove()

  const raw = (clone.textContent ?? '')
    .replace(/\s+/g, ' ')
    .trim()

  return raw.slice(0, 6000)
}

function chunkText(text: string, maxLen = 220): string[] {
  const sentences = text.split(/(?<=[.!?])\s+/).filter(Boolean)
  const chunks: string[] = []
  let current = ''

  for (const sentence of sentences) {
    if ((current.length + sentence.length + 1) <= maxLen) {
      current = current ? `${current} ${sentence}` : sentence
    }
    else {
      if (current)
        chunks.push(current)
      current = sentence.length > maxLen ? sentence.slice(0, maxLen) : sentence
    }
  }
  if (current)
    chunks.push(current)
  return chunks
}

export function startReadAloud(options: {
  selector?: string
  text?: string
  locale?: string
  onStateChange?: (speaking: boolean) => void
}): boolean {
  const synth = speechApi()
  const UtteranceCtor = (globalThis as { SpeechSynthesisUtterance?: typeof SpeechSynthesisUtterance }).SpeechSynthesisUtterance
  if (!synth || !UtteranceCtor)
    return false

  ensureNavigationCleanup()
  stopReadAloud()

  const text = (options.text ?? extractReadableText(options.selector)).trim()
  if (!text)
    return false

  const lang = LANG_MAP[String(options.locale ?? 'en').slice(0, 2).toLowerCase()] ?? 'en-US'
  const chunks = chunkText(text)
  if (chunks.length === 0)
    return false

  let cancelled = false
  activeStopCallback = () => {
    cancelled = true
    options.onStateChange?.(false)
  }

  options.onStateChange?.(true)

  let idx = 0
  const speakNext = (): void => {
    if (cancelled || idx >= chunks.length) {
      activeStopCallback = null
      options.onStateChange?.(false)
      return
    }
    const utterance = new UtteranceCtor(chunks[idx]!)
    utterance.lang = lang
    utterance.rate = 0.98
    utterance.onend = () => {
      idx += 1
      speakNext()
    }
    utterance.onerror = () => {
      activeStopCallback = null
      options.onStateChange?.(false)
    }
    synth.speak(utterance)
  }

  speakNext()
  return true
}
