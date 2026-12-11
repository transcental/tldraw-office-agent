// Offline test of google-signin.mjs: local RSA key, local JWKS and token endpoints, full start -> callback flow,
// plus forged, replayed and mismatched cases.
import { generateKeyPairSync, createSign } from "node:crypto"
import { createServer } from "node:http"
import { startSignIn, finishSignIn, verifyIdToken } from "../google-signin.mjs"

const good = generateKeyPairSync("rsa", { modulusLength: 2048 }), evil = generateKeyPairSync("rsa", { modulusLength: 2048 })
const jwk = { ...good.publicKey.export({ format: "jwk" }), kid: "g1", alg: "RS256", use: "sig" }
const b = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const sign = (claims, priv = good.privateKey, header = { alg: "RS256", kid: "g1", typ: "JWT" }) => {
	const body = b(header) + "." + b(claims); return body + "." + createSign("RSA-SHA256").update(body).sign(priv).toString("base64url")
}
const CLIENT = "cid.apps.googleusercontent.com", ORIGIN = "https://office.example", CB = "/auth/callback"
const t = Math.floor(Date.now() / 1000)
let nextClaims = null, lastTokenBody = null
const srv = createServer((req, res) => {
	let data = ""; req.on("data", (c) => (data += c)); req.on("end", () => {
		res.setHeader("content-type", "application/json")
		if (req.url === "/certs") return res.end(JSON.stringify({ keys: [jwk] }))
		lastTokenBody = new URLSearchParams(data)
		res.end(JSON.stringify({ id_token: typeof nextClaims === "string" ? nextClaims : sign(nextClaims) }))
	})
})
await new Promise((r) => srv.listen(0, "127.0.0.1", r))
const base = `http://127.0.0.1:${srv.address().port}`, certsUrl = base + "/certs", tokenUrl = base + "/token"
let failed = 0
const ok = (label, cond) => { console.log((cond ? "PASS " : "FAIL ") + label); if (!cond) failed++ }

function begin(returnTo = "/f/abc") {
	const r = startSignIn({ clientId: CLIENT, origin: ORIGIN, returnTo, callbackPath: CB })
	const loc = new URL(r.headers.get("location")), state = loc.searchParams.get("state"), nonce = loc.searchParams.get("nonce")
	const cookie = r.headers.get("set-cookie").split(";")[0]
	return { r, loc, state, nonce, cookie }
}
const callback = (q, cookie) => finishSignIn({ request: new Request(ORIGIN + CB + "?" + new URLSearchParams(q), { headers: cookie ? { cookie } : {} }), clientId: CLIENT, clientSecret: "s3cret", origin: ORIGIN, callbackPath: CB, tokenUrl, certsUrl })
const claims = (nonce, extra = {}) => ({ iss: "https://accounts.google.com", aud: CLIENT, exp: t + 600, iat: t, nonce, email: "Amber@Example.com", email_verified: true, name: "Amber", sub: "1", ...extra })

{ const s = begin()
  ok("redirects to Google with PKCE S256 and the right callback", s.r.status === 302 && s.loc.host === "accounts.google.com" && s.loc.searchParams.get("code_challenge_method") === "S256" && s.loc.searchParams.get("redirect_uri") === ORIGIN + CB)
  ok("state cookie is HttpOnly, Secure, scoped to the callback", /HttpOnly/.test(s.r.headers.get("set-cookie")) && /Secure/.test(s.r.headers.get("set-cookie")) && /Path=\/auth\/callback/.test(s.r.headers.get("set-cookie")))
  nextClaims = claims(s.nonce)
  const r = await callback({ code: "c1", state: s.state }, s.cookie)
  ok("valid flow signs in with lowercase email and keeps returnTo", r.email === "amber@example.com" && r.name === "Amber" && r.returnTo === "/f/abc")
  ok("token request sent the PKCE verifier and secret", lastTokenBody.get("code_verifier")?.length > 40 && lastTokenBody.get("client_secret") === "s3cret")
  const replay = await callback({ code: "c1", state: s.state }, s.cookie)
  ok("replaying the same state is refused", "error" in replay) }
{ const s = begin(); nextClaims = claims(s.nonce)
  ok("missing state cookie (another browser) is refused", "error" in (await callback({ code: "c", state: s.state }, null))) }
{ const s = begin(); const s2 = begin(); nextClaims = claims(s.nonce)
  ok("cookie for a different state is refused", "error" in (await callback({ code: "c", state: s.state }, s2.cookie))) }
ok("unknown state is refused", "error" in (await callback({ code: "c", state: "nope" }, "office_oauth_state=nope")))
ok("Google error param is refused", "error" in (await callback({ error: "access_denied" }, null)))
for (const [label, mk] of [
	["wrong nonce", (n) => claims("other")],
	["wrong audience", (n) => claims(n, { aud: "someone-else" })],
	["wrong issuer", (n) => claims(n, { iss: "https://evil.example" })],
	["expired", (n) => claims(n, { exp: t - 5 })],
	["unverified email", (n) => claims(n, { email_verified: false })],
	["signed with another key", (n) => sign(claims(n), evil.privateKey)],
	["unknown kid", (n) => sign(claims(n), good.privateKey, { alg: "RS256", kid: "x" })],
	["alg none", (n) => b({ alg: "none", kid: "g1" }) + "." + b(claims(n)) + "."],
]) { const s = begin(); nextClaims = mk(s.nonce); ok(label + " is refused", "error" in (await callback({ code: "c", state: s.state }, s.cookie))) }
ok("verifyIdToken: garbage is null", (await verifyIdToken("x.y.z", { clientId: CLIENT, nonce: "n", certsUrl })) === null)
srv.close(); console.log(failed ? failed + " FAILED" : "all passed"); process.exit(failed ? 1 : 0)
