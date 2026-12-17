// PostHog's own sign-in: the browser flow (PKCE S256 on a loopback port), the
// pasted access token, and renewing what the account holds.

import { createHash, randomBytes } from "node:crypto"
import { createServer } from "node:http"

// PostHog Cloud's two regions, each with the Desktop app's client id (a public
// client: PKCE, no secret) and the AI gateway that serves its coding plan.
export const REGIONS = {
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

export const REGION_PROMPT = {
  type: "select",
  key: "region",
  message: "Which PostHog region is the account on?",
  options: [
    { label: "US (us.posthog.com)", value: "us" },
    { label: "EU (eu.posthog.com)", value: "eu" },
  ],
  validate: (v) => (REGIONS[v] ? "" : "pick us or eu"),
}

// llm_gateway:read is the raw scope the mint checks; identity scopes come with
// it. billing:read is not needed: /desktop/usage/ carries the plan's dollars.
export const SCOPES = "openid profile email llm_gateway:read"
const CALLBACK_TIMEOUT_MS = 5 * 60 * 1000
export const EARLY_MS = 60 * 1000 // a token this close to its end is refreshed before a request
export const LEAD_MS = 5 * 60 * 1000 // and this close, magpie renews it ahead of time (auth.refresh)
const KEEP_RENEWED_MS = 60 * 1000 // how long a refresh's answer stands for the refresh token it spent

// The ports the posthog_code app registers for its loopback redirect
// (setup_tasks_oauth.py). PostHog strips an unregistered port down to the
// portless http://localhost/callback, which matches no registered URI, so
// /authorize answers "Mismatching redirect URI": the callback has to be on one
// of these two.
export const CALLBACK_PORTS = [8237, 8239]
export const redirectFor = (port) => `http://localhost:${port}/callback`

export const regionOf = (a) => REGIONS[a?.region] ?? REGIONS[a?.metadata?.region] ?? REGIONS.us
export const api = (r) => `${r.gateway}/v1`
export const modelsUrl = (r) => `${r.gateway}/v1/models`
// the project the account is scoped to, else the account's current one
export const projectOf = (a) => a?.project ?? "@current"
export const mintUrl = (r, project) => `${r.cloud}/api/projects/${project}/desktop/gateway_token/`
export const usageUrl = (r, project) => `${r.cloud}/api/projects/${project}/desktop/usage/`

// ---- the browser flow --------------------------------------------------------

// listen binds one of the registered callback ports for the sign-in, whose
// redirect the authorization server then accepts. No host is given, so the
// server takes both the ::1 and the 127.0.0.1 a browser may resolve localhost to.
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
  throw new Error(`no PostHog callback port is free (need one of ${CALLBACK_PORTS.join(", ")}): ${lastErr?.message ?? ""}`)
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
export function saved(region, env, extra = {}) {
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
export const who = (env, region) => {
  const orgs = Array.isArray(env.scoped_organizations) ? env.scoped_organizations.length : 0
  const teams = Array.isArray(env.scoped_teams) ? env.scoped_teams.length : 0
  if (!orgs && !teams) return `PostHog ${region.name}`
  return `PostHog ${region.name} · ${orgs} org${orgs === 1 ? "" : "s"}, ${teams} project${teams === 1 ? "" : "s"}`
}

export async function browserSignIn(inputs) {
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
export const renewing = new Map()
export const renewed = new Map()

export const refreshable = (a) => !!a.refresh
export const stale = (a) => !!a.expires && Date.now() >= a.expires - EARLY_MS

const TOKEN_FIELDS = ["access", "refresh", "expires", "region", "project", "accountId"]

export function merged(a, next) {
  const out = { ...a }
  for (const k of TOKEN_FIELDS) if (next[k] !== undefined && next[k] !== "") out[k] = next[k]
  return out
}

function renew(a) {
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
      return next
    })().finally(() => renewing.delete(key))
    renewing.set(key, r)
  }
  return r.then((next) => merged(a, next))
}

const ID = { path: { id: "posthog" } }

async function save(client, a, next) {
  try {
    // the account's stored record, its type included: what is given replaces
    // what was kept, nothing is merged
    await client?.auth?.set?.({ path: ID.path, body: merged(a, next) })
  } catch {}
}

// fresh is the sign-in with an access token that isn't about to end: refreshed
// (and saved) when it is. A refresh that fails leaves the access token there is,
// for the vendor's answer to tell.
//
// magpie offers client.auth.lock({path}, fn): fn runs holding the account's
// renewal lock, which magpie's own renewal and every other host take too, with
// the sign-in as it is stored now — so a token another host renewed and saved
// meanwhile is taken rather than spent again (a refresh token PostHog spends
// once). An older magpie answers with a stub that never runs fn, which is what
// `ran` tells apart.
export async function fresh(client, a) {
  if (!stale(a) || !refreshable(a)) return a
  // one renewal, once: holding the lock when there is one, and taking the
  // sign-in another host saved meanwhile instead of spending the same refresh token
  const flow = async (stored) => {
    if (stored?.refresh && stored.refresh !== a.refresh && stored.access) return merged(a, stored)
    const next = await renew(a)
    await save(client, a, next)
    return next
  }
  try {
    if (typeof client?.auth?.lock !== "function") return await flow(a)
    let ran = false
    const out = await client.auth.lock(ID, function (stored) {
      ran = true
      return flow(stored)
    })
    return ran ? out ?? a : await flow(a)
  } catch (e) {
    if (a.access) return a
    throw e
  }
}

// refreshed is what magpie's auth.refresh gives: the fields a refresh changed,
// nothing when there is nothing to renew. magpie holds the lock around it and
// saves them itself.
export async function refreshed(auth) {
  if (auth?.type !== "oauth" || !auth.refresh) return undefined
  const next = await renew(auth)
  const out = {}
  for (const k of TOKEN_FIELDS) if (next[k] !== undefined && next[k] !== auth[k]) out[k] = next[k]
  return Object.keys(out).length ? out : undefined
}

// bearerOf is the account's own token: the stored one, or a pasted `pha_` access
// token (an "api" sign-in). It is what the mint is called with, never what the
// gateway takes.
export const bearerOf = (a) => (a?.type === "api" ? a.key ?? "" : a?.access ?? "")

// signedIn is what every read starts from: the account with a bearer that isn't
// about to end (refreshed when it was), or null when nothing is signed in.
// getAuth may be the stored account or the host's reader of it.
export async function signedIn(client, getAuth) {
  const auth = typeof getAuth === "function" ? await getAuth() : getAuth
  if (!auth || (!auth.access && !auth.key)) return null
  const a = await fresh(client, auth)
  const bearer = bearerOf(a)
  return bearer ? { auth: a, region: regionOf(a), bearer } : null
}
