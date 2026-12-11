// Google sign-in (OpenID Connect: authorization code with PKCE, state and nonce) for a tldraw office auth module.
// node:crypto only. The module answers the login and callback paths in its middleware and hands the result to signIn().
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto"

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
const TOKEN_URL = "https://oauth2.googleapis.com/token"
const CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs"
const ISSUERS = ["https://accounts.google.com", "accounts.google.com"]
const STATE_COOKIE = "office_oauth_state"
const PENDING_MS = 10 * 60_000

const b64u = (b) => Buffer.from(b).toString("base64url")
const pending = new Map() // state -> { verifier, nonce, returnTo, at }
let keyCache = { at: 0, url: null, keys: new Map() }
let lastRefetch = 0

async function loadKeys(certsUrl, force) {
	if (!force && keyCache.url === certsUrl && Date.now() - keyCache.at < 3_600_000) return keyCache.keys
	if (force && keyCache.url === certsUrl && Date.now() - lastRefetch < 60_000) return keyCache.keys
	lastRefetch = Date.now()
	const r = await fetch(certsUrl, { signal: AbortSignal.timeout(5000) })
	if (!r.ok) throw new Error("could not fetch Google keys: HTTP " + r.status)
	const { keys } = await r.json()
	keyCache = { at: Date.now(), url: certsUrl, keys: new Map(keys.filter((k) => k.kty === "RSA").map((k) => [k.kid, createPublicKey({ key: k, format: "jwk" })])) }
	return keyCache.keys
}

/** Returns the claims of a valid Google ID token for this client (and nonce), or null. Never throws for a bad token. */
export async function verifyIdToken(token, { clientId, nonce, certsUrl = CERTS_URL, now = Date.now() }) {
	try {
		const parts = String(token ?? "").split(".")
		if (parts.length !== 3) return null
		const header = JSON.parse(Buffer.from(parts[0], "base64url").toString())
		const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString())
		if (header.alg !== "RS256" || !header.kid) return null
		let key = (await loadKeys(certsUrl, false)).get(header.kid)
		if (!key) key = (await loadKeys(certsUrl, true)).get(header.kid)
		if (!key || !verify("RSA-SHA256", Buffer.from(parts[0] + "." + parts[1]), key, Buffer.from(parts[2], "base64url"))) return null
		if (!ISSUERS.includes(claims.iss)) return null
		if (claims.aud !== clientId) return null
		const t = Math.floor(now / 1000)
		if (typeof claims.exp !== "number" || claims.exp <= t) return null
		if (typeof claims.iat === "number" && claims.iat > t + 300) return null
		if (!nonce || claims.nonce !== nonce) return null
		if (claims.email_verified !== true || typeof claims.email !== "string" || !claims.email.includes("@")) return null
		return claims
	} catch { return null }
}

function prune() {
	const cutoff = Date.now() - PENDING_MS
	for (const [k, v] of pending) if (v.at < cutoff) pending.delete(k)
	while (pending.size > 1000) pending.delete(pending.keys().next().value)
}

function cookie(request, name) {
	for (const part of (request.headers.get("cookie") ?? "").split(";")) {
		const i = part.indexOf("=")
		if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim()
	}
	return null
}

/** Starts a sign-in: remembers state, PKCE verifier and nonce, and redirects to Google. */
export function startSignIn({ clientId, origin, returnTo, callbackPath }) {
	prune()
	const state = b64u(randomBytes(24)), verifier = b64u(randomBytes(32)), nonce = b64u(randomBytes(16))
	pending.set(state, { verifier, nonce, returnTo: String(returnTo ?? "/").slice(0, 4096), at: Date.now() })
	const u = new URL(AUTH_URL)
	u.search = new URLSearchParams({
		client_id: clientId, redirect_uri: origin + callbackPath, response_type: "code", scope: "openid email profile",
		state, nonce, code_challenge: b64u(createHash("sha256").update(verifier).digest()), code_challenge_method: "S256", prompt: "select_account",
	})
	const secure = origin.startsWith("https:") ? "; Secure" : ""
	return new Response(null, { status: 302, headers: { location: u.href, "set-cookie": `${STATE_COOKIE}=${state}; Path=${callbackPath}; HttpOnly; SameSite=Lax; Max-Age=600${secure}`, "cache-control": "no-store" } })
}

/** Finishes a sign-in on the callback: { email, name, returnTo } or { error }. The state must match this browser's cookie. */
export async function finishSignIn({ request, clientId, clientSecret, origin, callbackPath, tokenUrl = TOKEN_URL, certsUrl = CERTS_URL }) {
	const url = new URL(request.url)
	if (url.searchParams.get("error")) return { error: "Google sign-in was cancelled or refused." }
	const state = url.searchParams.get("state"), code = url.searchParams.get("code")
	const p = state && pending.get(state)
	if (!p || !code || cookie(request, STATE_COOKIE) !== state || Date.now() - p.at > PENDING_MS) return { error: "This sign-in link expired or was opened in another browser. Start again." }
	pending.delete(state)
	let tokens
	try {
		const r = await fetch(tokenUrl, {
			method: "POST", signal: AbortSignal.timeout(10_000),
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: origin + callbackPath, grant_type: "authorization_code", code_verifier: p.verifier }),
		})
		if (!r.ok) return { error: "Google did not accept the sign-in (HTTP " + r.status + ")." }
		tokens = await r.json()
	} catch { return { error: "Could not reach Google." } }
	const claims = await verifyIdToken(tokens.id_token, { clientId, nonce: p.nonce, certsUrl })
	if (!claims) return { error: "Google's answer could not be verified." }
	const email = claims.email.toLowerCase()
	return { email, name: claims.name || email.split("@")[0], returnTo: p.returnTo }
}
