// What PostHog's desktop product pins, and what the gateway lists, in magpie's
// model shape. Everything a model says of itself is decided here.
//
// Two sources feed this: the static tables below (the plan's pin and prices,
// which seed the signed-out list and the offline fallback) and the gateway's own
// listing rows (fromGateway), which win once an account is signed in. The static
// tables are read from the upstream source at the time they were taken:
// gateway_model_pin.py for PRODUCT_MODELS/FREE_TIER/BLOCKED, /v1/models for
// FALLBACK.

export const NPM_CHAT = "@ai-sdk/openai-compatible"
export const NPM_MESSAGES = "@ai-sdk/anthropic"

// What the desktop product pins (gateway_model_pin.py), for a mint that gives no
// product list: DESKTOP_AGENT_MODELS, which adds the SDK's implicit models and the
// legacy ids older app builds call.
export const PRODUCT_MODELS = [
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
  "gpt-4o-2024-11-20",
  "gpt-4o-2024-08-06",
  "ergo-1.0",
]

// What a free plan may call (FREE_TIER_MODELS in gateway_model_pin.py): what the
// free marks on a signed-out list, and exactly what a free credential reaches. GLM
// 5.2 is listed twice because older clients send `@cf/`.
export const FREE_TIER = new Set([
  "@cf/zai-org/glm-5.2",
  "zai-org/glm-5.2",
  "deepseek-ai/deepseek-v4-flash-0731",
  "deepseek-ai/deepseek-v4.1-flash-1017",
  "moonshotai/kimi-k3",
  "moonshotai/kimi-k3.1-pro",
  "zai-org/glm-5.3-flash",
])
export const FREE_TIER_LIST = [...new Set([...FREE_TIER].map((id) => id.replace(/^@cf\//, "")))].join(", ")

// The models PostHog's own app never lists, bare and vendor-prefixed. The
// product pin leaves most out already; this keeps a gateway that lists one from
// offering it.
export const BLOCKED = new Set(
  ["gpt-5-mini", "gpt-5.2", "gpt-5.3", "gpt-5.3-codex"].flatMap((id) => [id, `openai/${id}`]).concat(
    ["claude-opus-4-5", "claude-opus-4-6", "claude-sonnet-4-5", "claude-haiku-4-5"].flatMap((id) => [id, `anthropic/${id}`]),
  ),
)

// The gateway's own catalogue, for a signed-out account or a list it won't give:
// [id, context, prompt, completion, cache read, cache write], prices per token as
// /v1/models quotes them.
export const FALLBACK = [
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
  ["gpt-4o-2024-11-20", 128000, "0.0000025", "0.00001", "0.00000125", null],
  ["gpt-4o-2024-08-06", 128000, "0.0000025", "0.00001", "0.00000125", null],
  ["gpt-4.1", 1047576, "0.000002", "0.000008", "0.0000005", null],
  ["gpt-5.1", 400000, "0.00000125", "0.00001", "0.000000125", null],
  ["gpt-5.4", 1050000, "0.0000025", "0.000015", "0.00000025", null],
  ["gpt-5.5", 1050000, "0.000005", "0.00003", "0.0000005", null],
  ["gpt-5.6-luna", 1050000, "0.0000002", "0.0000012", "0.00000002", "0.00000025"],
  ["gpt-5.6-sol", 1050000, "0.000005", "0.00003", "0.0000005", "0.00000625"],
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
  ["deepseek-ai/deepseek-v4-flash-0731", 1048000, "0.0000003", "0.0000012", "0.000000007", null],
  ["deepseek-ai/deepseek-v4.1-flash-1017", 1048000, "0.0000003", "0.0000012", "0.000000007", null],
  ["deepseek-ai/deepseek-v4.1-flash-1017-fast", 1048000, "0.0000006", "0.0000024", "0.000000014", null],
]

// What PostHog's own picker calls each model (its model catalog's labels); the
// gateway names most of them itself, and the open-weight ones it leaves bare.
export const NAMES = {
  "@cf/zai-org/glm-5.2": "GLM-5.2",
  "zai-org/glm-5.2": "GLM-5.2",
  "zai-org/glm-5.3": "GLM-5.3",
  "zai-org/glm-5.3-flash": "GLM-5.3 Flash",
  "moonshotai/kimi-k3": "Kimi K3",
  "moonshotai/kimi-k3.1-pro": "Kimi K3.1 Pro",
  "deepseek-ai/deepseek-v4-flash-0731": "DeepSeek V4 Flash",
  "deepseek-ai/deepseek-v4.1-flash-1017": "DeepSeek V4.1 Flash",
  "deepseek-ai/deepseek-v4.1-flash-1017-fast": "DeepSeek V4.1 Flash Fast",
  "gpt-4o-2024-11-20": "GPT-4o (2024-11-20)",
  "gpt-4o-2024-08-06": "GPT-4o (2024-08-06)",
  "gpt-5": "GPT-5",
}

// nameOf is the plan's own name for a model, the gateway's when it has one, the
// id otherwise.
export const nameOf = (id, given) => NAMES[id] ?? (given && given !== id ? given : id)

// ---- reasoning levels --------------------------------------------------------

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
// the rest. The ladder is what the gateway accepted, model by model — never
// Desktop's catalog, which offers `max` to GPT models that answer "does not
// support 'max'". The listing's own `reasoning.efforts` is read where it has one
// (levelsFrom), with that `max` taken back out.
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
  ["gpt-4o-2024-11-20", [], true],
  ["gpt-4o-2024-08-06", [], true],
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

// levelsOf is the depths a model takes offline: its own row, else the longest
// family row covering it, else what every Codex model has, else none.
export function levelsOf(id) {
  let best = null
  let longest = 0
  for (const [match, levels, exact] of LADDERS) {
    // an exact row answers its own id alone, and wins wherever it sits
    if (exact) {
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
export function levelsFrom(id, m, npm) {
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

export function npmOf(id, shapes) {
  const s = shapes.length ? shapes : defaultShapes(id)
  if (s.includes("openai-chat-completions")) return NPM_CHAT
  if (s.includes("anthropic-messages")) return NPM_MESSAGES
  return null // a shape magpie can't speak (gemini, systemone)
}

// visionOf: the listing carries no vision flag (none of 89 models has one, and
// `capabilities` only ever says "tools"), so it comes from the family. Each
// family here answered a 1x1 red PNG against the real gateway, with
// prompt_tokens inflated by the image.
export const visionOf = (id) => /^(claude|gpt|gemini|zai-org\/glm|deepseek-ai\/|moonshotai\/)/.test(id)

// strictGpt: the GPT models that take only their own default temperature (1)
// and refuse the sampling parameters beside it ("does not support 0.7 with this
// model. Only the default (1) value is supported"): gpt-6*, gpt-5.5, gpt-5.6
// and the plain gpt-5 (-mini). gpt-4o, gpt-4.1 and gpt-5.1/5.2/5.4 accept a
// temperature and top_p like any other model — measured against the gateway.
export const strictGpt = (id) => /^gpt-(?:6|5\.5|5\.6)/.test(id) || /^gpt-5(-|$)/.test(id)

// noMaxTokens: the GPT families that refuse a reply cap named max_tokens ("Use
// 'max_completion_tokens' instead") and a stop sequence: every gpt-5 and gpt-6
// model. gpt-4o and gpt-4.1 take both.
export const noMaxTokens = (id) => /^gpt-(?:5|6)/.test(id)

// takesTemperature: magpie is told to leave a temperature out only on the
// families that refuse one (Provider.RejectsTemperature), not on every GPT.
const takesTemperature = (id) => !strictGpt(id)

// ---- reply limits ------------------------------------------------------------

// The most a reply may hold, as a client is told it. Both vendors refuse a cap
// above 128000 — "max_tokens is too large: 128001 ... at most 128000" from
// OpenAI, "max_tokens: 128001 > 128000" from Anthropic — and the open-weight
// backends refuse a reply sized to the window once a prompt shares it
// (deepseek-v4.1-flash-1017 400s at 262144, kimi-k3.1-pro at 133121). A client
// told the window asks for the whole window, so the window is never published as
// the reply: this is, and it sits under every model's window.
export const MAX_REPLY = 128000

// outputOf is a model's reply limit as a client is told it: the cap, or a
// window smaller than it.
export const outputOf = (context) => (context > 0 && context < MAX_REPLY ? context : MAX_REPLY)

export const price = (v) => {
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? n : 0
}

// variants is a model at each level it takes, with what the API it is spoken to
// on reads that level from. Anthropic's Messages API takes an effort as
// output_config.effort, which its AI SDK package sets from `effort`; the
// OpenAI-shaped APIs take reasoning_effort, from `reasoningEffort`. A level
// filed under the other key is dropped and the model thinks at its default.
export function variants(levels, npm) {
  const key = npm === NPM_MESSAGES ? "effort" : "reasoningEffort"
  return Object.fromEntries((levels ?? []).map((e) => [e, { [key]: e }]))
}

// A model as magpie's config and models hook take it.
export function modelOf(provider, region, m) {
  const levels = m.levels ?? []
  const npm = m.npm ?? NPM_CHAT
  return {
    id: m.id,
    providerID: provider.id,
    name: m.name,
    api: { id: m.id, url: `${region.gateway}/v1`, npm },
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
    // magpie's own: served at no cost to the plan's allowance, and the account's
    // own mark when the mint gave one (models() in index.mjs)
    free: m.free ?? FREE_TIER.has(m.id),
    rate: 0,
  }
}

// A gateway model object as the plugin's own shape. Its prices are strings of
// dollars per token; its api_shapes say which API it is served on.
export function fromGateway(id, m) {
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

export const fallbackModels = (provider, region) =>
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
export const own = (provider, region) =>
  provider?.models && Object.keys(provider.models).length ? provider.models : fallbackModels(provider, region)

// served narrows the gateway's listing to the models the account's product pin
// serves, as Desktop's own session does: /v1/models itself is unfiltered (every
// product's models), so the pin decides, and what the credential's allowed list
// names (the free tier when it names none) is marked free.
export function served(rows, gw) {
  const product = new Set(gw.product)
  const allowed = gw.allowed === null ? null : new Set(gw.allowed)
  const ms = []
  for (const raw of rows) {
    const id = raw?.id
    if (!id || raw.visibility === "hidden" || raw.supported_in_api === false) continue
    const names = [id, raw.canonical, ...(Array.isArray(raw.aliases) ? raw.aliases : [])].filter(Boolean)
    if (!names.some((n) => product.has(n))) continue
    if (BLOCKED.has(String(id).toLowerCase())) continue
    const m = fromGateway(id, raw)
    if (!m.npm) continue // a shape magpie can't speak
    // free means no cost to the allowance: a free credential calls exactly the
    // tier, and a paid one bills every model it calls, the tier's included.
    // FREE_TIER_MODELS is only the free plan's allow-list
    // (desktop_gateway_token.plan_allowed_models), never an exemption.
    m.free = gw.plan !== "paid" && (allowed ? names.some((n) => allowed.has(n)) : FREE_TIER.has(id))
    ms.push(m)
  }
  return ms
}
