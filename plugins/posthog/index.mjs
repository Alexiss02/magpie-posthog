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

import { createHash, randomBytes } from "node:crypto"
import { createServer } from "node:http"

const NPM_CHAT = "@ai-sdk/openai-compatible"
const NPM_MESSAGES = "@ai-sdk/anthropic"
// llm_gateway:read is the raw scope the mint checks; identity scopes come with
// it. billing:read is not needed: /desktop/usage/ carries the plan's dollars.
const SCOPES = "openid profile email llm_gateway:read"
const CALLBACK_TIMEOUT_MS = 5 * 60 * 1000
const EARLY_MS = 60 * 1000 // a token this close to its end is refreshed before a request
const LEAD_MS = 5 * 60 * 1000 // and this close, magpie renews it ahead of time (auth.refresh)
const KEEP_RENEWED_MS = 60 * 1000 // how long a refresh's result answers for the old refresh token
// The minted gateway token's own renewal: a tenth of its lifetime before the
// end, clamped as Desktop's GatewayTokenService clamps it.
const MINT_MIN_SKEW_MS = 30 * 1000
const MINT_MAX_SKEW_MS = 2 * 60 * 1000
const MINT_MIN_INTERVAL_MS = 5 * 1000 // no second mint inside this, whatever the reason
const ICON = "https://github.com/PostHog.png?size=96"

// PostHog Cloud's two regions, each with the Desktop app's client id (a public
// client: PKCE, no secret) and the AI gateway that serves its coding plan.
const REGIONS = {
  us: {
    id: "us",
    name: "US",
    cloud: "https://us.posthog.com",
    gateway: "https://ai-gateway.us.posthog.com",
    clientId: "HCWoE0aRFMYxIxFNTTwkOORn5LBjOt2GVDzwSw5W",
  },
  eu: {
    id: "eu",
    name: "EU",
    cloud: "https://eu.posthog.com",
    gateway: "https://ai-gateway.eu.posthog.com",
    clientId: "AIvijgMS0dxKEmr5z6odvRd8Pkh5vts3nPTzgzU9",
  },
}

const REGION_PROMPT = {
  type: "select",
  key: "region",
  message: "Which PostHog region is the account on?",
  options: [
    { label: "US (us.posthog.com)", value: "us" },
    { label: "EU (eu.posthog.com)", value: "eu" },
  ],
  validate: (v) => (REGIONS[v] ? "" : "pick us or eu"),
}

// The ports the posthog_code app registers for its loopback redirect
// (setup_tasks_oauth.py). PostHog strips an unregistered port down to the
// portless http://localhost/callback, which matches no registered URI, so
// /authorize answers "Mismatching redirect URI": the callback has to be on one
// of these two.
const CALLBACK_PORTS = [8237, 8239]
const redirectFor = (port) => `http://localhost:${port}/callback`

const regionOf = (a) => REGIONS[a?.region] ?? REGIONS[a?.metadata?.region] ?? REGIONS.us
const api = (r) => `${r.gateway}/v1`
const modelsUrl = (r) => `${r.gateway}/v1/models`
// the project the account is scoped to, else the account's current one
const projectOf = (a) => a?.project ?? "@current"
const mintUrl = (r, project) => `${r.cloud}/api/projects/${project}/desktop/gateway_token/`
const usageUrl = (r, project) => `${r.cloud}/api/projects/${project}/desktop/usage/`

// ---- the plan's models -------------------------------------------------------

// What the desktop product pins (gateway_model_pin.py), for a mint that gives no
// product list: DESKTOP_AGENT_MODELS, which adds the SDK's implicit models and the
// legacy ids older app builds call.
const PRODUCT_MODELS = [
  "@cf/zai-org/glm-5.2",
  "zai-org/glm-5.2",
  "zai-org/glm-5.3",
  "zai-org/glm-5.3-flash",
  "moonshotai/kimi-k3",
  "moonshotai/kimi-k3.1-pro",
  "deepseek-ai/deepseek-v4-flash-0731",
  "deepseek-ai/deepseek-v4.1-flash-1017",
  "deepseek-ai/deepseek-v4.1-flash-1017-fast",
  "claude-opus-4-7",
  "claude-opus-4-8",
  "claude-opus-5",
  "claude-opus-5-5",
  "claude-fable-5",
  "claude-fable-5-1",
  "claude-fable-5-2",
  "claude-sonnet-5-5",
  "claude-sonnet-5",
  "claude-sonnet-4-6",
  "claude-haiku-5-5",
  "gpt-5.1",
  "gpt-5.5",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "gpt-6-astra",
  "gpt-6-sol",
  "gpt-6.1-sol",
  "gpt-6.2-sol",
  "gpt-6.2-astra",
  "gpt-6-luna",
  "gpt-6.3-astra",
  "gpt-5.4",
  "gpt-4.1",
  "gpt-4o",
  "ergo-1.0",
]

// What a free plan may call (FREE_TIER_MODELS in gateway_model_pin.py): what the
// free marks on a signed-out list, and exactly what a free credential reaches. GLM
// 5.2 is listed twice because older clients send `@cf/`.
const FREE_TIER = new Set([
  "@cf/zai-org/glm-5.2",
  "zai-org/glm-5.2",
  "deepseek-ai/deepseek-v4-flash-0731",
  "deepseek-ai/deepseek-v4.1-flash-1017",
  "moonshotai/kimi-k3",
  "moonshotai/kimi-k3.1-pro",
  "zai-org/glm-5.3-flash",
])
const FREE_TIER_LIST = [...new Set([...FREE_TIER].map((id) => id.replace(/^@cf\//, "")))].join(", ")

// The models PostHog's own app never lists, bare and vendor-prefixed. The
// product pin leaves most out already; this keeps a gateway that lists one from
// offering it.
const BLOCKED = new Set(
  ["gpt-5-mini", "gpt-5.2", "gpt-5.3", "gpt-5.3-codex"].flatMap((id) => [id, `openai/${id}`]).concat(
    ["claude-opus-4-5", "claude-opus-4-6", "claude-sonnet-4-5", "claude-haiku-4-5"].flatMap((id) => [id, `anthropic/${id}`]),
  ),
)

// The gateway's own catalogue, for a signed-out account or a list it won't give:
// [id, context, prompt, completion, cache read, cache write], prices per token as
// /v1/models quotes them.
const FALLBACK = [
  ["claude-fable-5", 1000000, "0.00001", "0.00005", "0.000001", "0.0000125"],
  ["claude-fable-5-1", 1000000, "0.00001", "0.00005", "0.00000025", "0.0000125"],
  ["claude-fable-5-2", 1000000, "0.000008", "0.00004", "0.0000002", "0.00001"],
  ["claude-opus-4-7", 1000000, "0.000005", "0.000025", "0.0000005", "0.00000625"],
  ["claude-opus-4-8", 1000000, "0.000005", "0.000025", "0.0000005", "0.00000625"],
  ["claude-opus-5", 1000000, "0.000005", "0.000025", "0.0000005", "0.00000625"],
  ["claude-opus-5-5", 1000000, "0.000004", "0.00002", "0.0000002", "0.000005"],
  ["claude-sonnet-4-6", 1000000, "0.000003", "0.000015", "0.0000003", "0.00000375"],
  ["claude-haiku-5-5", 1000000, "0.0000001", "0.0000005", "0.00000001", "0.000000125"],
  ["claude-sonnet-5", 1000000, "0.000002", "0.00001", "0.0000002", "0.0000025"],
  ["claude-sonnet-5-5", 1000000, "0.000002", "0.00001", "0.0000001", "0.0000025"],
  ["gpt-4o", 128000, "0.0000025", "0.00001", "0.00000125", null],
  ["gpt-4.1", 1047576, "0.000002", "0.000008", "0.0000005", null],
  ["gpt-5.1", 400000, "0.00000125", "0.00001", "0.000000125", null],
  ["gpt-5.4", 1050000, "0.0000025", "0.000015", "0.00000025", null],
  ["gpt-5.5", 1050000, "0.000005", "0.00003", "0.0000005", null],
  ["gpt-5.6-luna", 1050000, "0.0000002", "0.0000012", "0.00000002", "0.00000025"],
  ["gpt-5.6-sol", 1050000, "0.000004", "0.00002", "0.0000004", "0.000005"],
  ["gpt-5.6-terra", 1050000, "0.000002", "0.000012", "0.0000002", "0.0000025"],
  ["gpt-6-astra", 1050000, "0.00001", "0.00005", "0.000001", "0.0000125"],
  ["gpt-6-luna", 1050000, "0.0000001", "0.0000005", "0.00000001", "0.000000125"],
  ["gpt-6-sol", 1050000, "0.000002", "0.00001", "0.0000002", "0.0000025"],
  ["gpt-6.1-sol", 1050000, "0.000002", "0.00001", "0.0000001", "0.0000025"],
  ["gpt-6.2-sol", 1050000, "0.000002", "0.00001", "0.0000001", "0.0000025"],
  ["gpt-6.2-astra", 1050000, "0.000008", "0.00004", "0.0000004", "0.00001"],
  ["gpt-6.3-astra", 1050000, "0.000008", "0.00004", "0.0000004", "0.00001"],
  ["ergo-1.0", 1048576, "0.000001", "0.000003", "0.00000003", "0.00000125"],
  ["zai-org/glm-5.2", 262144, "0.0000014", "0.0000044", "0.00000026", null],
  ["zai-org/glm-5.3", 1000000, "0.0000014", "0.0000044", "0.00000014", null],
  ["zai-org/glm-5.3-flash", 1000000, "0.00000015", "0.0000005", "0.00000003", null],
  ["moonshotai/kimi-k3", 1048576, "0.000003", "0.000015", "0.0000003", null],
  ["moonshotai/kimi-k3.1-pro", 1048576, "0.000002", "0.00001", "0.0000002", "0.000002"],
  ["deepseek-ai/deepseek-v4-flash-0731", 1048000, "0.00000013", "0.00000026", "0.000000028", null],
  ["deepseek-ai/deepseek-v4.1-flash-1017", 1048000, "0.0000003", "0.0000012", "0.000000007", null],
  ["deepseek-ai/deepseek-v4.1-flash-1017-fast", 1048000, "0.0000006", "0.0000024", "0.000000014", null],
]

// What PostHog's own picker calls each model (its model catalog's labels); the
// gateway names most of them itself, and the open-weight ones it leaves bare.
const NAMES = {
  "@cf/zai-org/glm-5.2": "GLM-5.2",
  "zai-org/glm-5.2": "GLM-5.2",
  "zai-org/glm-5.3": "GLM-5.3",
  "zai-org/glm-5.3-flash": "GLM-5.3 Flash",
  "moonshotai/kimi-k3": "Kimi K3",
  "moonshotai/kimi-k3.1-pro": "Kimi K3.1 Pro",
  "deepseek-ai/deepseek-v4-flash-0731": "DeepSeek V4 Flash",
  "deepseek-ai/deepseek-v4.1-flash-1017": "DeepSeek V4.1 Flash",
  "deepseek-ai/deepseek-v4.1-flash-1017-fast": "DeepSeek V4.1 Flash Fast",
  "gpt-5": "GPT-5",
}

// nameOf is the plan's own name for a model, the gateway's when it has one, the
// id otherwise.
const nameOf = (id, given) => NAMES[id] ?? (given && given !== id ? given : id)

// ---- reasoning levels --------------------------------------------------------

// Every ladder here is what the gateway accepted, model by model — never
// Desktop's catalog, which offers `max` to GPT models that answer "does not
// support 'max'". The listing's own `reasoning.efforts` is read where it has
// one (levelsFrom), with that `max` taken back out. `ultracode` and Kimi's
// `ultra` are not gateway depths and are on none of them.
const STANDARD = ["low", "medium", "high"]
const THROUGH_MAX = [...STANDARD, "xhigh", "max"]
const THROUGH_XHIGH = [...STANDARD, "xhigh"]
// `none` turns thinking off, and only some families take it
const NONE_THROUGH_XHIGH = ["none", ...THROUGH_XHIGH]
const NONE_THROUGH_MAX = ["none", ...THROUGH_MAX]
const GLM = ["high", "max"]
// Kimi also takes `minimal`, and an `ultra` that is left off: magpie reads
// `ultra` as Codex's Ultra and switches subagent routing on for any model whose
// levels hold it (models.go: `e.AgentsV2 = slices.Contains(e.Efforts, "ultra")`).
const KIMI = ["none", "minimal", ...THROUGH_MAX]

// One table for both an id and its family: [match, levels, exact]. levelsOf walks
// it once: an exact row answers only its own id, the longest family row answers
// the rest. `gpt-5` stays exact — as a prefix it would hand `minimal` to gpt-5.1,
// which refuses it.
const LADDERS = [
  ["gpt-5", ["minimal", ...STANDARD], true],
  ["gpt-5-mini", ["minimal", ...STANDARD], true],
  // `gpt-5.2` and up take `xhigh` and refuse `none`; 5.6 and the Sol/Luna
  // families take `none` too
  ["gpt-5.2", THROUGH_XHIGH],
  ["gpt-5.4", THROUGH_XHIGH],
  ["gpt-5.5", THROUGH_XHIGH],
  ["gpt-5.6", NONE_THROUGH_XHIGH],
  ["gpt-6-astra", THROUGH_XHIGH],
  ["gpt-6-sol", NONE_THROUGH_XHIGH],
  ["gpt-6-luna", NONE_THROUGH_XHIGH],
  ["gpt-6.1-sol", THROUGH_XHIGH],
  ["gpt-6.2", THROUGH_XHIGH],
  // read off the listing where it describes one; these are the offline answers
  ["gpt-5.1", ["none", ...STANDARD], true],
  ["gpt-6.3", THROUGH_XHIGH],
  ["ergo-1.0", THROUGH_MAX],
  ["gpt-4o", [], true],
  ["gpt-4.1", [], true],
  // Claude: 4.5 and Sonnet 4.6 take the plain three; the rest go through max
  ["claude-opus-4-5", STANDARD, true],
  ["claude-opus-4", THROUGH_MAX],
  ["claude-opus-5", THROUGH_MAX],
  ["claude-fable-5", THROUGH_MAX],
  ["claude-sonnet-4-6", STANDARD, true],
  ["claude-haiku-5-5", STANDARD, true],
  ["claude-sonnet-5", THROUGH_MAX],
  // GLM takes two depths, not the ladder; the gateway serves 5.2 under two ids
  ["zai-org/glm", GLM],
  ["@cf/zai-org/glm", GLM],
  // the open-weight pairs differ from each other, so neither is a family
  ["moonshotai/kimi-k3", [], true],
  ["moonshotai/kimi-k3.1-pro", KIMI, true],
  ["deepseek-ai/deepseek-v4-flash-0731", [], true],
  // one row for both 1017 variants: the plain and the fast agree on all seven
  ["deepseek-ai/deepseek-v4.1-flash-1017", NONE_THROUGH_MAX],
]

// levelsOf is the depths a model takes: its own row, else the longest family row
// covering it, else what every Codex model has, else none. An unnamed Claude
// model yields none, which keeps an effort off a model PostHog never gave one.
function levelsOf(id) {
  let best = null
  let longest = 0
  for (const [match, levels, exact] of LADDERS) {
    if (exact) {
      // an exact row answers its own id alone, and wins wherever it sits
      if (match === id) return levels
      continue
    }
    if (match.length > longest && id.startsWith(match)) {
      best = levels
      longest = match.length
    }
  }
  return best ?? (id.startsWith("gpt-") ? STANDARD : [])
}

// levelsFrom is the ladder the listing itself describes, where it describes one:
// the OpenAI, Anthropic and Amazon rows carry the efforts the model takes and
// whether it can run with reasoning off. Two corrections on top of it, both
// measured: an OpenAI row lists `max` and the gateway answers "does not support
// 'max'" for every GPT model, and off is a level of its own only on the OpenAI
// shapes, which take "none" as reasoning_effort — the Messages API refuses
// "none" and reads no effort as off. A row that says nothing of its efforts
// falls back to the table above.
function levelsFrom(id, m, npm) {
  const r = m?.reasoning
  const efforts = (Array.isArray(r?.efforts) ? r.efforts : [])
    .filter((e) => typeof e === "string" && e)
    .filter((e) => !(e === "max" && id.startsWith("gpt-")))
  if (!efforts.length) return levelsOf(id)
  return r.can_disable === true && npm === NPM_CHAT ? ["none", ...efforts] : efforts
}

// ---- which shape a model is spoken to with -----------------------------------

// Each model's api_shapes says which API it is served on: Claude only speaks
// Anthropic's Messages API, the rest answer chat completions. A model the
// listing gives no shapes for is spoken to as its family is.
const shapesOf = (m) => (Array.isArray(m?.api_shapes) ? m.api_shapes : [])
const defaultShapes = (id) => (/^claude/.test(id) ? ["anthropic-messages"] : ["openai-chat-completions"])

function npmOf(id, shapes) {
  const s = shapes.length ? shapes : defaultShapes(id)
  if (s.includes("openai-chat-completions")) return NPM_CHAT
  if (s.includes("anthropic-messages")) return NPM_MESSAGES
  return null // a shape magpie can't speak (gemini, systemone)
}

// visionOf: the listing carries no vision flag (none of 89 models has one, and
// `capabilities` only ever says "tools"), so it comes from the family. Each
// family here answered a 1x1 red PNG against the real gateway, with
// prompt_tokens inflated by the image.
const visionOf = (id) => /^(claude|gpt|gemini|zai-org\/glm|deepseek-ai\/|moonshotai\/)/.test(id)

// takesTemperature: every GPT model refuses a temperature but its own default
// ("does not support 0.7 with this model. Only the default (1) value is
// supported"), so magpie is told to leave it out rather than earn a 400 for it.
// The rest take one.
const takesTemperature = (id) => !id.startsWith("gpt-")

// ---- reply limits ------------------------------------------------------------

// The most a reply may hold, as a client is told it. Both vendors refuse a cap
// above 128000 — "max_tokens is too large: 128001. This model supports at most
// 128000" from OpenAI, "max_tokens: 128001 > 128000" from Anthropic — and the
// open-weight backends refuse a reply sized to the window once a prompt shares
// it (deepseek-v4.1-flash-1017 400s at 262144, kimi-k3.1-pro at 133121). A
// client told the window asks for the whole window, so the window is never
// published as the reply: this is, and it sits under every model's window.
const MAX_REPLY = 128000

// outputOf is a model's reply limit as a client is told it: the cap, or a
// window smaller than it.
const outputOf = (context) => (context > 0 && context < MAX_REPLY ? context : MAX_REPLY)

const price = (v) => {
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? n : 0
}

// variants is a model at each level it takes, with what the API it is spoken to
// on reads that level from. Anthropic's Messages API takes an effort as
// output_config.effort, which its AI SDK package sets from `effort`; the
// OpenAI-shaped APIs take reasoning_effort, from `reasoningEffort`. A level
// filed under the other key is dropped and the model thinks at its default.
function variants(levels, npm) {
  const key = npm === NPM_MESSAGES ? "effort" : "reasoningEffort"
  return Object.fromEntries((levels ?? []).map((e) => [e, { [key]: e }]))
}

function modelOf(provider, region, m) {
  const levels = m.levels ?? []
  const npm = m.npm ?? NPM_CHAT
  return {
    id: m.id,
    providerID: provider.id,
    name: m.name,
    api: { id: m.id, url: api(region), npm },
    status: "active",
    headers: {},
    options: {},
    cost: { input: m.input, output: m.output, cache: { read: m.read, write: m.write } },
    limit: { context: m.context, output: outputOf(m.context) },
    // said only where the answer is no: magpie keeps the caller's temperature
    // where nothing was said, and takes it out where this is false
    ...(takesTemperature(m.id) ? {} : { temperature: false }),
    capabilities: {
      temperature: takesTemperature(m.id),
      reasoning: !!levels.length,
      attachment: !!m.vision,
      toolcall: true,
      input: { text: true, image: !!m.vision, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    release_date: m.released ?? "",
    variants: variants(levels, npm),
    // magpie's own: served at no cost to the plan's allowance — the free tier's
    // models, which need no paid plan; the account's own mark when the mint gave
    // one (models(), below)
    free: m.free ?? FREE_TIER.has(m.id),
    rate: 0,
  }
}

const fallbackModels = (provider, region) =>
  Object.fromEntries(
    FALLBACK.filter(([id]) => !BLOCKED.has(id)).map(([id, context, prompt, completion, read, write]) => [
      id,
      modelOf(provider, region, {
        id,
        name: nameOf(id),
        context,
        vision: visionOf(id),
        levels: levelsOf(id),
        npm: npmOf(id, []),
        input: price(prompt),
        output: price(completion),
        read: price(read),
        write: price(write),
      }),
    ]),
  )

// own is the list the provider was given, else the one above: the host passes
// the provider the config hook built, and a caller that passes a bare one still
// gets the plan's models.
const own = (provider, region) =>
  provider?.models && Object.keys(provider.models).length ? provider.models : fallbackModels(provider, region)

// A gateway model object as the plugin's own shape. Its prices are strings of
// dollars per token; its api_shapes say which API it is served on.
function fromGateway(id, m) {
  const npm = npmOf(id, shapesOf(m))
  return {
    id,
    name: nameOf(id, m.name || m.display_name || m.slug),
    released: typeof m.release_date === "string" ? m.release_date : "",
    context: Number(m.context_window) || 0,
    vision: visionOf(id),
    levels: levelsFrom(id, m, npm),
    npm,
    input: price(m.pricing?.prompt),
    output: price(m.pricing?.completion),
    read: price(m.pricing?.cache_read ?? m.pricing?.input_cache_read),
    write: price(m.pricing?.cache_write ?? m.pricing?.input_cache_write),
  }
}

// ---- the sign-in -------------------------------------------------------------

// listen binds one of the registered callback ports for the sign-in, whose
// redirect the authorization server then accepts (CALLBACK_PORTS above). No host
// is given, so the server takes both the ::1 and the 127.0.0.1 a browser may
// resolve localhost to.
async function listen() {
  let lastErr
  for (const port of CALLBACK_PORTS) {
    const server = createServer()
    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject)
        server.listen(port, resolve)
      })
      return { server, port }
    } catch (err) {
      lastErr = err
      // a port someone else holds: close the handle so the next one can try
      server.close(() => {})
    }
  }
  throw new Error(
    `no PostHog callback port is free (need one of ${CALLBACK_PORTS.join(", ")}): ${lastErr?.message ?? ""}`,
  )
}

const PAGE = (title, body) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title>` +
  `<body style="font:16px/1.5 system-ui;margin:4rem auto;max-width:32rem;text-align:center">` +
  `<h1 style="font-size:1.25rem">${title}</h1><p>${body}</p></body>`

// The token endpoint, as the Desktop app calls it: JSON, a public client, no
// secret. Its answer is the OAuth token response (oAuthTokenResponse).
async function token(region, body) {
  const res = await fetch(`${region.cloud}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, client_id: region.clientId }),
    signal: AbortSignal.timeout(30000),
  })
  const text = await res.text()
  let env = {}
  try {
    env = JSON.parse(text) ?? {}
  } catch {}
  if (!res.ok) {
    const why = env.error_description || env.detail || env.error || text.slice(0, 200) || res.statusText
    throw new Error(`PostHog's token endpoint: ${why} (HTTP ${res.status})`)
  }
  if (!env.access_token) throw new Error("PostHog sent back no access token")
  return env
}

// saved is a token response as the account keeps it.
function saved(region, env, extra = {}) {
  const teams = Array.isArray(env.scoped_teams) ? env.scoped_teams.filter((t) => Number.isInteger(t)) : []
  return {
    type: "success",
    refresh: env.refresh_token ?? "",
    access: env.access_token,
    expires: Date.now() + (Number(env.expires_in) || 0) * 1000,
    region: region.id,
    // a token scoped to one project names it, so the mint and the usage read
    // ask for that project rather than the account's current one
    ...(teams.length === 1 ? { project: teams[0] } : {}),
    accountId: who(env, region),
    ...extra,
  }
}

// who is the account's own name for itself, when the token says: PostHog's
// OAuth tokens name scoped organizations and teams, not people, so the region is
// what the row shows until the user names it.
const who = (env, region) => {
  const orgs = Array.isArray(env.scoped_organizations) ? env.scoped_organizations.length : 0
  const teams = Array.isArray(env.scoped_teams) ? env.scoped_teams.length : 0
  if (!orgs && !teams) return `PostHog ${region.name}`
  return `PostHog ${region.name} · ${orgs} org${orgs === 1 ? "" : "s"}, ${teams} project${teams === 1 ? "" : "s"}`
}

async function browserSignIn(inputs) {
  const region = REGIONS[inputs?.region] ?? REGIONS.us
  const { server, port } = await listen()
  const redirect = redirectFor(port)
  const verifier = randomBytes(32).toString("base64url")
  const challenge = createHash("sha256").update(verifier).digest("base64url")
  const state = randomBytes(16).toString("hex")

  let settle
  const code = new Promise((resolve) => (settle = resolve))
  let done = false
  // one exit: the timer, the answer and an abandoned sign-in all stop the
  // listener here, so the port is never held past the flow that wanted it
  const shutdown = () => {
    clearTimeout(timer)
    // close() releases the listening socket at once, which is the port; the
    // browser's keep-alive connection is left to finish the page it was sent
    server.close()
  }
  const finish = (v) => {
    if (done) return
    done = true
    settle(v)
  }
  const timer = setTimeout(() => {
    finish({ error: "timed out" })
    shutdown()
  }, CALLBACK_TIMEOUT_MS)

  server.on("request", (req, res) => {
    const url = new URL(req.url ?? "/", `http://localhost:${port}`)
    if (url.pathname !== "/callback") {
      res.writeHead(404, { "Content-Type": "text/plain" })
      res.end("not found")
      return
    }
    const q = url.searchParams
    const ok = !!q.get("code") && q.get("state") === state
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
    res.end(
      ok
        ? PAGE("Signed in to PostHog", "You can close this tab and go back to magpie.")
        : PAGE("PostHog sign-in failed", (q.get("error_description") || q.get("error") || "no code came back") + "."),
    )
    finish(ok ? { code: q.get("code") } : { error: q.get("error_description") || q.get("error") || "no code came back" })
  })

  const url = new URL(`${region.cloud}/oauth/authorize/`)
  url.searchParams.set("client_id", region.clientId)
  url.searchParams.set("redirect_uri", redirect)
  url.searchParams.set("response_type", "code")
  url.searchParams.set("code_challenge", challenge)
  url.searchParams.set("code_challenge_method", "S256")
  url.searchParams.set("scope", SCOPES)
  url.searchParams.set("state", state)
  // as the Desktop app asks: the consent picks a project, and the mint
  // authorizes against the project its token names
  url.searchParams.set("required_access_level", "project")

  return {
    url: url.toString(),
    instructions: `Sign in to PostHog (${region.name}) in the browser; this finishes by itself.`,
    method: "auto",
    async callback() {
      try {
        const got = await code
        if (got.error) return { type: "failed", error: `PostHog sign-in: ${got.error}` }
        const env = await token(region, {
          grant_type: "authorization_code",
          code: got.code,
          redirect_uri: redirect,
          code_verifier: verifier,
        })
        return saved(region, env)
      } catch (e) {
        return { type: "failed", error: e?.message ?? String(e) }
      } finally {
        shutdown()
      }
    },
  }
}

// ---- renewing the account's own token ----------------------------------------

// renewing is each refresh under way, by region and the refresh token it spends;
// renewed is what each gave, kept a minute so one that read the old refresh token
// after it was spent takes that rather than spending it again.
const renewing = new Map()
const renewed = new Map()

const refreshable = (a) => !!a.refresh
const stale = (a) => !!a.expires && Date.now() >= a.expires - EARLY_MS

function renew(a, save) {
  const region = regionOf(a)
  const key = region.id + "\n" + a.refresh
  const was = renewed.get(key)
  if (was && Date.now() - was.at < KEEP_RENEWED_MS) return Promise.resolve(merged(a, was.next))
  let r = renewing.get(key)
  if (!r) {
    r = (async () => {
      const env = await token(region, { grant_type: "refresh_token", refresh_token: a.refresh })
      const next = saved(region, env)
      // a spent refresh token's answer is worth a minute, and every rotation
      // adds a key: drop the ones that have aged out
      const now = Date.now()
      for (const [spentKey, was] of renewed) if (now - was.at >= KEEP_RENEWED_MS) renewed.delete(spentKey)
      renewed.set(key, { next, at: now })
      await save?.(next)
      return next
    })().finally(() => renewing.delete(key))
    renewing.set(key, r)
  }
  return r.then((next) => merged(a, next))
}

const TOKEN_FIELDS = ["access", "refresh", "expires", "region", "project", "accountId"]

function merged(a, next) {
  const out = { ...a }
  for (const k of TOKEN_FIELDS) if (next[k] !== undefined && next[k] !== "") out[k] = next[k]
  return out
}

// fresh is the sign-in with an access token that isn't about to end: refreshed
// (and saved) when it is. A refresh that fails leaves the access token there is,
// for the vendor's answer to tell.
async function fresh(client, a) {
  if (!stale(a) || !refreshable(a)) return a
  try {
    return await renew(a, async (next) => {
      try {
        await client?.auth?.set?.({ path: { id: "posthog" }, body: next })
      } catch {}
    })
  } catch (e) {
    if (a.access) return a
    throw e
  }
}

// refreshed is what magpie's auth.refresh gives: the fields a refresh changed,
// nothing when there is nothing to renew. magpie saves them itself.
async function refreshed(auth) {
  if (auth?.type !== "oauth" || !auth.refresh) return undefined
  const next = await renew(auth)
  const out = {}
  for (const k of TOKEN_FIELDS) if (next[k] !== undefined && next[k] !== auth[k]) out[k] = next[k]
  return Object.keys(out).length ? out : undefined
}

// bearerOf is the account's own token: the stored one, or a pasted `pha_` access
// token (an "api" sign-in). It is what the mint is called with, never what the
// gateway takes.
const bearerOf = (a) => (a?.type === "api" ? a.key ?? "" : a?.access ?? "")

// signedIn is what every read starts from: the account with a bearer that isn't
// about to end (refreshed when it was), or null when nothing is signed in.
// getAuth may be the stored account or the host's reader of it.
async function signedIn(client, getAuth) {
  const auth = typeof getAuth === "function" ? await getAuth() : getAuth
  if (!auth || (!auth.access && !auth.key)) return null
  const a = await fresh(client, auth)
  const bearer = bearerOf(a)
  return bearer ? { auth: a, region: regionOf(a), bearer } : null
}

// ---- the gateway token -------------------------------------------------------

// serverExpiry is a mint's `expires_at` in this machine's clock, read against the
// server's own as Desktop's GatewayTokenService reads it: the Date header shifted
// by half the round trip. A five-minute token is short enough that a clock minutes
// off would expire a fresh one, or keep a dead one.
function serverExpiry(res, started, expiresAt) {
  const at = Date.parse(expiresAt ?? "")
  if (!Number.isFinite(at)) return NaN
  const header = Date.parse(res.headers.get("date") ?? "")
  if (!Number.isFinite(header)) return at
  const now = Date.now()
  return at - (header + (now - started) / 2 - now)
}

// The mint's answer, as this plugin holds it. `expiresAt` is epoch ms on this
// machine's clock, or NaN when the mint named none.
function gatewayToken(region, env, expiresAt) {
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
const minted = new Map()

// mint asks Django for a gateway token for the account's project, as Desktop's
// GatewayTokenService does. Any non-201 is a refusal, and its `reason` says
// which — the same reasons Desktop's card explains.
async function mint(region, project, bearer) {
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

const MINT_HINTS = {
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

const explainedMint = (e) => (MINT_HINTS[e?.reason] ? `${e.message} — ${MINT_HINTS[e.reason]}` : e?.message ?? String(e))

// gatewayFor is the gateway token for an account's project: the one held while it
// is good, a mint when it is not, and the same promise to every caller that
// arrives during a mint. `stale` forces a new one (a 401 from the gateway).
async function gatewayFor(s, stale = false) {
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
    const now = Date.now()
    for (const [k, e] of minted) if (k !== key && !e.inFlight && e.value && now > e.value.expiresAt + 60_000) minted.delete(k)
    return value
  })().finally(() => {
    entry.inFlight = null
  })
  minted.set(key, entry)
  return entry.inFlight
}

// ---- the allowance -----------------------------------------------------------

const ISO = (v) => {
  if (v === undefined || v === null || v === "") return undefined
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString()
}

// ---- the spend limit ---------------------------------------------------------

// A plugin option caps what the plan's own credits may reach: `maxCredits`, set
// with magpie plugin options posthog '{"maxCredits": 1900}'. A credit is a cent
// (`_USD_PER_CREDIT = 0.01` in desktop_access.py), so `limit_usd: 21` is 2100 of
// them; the cap is the user's ceiling under the plan's own.
//
// The plan's reading alone cannot hold it: the usage report is written once a day
// and `used_usd` lags by up to one, so a day's spend could cross the cap before
// the number moved. What this process has spent since that reading is added on
// top, priced from the gateway's own per-token figures.
const BUDGET_EVERY_MS = 5 * 60_000
const USD_PER_CREDIT = 0.01

// capOf is the ceiling set on the plugin, in credits and in dollars, or null.
const capOf = (options) => {
  const v = Number(options?.maxCredits)
  return Number.isFinite(v) && v > 0 ? { credits: v, usd: v * USD_PER_CREDIT } : null
}

// PRICES is what each model costs per token, by lower-case id: the gateway's own
// list once models() has read it, the fallback table until then.
const PRICES = new Map(
  FALLBACK.map(([id, , prompt, completion, read, write]) => [
    id.toLowerCase(),
    { input: price(prompt), output: price(completion), read: price(read), write: price(write) },
  ]),
)

// remember takes a model's prices as the gateway lists them.
const remember = (m) =>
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
function costOf(id, u) {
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
const spent = new Map()
// the allowance is the project's, not the token's — keying by the bearer would
// throw the local tally away every time the sign-in refreshes
const spendKey = (s) => `${s.region.id}\n${projectOf(s.auth)}`
const blank = () => ({ server: 0, since: 0, at: 0 })
const usedOf = (m) => (m ? m.server + m.since : 0)

// noted folds a reading of the usage endpoint into the meter: its dollars are the
// floor, and what was spent here is cut by however much they grew, so a reading
// that caught up isn't counted twice.
function noted(key, usedUsd) {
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
function spentOn(key, usd) {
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
function lastUsage(text) {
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
function metered(res, id, add) {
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
const capped = (usedUsd, cap) => {
  const used = Math.round(usedUsd / USD_PER_CREDIT)
  return (
    `this plugin's credit cap is reached: the plan is at ${used} of the ${cap.credits} credits set on it (maxCredits). ` +
    `Raise it with magpie plugin options posthog '{"maxCredits": <credits>}', or wait for the billing period to end.`
  )
}

// usageReads is each project's last reading of the usage endpoint, and the read
// under way: a request path asks once per BUDGET_EVERY_MS, not once per call.
const usageReads = new Map()

// usageCall is the plan's allowance endpoint, asked with the account's own token.
const usageCall = (s) =>
  fetch(usageUrl(s.region, projectOf(s.auth)), {
    headers: { Authorization: `Bearer ${s.bearer}`, Accept: "application/json" },
    signal: AbortSignal.timeout(20000),
  })

// readUsage asks for the plan's dollars and folds them into the meter. A failed
// read keeps the last good one, so an outage never reads as "nothing spent".
async function readUsage(s) {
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

// modelIn is the model a request body names, "" when it names none. A body can
// be most of a megabyte and this runs before every request under a ceiling, so
// the root's `"model":"…"` is read off the text instead of the whole body being
// parsed — a prompt's own quotes are escaped (`\"model\"`), which the pattern
// cannot match. A key that is there but nested (last `{` before it is not the
// opening one) takes the parse after all.
const modelIn = (body) => {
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
function usageOf(body, meter = {}) {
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

// ---- answers -----------------------------------------------------------------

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

// ---- parameters the gateway's models refuse ----------------------------------

// The most refusals one request is mended through. Each pass takes one
// parameter out, and a body has a handful the GPT models reject.
const REPAIRS = 4

// The parameters an OpenAI-served model refuses: `max_tokens` becomes the field
// those models take, the rest come out. A temperature names the one value it does
// take in the refusal, so the mended body keeps that value.
const TAKEN_OUT = ["top_p", "presence_penalty", "frequency_penalty", "logprobs", "top_logprobs", "stop", "parallel_tool_calls"]

// The two names a reply cap goes by, and what a model says when it is handed one
// above what it takes: "max_tokens is too large: 128001 ... at most 128000",
// "max_tokens: 128001 > 128000, which is the maximum allowed number of output
// tokens", "The requested token limit exceeds the model limit".
const CAPS = ["max_completion_tokens", "max_tokens"]
const TOO_LARGE = /context_length_exceeded|max_tokens is too large|token limit exceeds|maximum allowed number of output tokens/i

// repair is the body with the parameter the refusal names taken out, or null
// when the refusal isn't one it can mend (a real error is left to be shown).
function repair(body, why) {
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
async function explained(res) {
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
// last answer comes back as it is, refusals included. The GPT models are served on
// OpenAI's terms — refusing `max_tokens`, a temperature other than theirs,
// sometimes sampling — while the client speaks chat completions regardless.
async function attempt(input, init, s, held) {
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
async function guardCap(options, s) {
  const cap = capOf(options)
  if (cap === null) return null
  await readUsage(s)
  const used = usedOf(spent.get(spendKey(s)))
  if (used >= cap.usd) throw Object.assign(new Error(capped(used, cap)), { signIn: "kept" })
  return cap
}

// retryShortly is a request answered 503 with what went wrong, the shape an
// agent SDK retries: the refused gateway token could not be replaced yet.
const retryShortly = (e) => {
  const headers = new Headers({ "content-type": "application/json", "retry-after": "5", "X-Magpie-Sign-In": "kept" })
  return new Response(JSON.stringify({ error: { message: e?.message ?? String(e), type: "api_error" } }), {
    status: 503,
    statusText: "Service Unavailable",
    headers,
  })
}

const kept = (res) => {
  const headers = new Headers(res.headers)
  headers.set("X-Magpie-Sign-In", "kept")
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}

// ---- the plugin --------------------------------------------------------------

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
    async models(provider, { auth }) {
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
  modelIn,
  PRICES,
  remember,
  merged,
  stale,
  refreshed,
  bearerOf,
  signedIn,
  gatewayToken,
  serverExpiry,
  gatewayFor,
  mint,
  minted,
  explained,
  explainedMint,
  HINTS,
  renewing,
  renewed,
}
