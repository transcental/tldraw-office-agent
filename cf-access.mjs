// Verifies the signed token (JWT) that Cloudflare Access adds to every request it lets through
// (header Cf-Access-Jwt-Assertion): RS256 signature against the team's published keys, issuer, audience, expiry.
// Standalone (node:crypto only) so it can be tested without the server.
import { createPublicKey, verify } from "node:crypto"

const b64 = (s) => Buffer.from(s, "base64url")
const keyCache = new Map() // teamDomain -> { at, keys: Map(kid -> KeyObject) }
let lastRefetch = 0

async function loadKeys(teamDomain, jwksUrl, force) {
	const c = keyCache.get(teamDomain)
	if (c && !force && Date.now() - c.at < 3_600_000) return c.keys
	if (force && Date.now() - lastRefetch < 60_000 && c) return c.keys // at most one forced refetch a minute
	lastRefetch = Date.now()
	const r = await fetch(jwksUrl ?? `https://${teamDomain}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(5000) })
	if (!r.ok) throw new Error("could not fetch Access keys: HTTP " + r.status)
	const { keys } = await r.json()
	const map = new Map(keys.filter((k) => k.kty === "RSA").map((k) => [k.kid, createPublicKey({ key: k, format: "jwk" })]))
	keyCache.set(teamDomain, { at: Date.now(), keys: map })
	return map
}

/** Returns { email, sub } for a valid token, or null. Never throws for a bad token. */
export async function verifyAccessJwt(token, { teamDomain, aud, jwksUrl, now = Date.now() }) {
	try {
		const parts = String(token ?? "").split(".")
		if (parts.length !== 3) return null
		const header = JSON.parse(b64(parts[0]).toString()), claims = JSON.parse(b64(parts[1]).toString())
		if (header.alg !== "RS256" || !header.kid) return null
		let keys = await loadKeys(teamDomain, jwksUrl, false)
		let key = keys.get(header.kid)
		if (!key) { keys = await loadKeys(teamDomain, jwksUrl, true); key = keys.get(header.kid) }
		if (!key) return null
		if (!verify("RSA-SHA256", Buffer.from(parts[0] + "." + parts[1]), key, b64(parts[2]))) return null
		if (claims.iss !== `https://${teamDomain}`) return null
		const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
		if (!aud || !auds.includes(aud)) return null
		const t = Math.floor(now / 1000)
		if (typeof claims.exp !== "number" || claims.exp <= t) return null
		if (typeof claims.nbf === "number" && claims.nbf > t + 30) return null
		if (typeof claims.email !== "string" || !claims.email.includes("@")) return null
		return { email: claims.email.toLowerCase(), sub: claims.sub }
	} catch { return null }
}
