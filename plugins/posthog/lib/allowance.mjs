// The plan's allowance: what a reply cost, what this process has spent, and the
// usage card the plugin shows.

import { FALLBACK, price } from "./catalog.mjs"
import { projectOf, usageUrl } from "./signin.mjs"

// A plugin option caps what the plan's own credits may reach: `maxCredits`, set
// with magpie plugin options posthog '{"maxCredits": 1900}'. A credit is a cent
// (`_USD_PER_CREDIT = 0.01` in desktop_access.py), so `limit_usd: 21` is 2100 of
// them; the cap is the user's ceiling under the plan's own.
//
// The plan's reading alone cannot hold it: the usage report is written once a day
// and `used_usd` lags by up to one, so a day's spend could cross the cap before
// the number moved. What this process has spent since that reading is added on
// top, priced from the gateway's own per-token figures.
export const USD_PER_CREDIT = 0.01
const BUDGET_EVERY_MS = 5 * 60_000

// capOf is the ceiling set on the plugin, in credits and in dollars, or null.
export const capOf = (options) => {
  const v = Number(options?.maxCredits)
  return Number.isFinite(v) && v > 0 ? { credits: v, usd: v * USD_PER_CREDIT } : null
}

// PRICES is what each model costs per token, by lower-case id: the gateway's own
// list once models() has read it, the fallback table until then.
export const PRICES = new Map(
  FALLBACK.map(([id, , prompt, completion, read, write]) => [
    id.toLowerCase(),
    { input: price(prompt), output: price(completion), read: price(read), write: price(write) },
  ]),
)

// remember takes a model's prices as the gateway lists them.
export const remember = (m) =>
  PRICES.set(String(m.id).toLowerCase(), { input: m.input, output: m.output, read: m.read, write: m.write })

// A model can bill a longer prompt at a higher rate once it passes a threshold,
// and the gateway's listing quotes one flat price for it, so the tier is named
// here. gpt-6.1-sol is the only exposed one: Desktop's catalog gives its row a
// `longContext` above 272000 tokens (model-catalog.generated.ts: input $4,
// output $15 per 1M), and its prices are exactly double on every class but
// output, which is 1.5x.
const LONG_CONTEXT = {
  "gpt-6.1-sol": { over: 272_000, rates: { input: 4e-6, output: 1.5e-5, read: 2e-7, write: 5e-6 } },
}

// costOf is one reply's cost in dollars. The three shapes disagree about where
// the cache sits: chat completions and Responses count `cached_tokens` and
// `cache_write_tokens` INSIDE their prompt/input count (a `*_details` figure),
// while Messages reports `cache_read_input_tokens` and
// `cache_creation_input_tokens` BESIDE it. So a `*_details` figure is taken back
// out before fresh tokens are priced; counting the cache twice would bill 6313
// input with 6272 cached at $0.00868 on gpt-5 instead of $0.00123.
export function costOf(id, u) {
  if (!u) return 0
  const key = String(id ?? "").toLowerCase()
  const p = PRICES.get(key)
  if (!p) return 0
  const details = u.prompt_tokens_details ?? u.input_tokens_details ?? null
  const insideCached = Number(details?.cached_tokens) || 0
  const insideWritten = Number(details?.cache_write_tokens) || 0
  const besideCached = Number(u.cache_read_input_tokens) || 0
  const besideWritten = Number(u.cache_creation_input_tokens) || 0
  const prompt = Number(u.prompt_tokens ?? u.input_tokens) || 0
  const output = Number(u.completion_tokens ?? u.output_tokens) || 0
  const tier = LONG_CONTEXT[key]
  const r = tier && prompt > tier.over ? tier.rates : p
  const fresh = Math.max(0, prompt - insideCached - insideWritten)
  // a cache write costs more than a plain prompt token; where the gateway quotes
  // no write price, the prompt's own is the floor
  return (
    fresh * r.input +
    (insideCached + besideCached) * r.read +
    (insideWritten + besideWritten) * (r.write || r.input) +
    output * r.output
  )
}

// spent is each project's plan as this process knows it: the dollars the usage
// endpoint last reported, and what has been spent here since.
export const spent = new Map()
// the allowance is the project's, not the token's — keying by the bearer would
// throw the local tally away every time the sign-in refreshes
export const spendKey = (s) => `${s.region.id}\n${projectOf(s.auth)}`
const blank = () => ({ server: 0, since: 0, at: 0 })
export const usedOf = (m) => (m ? m.server + m.since : 0)

// noted folds a reading of the usage endpoint into the meter: its dollars are the
// floor, and what was spent here is cut by however much they grew, so a reading
// that caught up isn't counted twice.
export function noted(key, usedUsd) {
  const m = spent.get(key) ?? blank()
  if (Number.isFinite(usedUsd)) {
    // a reading below the last one is a new billing period: what was spent here
    // belongs to the one that closed, and would otherwise hold the new ceiling
    m.since = usedUsd < m.server ? 0 : Math.max(0, m.since - (usedUsd - m.server))
    m.server = usedUsd
  }
  m.at = Date.now()
  spent.set(key, m)
  return m
}

// spentOn adds one reply's cost to what this process has spent.
export function spentOn(key, usd) {
  if (!(usd > 0)) return
  const m = spent.get(key) ?? blank()
  m.since += usd
  spent.set(key, m)
}

// jsonAt parses the object that opens at text[i], or null when it doesn't close
// whole — a stream's tail is cut wherever the chunk ended.
function jsonAt(text, i) {
  if (i < 0) return null
  let depth = 0
  for (let k = i; k < text.length; k++) {
    const c = text[k]
    if (c === "{") depth++
    else if (c === "}" && --depth === 0) {
      try {
        return JSON.parse(text.slice(i, k + 1))
      } catch {
        return null
      }
    }
  }
  return null
}

// a reply's own prose can carry the word "usage" and an object after it, so only
// one with a token count is the report. The Messages API's closing delta names
// output_tokens alone.
const COUNTED = ["prompt_tokens", "input_tokens", "completion_tokens", "output_tokens"]

// lastUsage is the last usage object in text that parses whole.
export function lastUsage(text) {
  let at = text.length
  while ((at = text.lastIndexOf('"usage"', at - 1)) >= 0) {
    const u = jsonAt(text, text.indexOf("{", at))
    if (u && COUNTED.some((k) => u[k] !== undefined)) return u
  }
  return null
}

// How much of a stream's end is kept to find its usage object. The tail is
// trimmed back to this only once it passes twice this, so a long reply is not
// copied whole on every chunk.
const TAIL = 8192

// metered passes a reply through unchanged and adds what it cost to the meter,
// from the usage it reports at its end: a streamed reply's last chunk, or the
// whole body of an unstreamed one. Nothing is held back — the stream is scanned
// as it goes by, never buffered for it.
export function metered(res, id, add) {
  if (!res.body) return res
  const read = (u) => {
    const usd = costOf(id, u)
    if (usd > 0) add(usd)
  }
  if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    // a whole reply: read beside the caller, who keeps its own copy
    res
      .clone()
      .json()
      .then((body) => read(body?.usage), () => {})
    return res
  }
  let tail = ""
  const dec = new TextDecoder()
  const scan = new TransformStream({
    transform(chunk, ctrl) {
      ctrl.enqueue(chunk)
      tail += dec.decode(chunk, { stream: true })
      if (tail.length > TAIL * 2) tail = tail.slice(-TAIL)
    },
    flush() {
      // drain the decoder's pending bytes, so a stream that ends on a chunk
      // boundary and one that ends mid-character are closed the same way
      read(lastUsage(tail + dec.decode()))
    },
  })
  return new Response(res.body.pipeThrough(scan), { status: res.status, statusText: res.statusText, headers: res.headers })
}

// capped is what the plugin says when its own ceiling holds the request back.
export const capped = (usedUsd, cap) => {
  const used = Math.round(usedUsd / USD_PER_CREDIT)
  return (
    `this plugin's credit cap is reached: the plan is at ${used} of the ${cap.credits} credits set on it (maxCredits). ` +
    `Raise it with magpie plugin options posthog '{"maxCredits": <credits>}', or wait for the billing period to end.`
  )
}

export const ISO = (v) => {
  if (v === undefined || v === null || v === "") return undefined
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString()
}

// usageReads is each project's last reading of the usage endpoint, and the read
// under way: a request path asks once per BUDGET_EVERY_MS, not once per call.
export const usageReads = new Map()

// usageCall is the plan's allowance endpoint, asked with the account's own token.
export const usageCall = (s) =>
  fetch(usageUrl(s.region, projectOf(s.auth)), {
    headers: { Authorization: `Bearer ${s.bearer}`, Accept: "application/json" },
    signal: AbortSignal.timeout(20000),
  })

// readUsage asks for the plan's dollars and folds them into the meter. A failed
// read keeps the last good one, so an outage never reads as "nothing spent".
export async function readUsage(s) {
  const key = spendKey(s)
  const was = usageReads.get(key)
  if (was?.inFlight) return was.inFlight
  if (was && Date.now() - was.at < BUDGET_EVERY_MS) return was.value
  const entry = { at: was?.at ?? 0, value: was?.value ?? null, inFlight: null }
  entry.inFlight = (async () => {
    try {
      const res = await usageCall(s)
      if (!res.ok) return entry.value
      const body = await res.json()
      noted(key, body?.ai_credits?.used_usd)
      entry.value = body
      entry.at = Date.now()
      return body
    } catch {
      return entry.value
    } finally {
      entry.inFlight = null
    }
  })()
  usageReads.set(key, entry)
  return entry.inFlight
}

// usageOf is the plan's allowance as /desktop/usage/ reports it, in the plan's
// own unit: credits, at a cent each. `meter` is what this process knows of the
// spend (the plan's last reading plus this process's own); the ceiling drawn is
// the tighter of the plugin's cap and the plan's limit, so the card reads what a
// request is actually held at.
//
// `burst` and `sustained` are exempt windows `desktop_access.py` builds with
// `_exempt_window`: 0.0 and never exceeded by construction. A meter that can only
// read 0% lies, so one is shown only once the backend reports it moving — which
// today it never does.
export function usageOf(body, meter = {}) {
  const u = body ?? {}
  const until = ISO(u?.billing_period_end)
  const out = {
    plan: u?.is_pro ? "Pro" : u?.code_usage_subscribed ? "Desktop" : "Free",
    windows: [],
    ...(until ? { until } : {}),
  }
  const limit = (name, w) => {
    if (!w || typeof w !== "object") return
    const moved = Number(w.used_percent) > 0 || w.exceeded === true
    if (!moved) return
    const resetsAt = ISO(w.reset_at)
    const secs = w.resets_in_seconds
    out.windows.push({
      name,
      used: Math.max(0, Number(w.used_percent) || 0),
      ...(resetsAt ? { resetsAt } : {}),
      ...(Number.isFinite(secs) ? { resetSecs: Math.max(0, Math.round(secs)) } : {}),
    })
  }
  const credits = u?.ai_credits
  const planUsd = Number.isFinite(credits?.limit_usd) ? credits.limit_usd : null
  const planCredits = planUsd !== null && planUsd > 0 ? Math.round(planUsd / USD_PER_CREDIT) : null
  // what is spent: the meter when the plugin keeps one (it counts this process's
  // own calls on top of the plan's lagging reading), the plan's figure else
  const usedUsd = Number.isFinite(meter.usedUsd)
    ? meter.usedUsd
    : Number.isFinite(credits?.used_usd)
      ? credits.used_usd
      : null
  // the ceiling: the plugin's when it is the tighter one, the plan's otherwise
  const cap = meter.cap ?? null
  const ceiling = cap ? (planCredits !== null ? Math.min(planCredits, cap.credits) : cap.credits) : planCredits
  if (usedUsd !== null && ceiling) {
    out.windows.push({
      name: "Credits",
      used: Math.min(100, (100 * usedUsd) / (ceiling * USD_PER_CREDIT)),
      display: `${Math.round(usedUsd / USD_PER_CREDIT)} / ${ceiling} credits`,
      amount: Math.round(usedUsd / USD_PER_CREDIT),
      limit: ceiling,
      unit: "credits",
      ...(until ? { resetsAt: until } : {}),
    })
  }
  limit("Burst", u.burst)
  limit("Sustained", u.sustained)
  return out
}
