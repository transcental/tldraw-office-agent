// @ts-check
// Sign-in module for a tldraw office server (office-server.json: { "auth": { "policy": "./auth.mjs", ... } }).
// People sign in with Google (google-signin.mjs). Two other doors stay for things that can't do a browser sign-in:
//  1. Through Cloudflare (the request carries Cloudflare's own headers): only the Google sign-in, nothing else.
//  2. Otherwise, with "Authorization: Bearer <token>" matching TOKEN_FILE: signs in as the agent user.
//  3. Otherwise, Tailscale identity headers, trusted only from loopback (where `tailscale serve` connects from), and
//     only for logins on the allow list. They sign in as the same Google user (google:<email>), so a person is one
//     user whichever way they connect.
// ALLOW_FILE ({"allow":["you@example.com"]}) and GOOGLE_FILE ({"clientId","clientSecret"}) are read on every request.
// Copy this file and google-signin.mjs into the server's data folder, edit the constants, set the policy, restart.
import { readFileSync } from "node:fs"
import { timingSafeEqual } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"
import { finishSignIn, startSignIn } from "./google-signin.mjs"

const CONFIG_DIR = join(homedir(), ".config", "office-agent") // edit me
const TOKEN_FILE = join(CONFIG_DIR, "token")
const ALLOW_FILE = join(CONFIG_DIR, "allow.json")
const GOOGLE_FILE = join(CONFIG_DIR, "google.json")
const AGENT_USER_ID = "office-agent" // edit me
const AGENT_NAME = "Office agent"
const LOGIN_PATH = "/auth/login"
const CALLBACK_PATH = "/auth/callback"

const isLoopback = (a) => a === "::1" || a.startsWith("127.") || a.startsWith("::ffff:127.")
const viaCloudflare = (h) => [...h.keys()].some((k) => k.startsWith("cf-"))
const readJson = (f) => { try { return JSON.parse(readFileSync(f, "utf8")) } catch { return null } }
const allowed = (email) => (readJson(ALLOW_FILE)?.allow ?? []).map((e) => String(e).toLowerCase()).includes(String(email).toLowerCase())
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

function page(title, body, status = 200) {
	const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(title)}</title>` +
		`<body style="font:16px/1.5 system-ui,sans-serif;max-width:36em;margin:4em auto;padding:0 1em"><h1 style="font-size:1.4em">${esc(title)}</h1>${body}</body>`
	return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } })
}

function decodeEncodedWords(value) {
	return value.replace(/=\?utf-8\?([qb])\?([^?]*)\?=/gi, (_, enc, text) =>
		enc.toLowerCase() === "b"
			? Buffer.from(text, "base64").toString("utf8")
			: Buffer.from(text.replace(/_/g, " ").replace(/=([0-9a-f]{2})/gi, (_m, h) => String.fromCharCode(parseInt(h, 16))), "latin1").toString("utf8"),
	)
}

function agentTokenOk(presented) {
	let expected
	try { expected = readFileSync(TOKEN_FILE, "utf8").trim() } catch { return false }
	if (expected.length < 32) return false // refuse weak tokens
	const a = Buffer.from(presented), b = Buffer.from(expected)
	return a.length === b.length && timingSafeEqual(a, b)
}

/** @type {import("./auth-adapter.d.ts").AuthAdapter} */
export default {
	signInPath: LOGIN_PATH,
	async middleware({ request, origin, signIn }) {
		const path = new URL(request.url).pathname
		if (path !== LOGIN_PATH && path !== CALLBACK_PATH) return null
		const g = readJson(GOOGLE_FILE)
		if (!g?.clientId || !g?.clientSecret) return page("Sign-in is not set up", "<p>The server has no Google client configured.</p>", 503)
		if (path === LOGIN_PATH) return startSignIn({ clientId: g.clientId, origin, returnTo: new URL(request.url).searchParams.get("returnTo") ?? "/", callbackPath: CALLBACK_PATH })
		const r = await finishSignIn({ request, clientId: g.clientId, clientSecret: g.clientSecret, origin, callbackPath: CALLBACK_PATH })
		if ("error" in r) return page("Couldn't sign you in", `<p>${esc(r.error)}</p><p><a href="${LOGIN_PATH}">Try again</a></p>`, 403)
		if (!allowed(r.email)) return page("No access", `<p>${esc(r.email)} isn't allowed on this server. Ask its owner to add you, or <a href="${LOGIN_PATH}">sign in with another account</a>.</p>`, 403)
		return signIn({ provider: "google", userId: r.email, name: r.name }, r.returnTo)
	},
	getUser({ request, ip }) {
		const h = request.headers
		if (viaCloudflare(h)) return null // public requests: Google sign-in only
		const bearer = /^Bearer\s+(\S+)$/i.exec(h.get("authorization") ?? "")
		if (bearer) return agentTokenOk(bearer[1]) ? { provider: "agent", userId: AGENT_USER_ID, name: AGENT_NAME } : null
		if (!isLoopback(ip)) return null
		const login = h.get("tailscale-user-login")?.toLowerCase()
		if (!login || !allowed(login)) return null
		const name = h.get("tailscale-user-name")
		return { provider: "google", userId: login, name: name ? decodeEncodedWords(name) : login }
	},
}
