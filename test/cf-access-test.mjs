// Offline test of the Cloudflare Access token check: local RSA key, local JWKS server, forged and expired tokens.
import { generateKeyPairSync, createSign } from "node:crypto"
import { createServer } from "node:http"
import { verifyAccessJwt } from "../cf-access.mjs"

const mk = () => generateKeyPairSync("rsa", { modulusLength: 2048 })
const good = mk(), evil = mk()
const jwk = { ...good.publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" }
const srv = createServer((_, r) => { r.setHeader("content-type", "application/json"); r.end(JSON.stringify({ keys: [jwk] })) })
await new Promise((r) => srv.listen(0, "127.0.0.1", r))
const jwksUrl = `http://127.0.0.1:${srv.address().port}/certs`
const team = "me.cloudflareaccess.com", aud = "AUD123"
const b = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const sign = (claims, priv = good.privateKey, header = { alg: "RS256", kid: "k1", typ: "JWT" }) => {
	const body = b(header) + "." + b(claims); const s = createSign("RSA-SHA256").update(body).sign(priv).toString("base64url"); return body + "." + s
}
const t = Math.floor(Date.now() / 1000), base = { iss: `https://${team}`, aud: [aud], exp: t + 600, email: "Amber@Example.com", sub: "u1" }
const cfg = { teamDomain: team, aud, jwksUrl }
let failed = 0
const check = async (label, token, expectEmail) => {
	const r = await verifyAccessJwt(token, cfg); const ok = expectEmail ? r?.email === expectEmail : r === null
	console.log((ok ? "PASS " : "FAIL ") + label); if (!ok) failed++
}
await check("valid token", sign(base), "amber@example.com")
await check("wrong audience", sign({ ...base, aud: ["other"] }), null)
await check("wrong issuer", sign({ ...base, iss: "https://evil.cloudflareaccess.com" }), null)
await check("expired", sign({ ...base, exp: t - 5 }), null)
await check("not yet valid", sign({ ...base, nbf: t + 3600 }), null)
await check("signed with another key", sign(base, evil.privateKey), null)
await check("unknown kid", sign(base, good.privateKey, { alg: "RS256", kid: "nope" }), null)
await check("alg none", b({ alg: "none", kid: "k1" }) + "." + b(base) + ".", null)
await check("HS256 downgrade", sign(base, good.privateKey, { alg: "HS256", kid: "k1" }), null)
await check("no email claim", sign({ ...base, email: undefined }), null)
await check("garbage", "not.a.jwt", null)
await check("missing", undefined, null)
srv.close(); console.log(failed ? failed + " FAILED" : "all passed"); process.exit(failed ? 1 : 0)
