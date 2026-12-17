// The gateway token: what Django mints for the account's project, and how it is
// held while it is good.

import { PRODUCT_MODELS } from "./catalog.mjs"
import { mintUrl, projectOf } from "./signin.mjs"

// The minted gateway token's own renewal: a tenth of its lifetime before the
// end, clamped as Desktop's GatewayTokenService clamps it.
const MINT_MIN_SKEW_MS = 30 * 1000
const MINT_MAX_SKEW_MS = 2 * 60 * 1000
const MINT_MIN_INTERVAL_MS = 5 * 1000 // no second mint inside this, whatever the reason

// serverExpiry is a mint's `expires_at` in this machine's clock, read against the
// server's own as Desktop's GatewayTokenService reads it: the Date header shifted
// by half the round trip. A five-minute token is short enough that a clock minutes
// off would expire a fresh one, or keep a dead one.
export function serverExpiry(res, started, expiresAt) {
  const at = Date.parse(expiresAt ?? "")
  if (!Number.isFinite(at)) return NaN
  const header = Date.parse(res.headers.get("date") ?? "")
  if (!Number.isFinite(header)) return at
  const now = Date.now()
  return at - (header + (now - started) / 2 - now)
}

// The mint's answer, as this plugin holds it. `expiresAt` is epoch ms on this
// machine's clock, or NaN when the mint named none.
export function gatewayToken(region, env, expiresAt) {
  return {
    token: env?.token ?? "",
    gateway: String(env?.gateway_url ?? region.gateway).replace(/\/+$/, "").replace(/\/v1$/, ""),
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : Date.now() + 300_000,
    plan: env?.plan === "paid" ? "paid" : "free",
    allowed: Array.isArray(env?.allowed_models) ? env.allowed_models : null,
    product: Array.isArray(env?.product_models) && env.product_models.length ? env.product_models : PRODUCT_MODELS,
  }
}

// minted is each project's gateway token, and the mint under way for it: the
// mint is throttled per user (120 an hour), so one is never started while
// another is, and a token still good is kept.
export const minted = new Map()

// mint asks Django for a gateway token for the account's project, as Desktop's
// GatewayTokenService does. Any non-201 is a refusal, and its `reason` says
// which — the same reasons Desktop's card explains.
export async function mint(region, project, bearer) {
  const started = Date.now()
  const res = await fetch(mintUrl(region, project), {
    method: "POST",
    headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json", Accept: "application/json" },
    body: "{}",
    signal: AbortSignal.timeout(15000),
  })
  const text = await res.text()
  let env = {}
  try {
    env = JSON.parse(text) ?? {}
  } catch {}
  if (res.status !== 201 || !env.token) {
    const reason = env.reason || env.code || `http_${res.status}`
    const why = env.detail || env.error || text.trim().slice(0, 200) || res.statusText
    throw refusal(reason, why, res.status)
  }
  return gatewayToken(region, env, serverExpiry(res, started, env.expires_at))
}

// refusal is a mint that said no, carrying what the card can say about it.
function refusal(reason, why, status) {
  const err = new Error(why || reason)
  err.reason = reason
  err.status = status
  // a refusal the user can't clear by signing in again keeps the sign-in
  err.signIn = reason === "oauth_required" || reason === "unauthorized" ? "expired" : "kept"
  return err
}

// MINT_HINTS say what a mint refusal the user can act on means.
export const MINT_HINTS = {
  email_unverified: "verify your email on PostHog, then try again",
  unauthorized: "this sign-in is no longer authorized for the project; sign in again",
  oauth_required: "sign in again with PostHog Desktop's own app (the plugin does this for you)",
  blocked: "this account can't use PostHog's AI gateway",
  desktop_access_blocked: "PostHog Desktop access isn't enabled for this project (it needs a paid plan or an approved org)",
  credit_bucket_exhausted: "the plan's credits are used up; add credits or wait for the period to reset",
  org_deactivated: "this organization is deactivated",
  desktop_access_unavailable: "PostHog couldn't verify Desktop access just now; try again shortly",
  // raised with no detail of its own when the credit read throws (desktop_access.py
  // `_disabled("credit_state_unknown")`), so the code alone would reach the user
  credit_state_unknown: "PostHog couldn't read this project's credit state just now; try again shortly",
  throttled: "too many gateway-token requests; wait a few minutes",
  unconfigured: "PostHog hasn't enabled the AI gateway for this cloud",
  mint_failed: "PostHog couldn't mint a gateway token; try again shortly",
}

export const explainedMint = (e) =>
  MINT_HINTS[e?.reason] ? `${e.message} — ${MINT_HINTS[e.reason]}` : e?.message ?? String(e)

// gatewayFor is the gateway token for an account's project: the one held while it
// is good, a mint when it is not, and the same promise to every caller that
// arrives during a mint. `stale` forces a new one (a 401 from the gateway).
export async function gatewayFor(s, stale = false) {
  const project = projectOf(s.auth)
  const key = `${s.region.id}\n${project}\n${s.bearer.slice(-12)}`
  const was = minted.get(key)
  if (was?.inFlight) return was.inFlight
  const now = Date.now()
  if (was?.value && !stale && now < was.refreshAt) return was.value
  // the mint is throttled per user: a second one inside this window is not
  // started, and the token still held answers instead
  if (was?.value && now - was.mintedAt < MINT_MIN_INTERVAL_MS) {
    if (!stale) return was.value
    throw Object.assign(
      new Error("PostHog's gateway refused this token and a mint was already tried moments ago; retry in a few seconds"),
      { signIn: "kept", throttled: true },
    )
  }
  const entry = was ?? { value: null, mintedAt: 0, refreshAt: 0, inFlight: null }
  entry.mintedAt = now
  entry.inFlight = (async () => {
    const value = await mint(s.region, project, s.bearer)
    const lifetime = value.expiresAt - Date.now()
    const skew = Math.min(MINT_MAX_SKEW_MS, Math.max(MINT_MIN_SKEW_MS, lifetime / 10))
    entry.value = value
    entry.refreshAt = value.expiresAt - skew
    // a renewed bearer leaves the entry it minted under behind: its token is
    // dead by the time the new one is minted, and nothing would ever read it
    const ts = Date.now()
    for (const [k, e] of minted) if (k !== key && !e.inFlight && e.value && ts > e.value.expiresAt + 60_000) minted.delete(k)
    return value
  })().finally(() => {
    entry.inFlight = null
  })
  minted.set(key, entry)
  return entry.inFlight
}
