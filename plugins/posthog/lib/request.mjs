// The request path: the minted token under both header names, a body mended
// past the refusals the gateway names, and a refusal that keeps the sign-in
// unless the credential itself was refused.

import { FREE_TIER_LIST, MAX_REPLY, noMaxTokens, strictGpt } from "./catalog.mjs"
import { capOf, capped, readUsage, spendKey, spent, usedOf } from "./allowance.mjs"
import { gatewayFor } from "./gateway.mjs"

// HINTS say what a gateway refusal the user can act on means, in the words the
// card can carry. Each keeps the sign-in unless the token itself was refused.
const HINTS = [
  [
    /credit_bucket_exhausted|out of credits/i,
    "the plan's credits are used up; add credits or wait for the period to reset",
  ],
  [
    /desktop_access_blocked|desktop access/i,
    "PostHog Desktop access isn't enabled for this project (it needs a paid plan or an approved org)",
  ],
  [/paid_plan_required|model not allowed for this credential/i, "this model needs a paid plan; the free tier serves " + FREE_TIER_LIST],
  [
    /product_retired/i,
    "PostHog retired the old gateway for this product; this plugin mints a gateway token instead — update the plugin",
  ],
  [
    /OAuth application not authorized|product_access_denied/i,
    "this token wasn't issued to PostHog Desktop's app, so the gateway refuses it",
  ],
]

// The most refusals one request is mended through. Each pass takes one
// parameter out, and a body has a handful the GPT models reject.
export const REPAIRS = 4

// The parameters an OpenAI-served model refuses: `max_tokens` becomes the field
// those models take, the rest come out. A temperature names the one value it does
// take in the refusal, so the mended body keeps that value.
const TAKEN_OUT = ["top_p", "presence_penalty", "frequency_penalty", "logprobs", "top_logprobs", "stop", "parallel_tool_calls"]

// The sampling parameters the strict GPT families refuse; `stop` is refused by
// every gpt-5/gpt-6 model, `max_tokens` renamed to max_completion_tokens there,
// and `parallel_tool_calls` is valid whenever tools are sent, so never touched.
const SAMPLING = ["top_p", "presence_penalty", "frequency_penalty", "logprobs", "top_logprobs"]

// shape is the request body as the model will take it, before it is sent. What
// a GPT model refuses differs by family (catalog's strictGpt / noMaxTokens): the
// gpt-5/gpt-6 families rename max_tokens to max_completion_tokens and refuse
// `stop`; the strict ones take only temperature 1 and refuse the sampling
// parameters; gpt-4o/4.1 and gpt-5.1/5.2/5.4 take a temperature and top_p.
// Mending those after a 400 costs a round trip each; knowing the rules costs
// none, so a request is put in its shape up front, and every model's reply cap
// is cut to the most any takes. `repair` still stands behind this for what the
// rules don't cover.
export function shape(body, model) {
  if (typeof body !== "string" || !model) return body
  let v
  try {
    v = JSON.parse(body)
  } catch {
    return body
  }
  if (!v || typeof v !== "object") return body
  let changed = false
  for (const k of CAPS) {
    if (typeof v[k] === "number" && v[k] > MAX_REPLY) {
      v[k] = MAX_REPLY
      changed = true
    }
  }
  const id = String(model).toLowerCase()
  if (noMaxTokens(id)) {
    if ("max_tokens" in v) {
      if (!("max_completion_tokens" in v)) v.max_completion_tokens = v.max_tokens
      delete v.max_tokens
      changed = true
    }
    if ("stop" in v) {
      delete v.stop
      changed = true
    }
  }
  if (strictGpt(id)) {
    if ("temperature" in v && v.temperature !== 1) {
      // the one value these models take
      v.temperature = 1
      changed = true
    }
    for (const k of SAMPLING) {
      if (k in v) {
        delete v[k]
        changed = true
      }
    }
  }
  return changed ? JSON.stringify(v) : body
}

// The two names a reply cap goes by, and what a model says when it is handed one
// above what it takes: "max_tokens is too large: 128001 ... at most 128000",
// "max_tokens: 128001 > 128000, which is the maximum allowed number of output
// tokens", "The requested token limit exceeds the model limit".
const CAPS = ["max_completion_tokens", "max_tokens"]
const TOO_LARGE = /context_length_exceeded|max_tokens is too large|token limit exceeds|maximum allowed number of output tokens/i

// repair is the body with the parameter the refusal names taken out, or null
// when the refusal isn't one it can mend (a real error is left to be shown).
export function repair(body, why) {
  if (typeof body !== "string") return null
  let v
  try {
    v = JSON.parse(body)
  } catch {
    return null
  }
  let param = ""
  let message = ""
  try {
    const e = JSON.parse(why)?.error
    param = typeof e?.param === "string" ? e.param : ""
    message = typeof e?.message === "string" ? e.message : ""
  } catch {}
  if (!param && !message) return null
  if (TOO_LARGE.test(message)) {
    // a reply cap the model won't take: cut to the cap every model takes rather
    // than ask again with the same number. One already within it is the caller's
    // prompt not fitting, which only the caller can shorten.
    const key = CAPS.find((k) => k in v && v[k] > MAX_REPLY)
    if (!key) return null
    v[key] = MAX_REPLY
    return JSON.stringify(v)
  }
  if (param === "max_tokens" && "max_tokens" in v) {
    // the models that refuse max_tokens take its value as max_completion_tokens
    if (!("max_completion_tokens" in v)) v.max_completion_tokens = v.max_tokens
    delete v.max_tokens
  } else if (param && param in v && (TAKEN_OUT.includes(param) || param === "temperature")) {
    if (param === "temperature") {
      // "does not support 0.7 with this model. Only the default (1) value is
      // supported": the one value it takes is in the message
      const only = /only the default \(([\d.]+)\)/i.exec(message)
      if (only) v.temperature = Number(only[1])
      else delete v.temperature
    } else {
      delete v[param]
    }
  } else {
    // a parameter the model names and has none of, or an effort it has no rung
    // for: the caller's to fix — levelsOf offers it the ladder — rather than
    // mended into another value behind its back
    return null
  }
  return JSON.stringify(v)
}

// explained is a refused answer with the hint for it, if any, and the sign-in
// kept unless the gateway refused the credential itself.
export async function explained(res) {
  const text = await res.text()
  const headers = new Headers(res.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  const lapsed = res.status === 401
  headers.set("X-Magpie-Sign-In", lapsed ? "expired" : "kept")
  let msg = text.trim().slice(0, 500)
  try {
    const v = JSON.parse(text)
    const d = v?.error ?? v?.detail ?? v
    msg = (typeof d === "string" ? d : d?.message ?? d?.detail ?? msg) || msg
    if (typeof msg !== "string") msg = JSON.stringify(d).slice(0, 500)
  } catch {}
  for (const [re, hint] of HINTS) {
    if (re.test(text)) {
      headers.set("content-type", "application/json")
      return new Response(JSON.stringify({ error: { message: `${msg} — ${hint}`, type: lapsed ? "authentication_error" : "permission_error" } }), {
        status: res.status,
        statusText: res.statusText,
        headers,
      })
    }
  }
  return new Response(text, { status: res.status, statusText: res.statusText, headers })
}

// sendTo is one attempt at a model request: the path and query the client asked
// for, at the gateway the token was minted for, with the minted token under both
// header names the two APIs read.
function sendTo(input, init, body, token, host) {
  const req = input instanceof Request ? input : null
  const headers = new Headers(init?.headers ?? req?.headers)
  headers.delete("authorization")
  headers.delete("x-api-key")
  // the gateway takes the minted token as either header, and magpie's Anthropic
  // path sends x-api-key, so both are set
  headers.set("Authorization", `Bearer ${token}`)
  headers.set("x-api-key", token)
  headers.set("Accept", headers.get("Accept") ?? "application/json")
  // a body a repair rewrote has no content-length that matches it
  if (typeof body === "string" && body !== init?.body) headers.delete("content-length")
  const url = new URL(req ? req.url : String(input))
  return fetch(`${host}${url.pathname}${url.search}`, {
    ...init,
    method: init?.method ?? req?.method,
    headers,
    body,
  })
}

// attempt sends the request, minting again once when the gateway refuses the
// token, and mending the body past each parameter refusal it names; the gateway's
// last answer comes back as it is, refusals included. The body arrives already
// shaped for its model (shape, above), so a refusal here is one the rules don't
// cover and `repair` answers it.
export async function attempt(input, init, s, held) {
  let gw = await gatewayFor(s)
  const send = () => sendTo(input, init, held.body, gw.token, gw.gateway)
  let res = await send()
  if (res.status === 401) {
    gw = await gatewayFor(s, true)
    res = await send()
  }
  for (let tries = 0; res.status === 400 && tries < REPAIRS; tries++) {
    const why = await res.text()
    const next = repair(held.body, why)
    if (next === null) {
      // nothing to take out: the refusal is the answer
      res = new Response(why, { status: res.status, statusText: res.statusText, headers: res.headers })
      break
    }
    held.body = next
    res = await send()
  }
  return res
}

// guardCap is the ceiling set on the plugin, checked before every send: the
// plan's own dollars as last read, plus what this process has spent since. It
// answers the cap it enforced, or null when none is set.
export async function guardCap(options, s) {
  const cap = capOf(options)
  if (cap === null) return null
  await readUsage(s)
  const used = usedOf(spent.get(spendKey(s)))
  if (used >= cap.usd) throw Object.assign(new Error(capped(used, cap)), { signIn: "kept" })
  return cap
}

// retryShortly is a request answered 503 with what went wrong, the shape an
// agent SDK retries: the refused gateway token could not be replaced yet.
export const retryShortly = (e) => {
  const headers = new Headers({ "content-type": "application/json", "retry-after": "5", "X-Magpie-Sign-In": "kept" })
  return new Response(JSON.stringify({ error: { message: e?.message ?? String(e), type: "api_error" } }), {
    status: 503,
    statusText: "Service Unavailable",
    headers,
  })
}

export const kept = (res) => {
  const headers = new Headers(res.headers)
  headers.set("X-Magpie-Sign-In", "kept")
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}

// modelIn is the model a request body names, "" when it names none. A body can
// be most of a megabyte and this runs before every request under a ceiling, so
// the root's `"model":"…"` is read off the text instead of the whole body being
// parsed — a prompt's own quotes are escaped (`\"model\"`), which the pattern
// cannot match. A key that is there but nested (last `{` before it is not the
// opening one) takes the parse after all.
export const modelIn = (body) => {
  if (typeof body !== "string") return ""
  const m = /"model"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(body)
  if (m && body.lastIndexOf("{", m.index) === body.indexOf("{")) {
    try {
      return JSON.parse(`"${m[1]}"`) ?? ""
    } catch {
      return m[1]
    }
  }
  try {
    return JSON.parse(body)?.model ?? ""
  } catch {
    return ""
  }
}
