// PostHog Desktop's coding plan as a magpie / OpenCode provider plugin.
//
// The account signs in in the browser (PostHog's /oauth/authorize, PKCE S256, a
// loopback callback) or hands over a pasted OAuth access token. Chats go to
// PostHog's AI gateway, https://ai-gateway.{us|eu}.posthog.com — what Desktop
// itself calls now that the legacy gateway.posthog.com/posthog_code product
// answers `product_retired` to every caller.
//
// The gateway takes neither the account's `pha_` token (401 auth_failed) nor a
// personal API key: it takes a `phe_` gateway token, minted per project at
// POST {cloud}/api/projects/{project}/desktop/gateway_token/ with the `pha_`
// one. So this plugin holds the sign-in, mints a token when it needs one, and
// speaks chat completions or Anthropic messages per model, whichever shapes the
// gateway lists. The client id is Desktop's own app, whose scope ceiling is
// `@default` plus the `llm_gateway:read` the mint requires; the app's own
// AES-encrypted sign-in is not read.
//
// The module is split so each fact has one home:
//   lib/catalog.mjs    the static pin, prices and ladders; a model's shape
//   lib/signin.mjs     the browser flow, the pasted token, renewal
//   lib/gateway.mjs    the minted gateway token and its cache
//   lib/allowance.mjs  prices, the spend meter, the usage card
//   lib/request.mjs    the minted token on a request, body mends, refusals
// This file is the hooks the host calls and nothing else.

import {
  BLOCKED,
  FALLBACK,
  FREE_TIER,
  MAX_REPLY,
  NAMES,
  NPM_CHAT,
  PRODUCT_MODELS,
  fallbackModels,
  fromGateway,
  levelsOf,
  modelOf,
  npmOf,
  outputOf,
  own,
  variants,
} from "./lib/catalog.mjs"
import {
  CALLBACK_PORTS,
  LEAD_MS,
  REGION_PROMPT,
  REGIONS,
  SCOPES,
  api,
  bearerOf,
  browserSignIn,
  fresh,
  merged,
  modelsUrl,
  mintUrl,
  projectOf,
  redirectFor,
  refreshed,
  regionOf,
  saved,
  signedIn,
  stale,
  usageUrl,
  who,
} from "./lib/signin.mjs"
import { MINT_HINTS, explainedMint, gatewayFor, gatewayToken, mint, minted, serverExpiry } from "./lib/gateway.mjs"
import {
  PRICES,
  capOf,
  capped,
  costOf,
  lastUsage,
  metered,
  noted,
  readUsage,
  remember,
  spendKey,
  spent,
  spentOn,
  usageCall,
  usageOf,
  usageReads,
  usedOf,
} from "./lib/allowance.mjs"
import { REPAIRS, attempt, explained, guardCap, kept, modelIn, repair, retryShortly } from "./lib/request.mjs"

const ICON = "https://github.com/PostHog.png?size=96"

export const PostHogAuthPlugin = async ({ client }, options = {}) => ({
  config: async (config) => {
    config.provider ??= {}
    config.provider.posthog ??= {}
    const p = config.provider.posthog
    p.name ??= "PostHog"
    p.npm ??= NPM_CHAT
    p.api ??= api(REGIONS.us)
    p.models = { ...fallbackModels({ id: "posthog" }, REGIONS.us), ...(p.models ?? {}) }
  },

  provider: {
    id: "posthog",
    // the gateway's own list, narrowed to the product's pin when the account is
    // signed in; the built-in list otherwise. /v1/models itself is unfiltered
    // (every product's models), so the pin decides, and `free` marks the tier.
    async models(provider, { auth } = {}) {
      const s = await signedIn(client, auth)
      if (!s) return own(provider, regionOf(auth))
      let gw
      try {
        gw = await gatewayFor(s)
      } catch (e) {
        // a mint that said no is the account's problem, not a list to fall back
        // from: magpie shows the reason over the list
        throw Object.assign(new Error(explainedMint(e)), { signIn: e?.signIn ?? "kept" })
      }
      try {
        const res = await fetch(modelsUrl(gw), {
          headers: { Authorization: `Bearer ${gw.token}`, Accept: "application/json" },
          signal: AbortSignal.timeout(15000),
        })
        if (!res.ok) return own(provider, s.region)
        const env = await res.json().catch(() => null)
        const list = Array.isArray(env) ? env : env?.data ?? env?.models ?? []
        const product = new Set(gw.product)
        const allowed = gw.allowed === null ? null : new Set(gw.allowed)
        const ms = []
        for (const raw of list) {
          const id = raw?.id
          if (!id || raw.visibility === "hidden" || raw.supported_in_api === false) continue
          const names = [id, raw.canonical, ...(Array.isArray(raw.aliases) ? raw.aliases : [])].filter(Boolean)
          if (!names.some((n) => product.has(n))) continue
          if (BLOCKED.has(String(id).toLowerCase())) continue
          const m = fromGateway(id, raw)
          if (!m.npm) continue // a shape magpie can't speak
          remember(m)
          // free means no cost to the allowance: a free credential calls exactly
          // the tier, and a paid one bills every model it calls, the tier's
          // included. FREE_TIER_MODELS is only the free plan's allow-list
          // (desktop_gateway_token.plan_allowed_models), never an exemption.
          m.free = gw.plan !== "paid" && (allowed ? names.some((n) => allowed.has(n)) : FREE_TIER.has(id))
          ms.push(m)
        }
        if (!ms.length) return own(provider, s.region)
        const region = { ...s.region, gateway: gw.gateway }
        return Object.fromEntries(ms.map((m) => [m.id, modelOf(provider, region, m)]))
      } catch {
        return own(provider, s.region)
      }
    },
  },

  auth: {
    provider: "posthog",
    icon: ICON,
    // magpie renews a browser sign-in LEAD_MS before its end, once for the
    // account, before its requests, models and usage ask; the check before each
    // request stays for OpenCode, which doesn't call this.
    refreshLead: LEAD_MS,
    refresh: (auth) => refreshed(auth),

    async loader(getAuth) {
      const first = await signedIn(client, getAuth)
      if (!first) return {}
      // a mint that said no is why nothing can be sent: said here, with what to
      // do about it, rather than handed back as an empty set of options
      let gw
      try {
        gw = await gatewayFor(first)
      } catch (e) {
        throw Object.assign(new Error(explainedMint(e)), { signIn: e?.signIn ?? "kept" })
      }
      return {
        baseURL: `${gw.gateway}/v1`,
        apiKey: "posthog", // replaced by the minted token on every request below
        async fetch(input, init) {
          // the body is rewritten by a repair, so it is held rather than copied
          const held = { body: init?.body }
          if (held.body === undefined && input instanceof Request) held.body = await input.clone().text()
          const s = await signedIn(client, getAuth)
          if (!s) throw Object.assign(new Error("PostHog isn't signed in"), { signIn: "expired" })
          const cap = await guardCap(options, s)
          // the model is read for its price alone, so the body is parsed only
          // when a ceiling needs it
          const model = cap === null ? "" : modelIn(held.body)
          let out
          try {
            out = await attempt(input, init, s, held)
          } catch (e) {
            // a mint inside the throttle window cannot replace a refused token
            // yet: Desktop answers 503 here, not 401, because agent SDKs retry a
            // 5xx and give up on a 401, and the refusal clears in seconds
            if (e?.throttled) return retryShortly(e)
            throw Object.assign(new Error(explainedMint(e)), { signIn: e?.signIn ?? "kept" })
          }
          if (out.status >= 400) return explained(out)
          // what it cost, added to the meter as it goes by
          return kept(cap === null ? out : metered(out, model, (usd) => spentOn(spendKey(s), usd)))
        },
      }
    },

    // the plan's allowance, as PostHog's own usage endpoint reports it; each read
    // keeps the sign-in, so a vendor's refusal never marks the account lapsed
    async usage(getAuth) {
      const s = await signedIn(client, getAuth)
      if (!s) return { error: "not signed in", signIn: "kept" }
      try {
        const res = await usageCall(s)
        if (res.status === 401 || res.status === 403) {
          return { error: "PostHog turned this sign-in away; sign in again", signIn: "expired" }
        }
        if (!res.ok) {
          const text = await res.text()
          let why = text.trim().slice(0, 200)
          try {
            const v = JSON.parse(text)
            why = v?.detail ?? v?.error?.message ?? why
          } catch {}
          return { error: `${why} (HTTP ${res.status})`, signIn: "kept" }
        }
        const body = await res.json()
        const key = spendKey(s)
        noted(key, body?.ai_credits?.used_usd)
        // the card reads what a request is held at: the meter (the plan's
        // lagging reading plus this process's own spend) and the ceiling the
        // plugin enforces, drawn as the window's limit when it is the tighter.
        // With no meter to read, the plan's own figure stands.
        const meter = spent.get(key)
        return {
          ...usageOf(body, { usedUsd: meter ? usedOf(meter) : undefined, cap: capOf(options) }),
          signIn: "kept",
        }
      } catch (e) {
        return { error: e?.message ?? String(e), signIn: "kept" }
      }
    },

    methods: [
      {
        type: "oauth",
        label: "PostHog account (browser)",
        prompts: [REGION_PROMPT],
        authorize: browserSignIn,
      },
      {
        type: "api",
        label: "PostHog OAuth access token (pha_…)",
        placeholder: "pha_…",
        prompts: [REGION_PROMPT],
      },
    ],
  },
})

// for tests
export const _internal = {
  REPAIRS,
  repair,
  REGIONS,
  SCOPES,
  PRODUCT_MODELS,
  FREE_TIER,
  BLOCKED,
  FALLBACK,
  NAMES,
  MAX_REPLY,
  api,
  modelsUrl,
  mintUrl,
  usageUrl,
  projectOf,
  redirectFor,
  CALLBACK_PORTS,
  saved,
  who,
  fromGateway,
  levelsOf,
  variants,
  outputOf,
  npmOf,
  modelOf,
  fallbackModels,
  own,
  usageOf,
  capOf,
  costOf,
  noted,
  spentOn,
  spent,
  lastUsage,
  metered,
  capped,
  readUsage,
  usageReads,
  usageCall,
  modelIn,
  PRICES,
  remember,
  merged,
  stale,
  refreshed,
  fresh,
  bearerOf,
  signedIn,
  gatewayToken,
  serverExpiry,
  gatewayFor,
  mint,
  minted,
  explained,
  explainedMint,
  MINT_HINTS,
}
