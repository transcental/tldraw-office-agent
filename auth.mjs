// @ts-check
// Sign-in module for a tldraw office server (office-server.json: { "auth": { "policy": "./auth.mjs", ... } }).
// Three doors, chosen by how the request arrived:
//  1. Through Cloudflare (the request carries Cloudflare's own headers): ONLY a valid Cloudflare Access token is
//     accepted. Tailscale headers and the agent token are ignored on this path, so someone who gets past Access
//     cannot claim to be a Tailscale user or use the agent token.
//  2. Otherwise, with "Authorization: Bearer <token>" matching TOKEN_FILE: signs in as the agent user.
//  3. Otherwise, Tailscale identity headers, trusted only from loopback (where `tailscale serve` connects from).
// Config for door 1 is read from ACCESS_FILE on every request (no restart to change it); without it door 1 is closed.
// Copy this file and cf-access.mjs into the server's data folder, edit the constants, set the policy, restart.
import { readFileSync } from "node:fs"
import { timingSafeEqual } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"
import { verifyAccessJwt } from "./cf-access.mjs"

const TOKEN_FILE = join(homedir(), ".config", "office-agent", "token") // edit me
const ACCESS_FILE = join(homedir(), ".config", "office-agent", "access.json") // {"teamDomain":"you.cloudflareaccess.com","aud":"<application AUD tag>","allow":["you@example.com"]}
const AGENT_USER_ID = "office-agent" // edit me
const AGENT_NAME = "Office agent"

const isLoopback = (a) => a === "::1" || a.startsWith("127.") || a.startsWith("::ffff:127.")
const viaCloudflare = (h) => [...h.keys()].some((k) => k.startsWith("cf-"))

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

function accessConfig() {
	try {
		const c = JSON.parse(readFileSync(ACCESS_FILE, "utf8"))
		return c.teamDomain && c.aud && Array.isArray(c.allow) && c.allow.length ? { ...c, allow: c.allow.map((e) => String(e).toLowerCase()) } : null
	} catch { return null }
}

/** @type {import("./auth-adapter.d.ts").AuthAdapter} */
export default {
	async getUser({ request, ip }) {
		const h = request.headers
		if (viaCloudflare(h)) {
			const cfg = accessConfig(); if (!cfg) return null
			const who = await verifyAccessJwt(h.get("cf-access-jwt-assertion"), cfg)
			if (!who || !cfg.allow.includes(who.email)) return null // defence in depth: Access policy AND this list
			return { provider: "cloudflare", userId: who.email, name: who.email.split("@")[0] }
		}
		const bearer = /^Bearer\s+(\S+)$/i.exec(h.get("authorization") ?? "")
		if (bearer) return agentTokenOk(bearer[1]) ? { provider: "agent", userId: AGENT_USER_ID, name: AGENT_NAME } : null
		if (!isLoopback(ip)) return null
		const login = h.get("tailscale-user-login")
		if (!login) return null
		const name = h.get("tailscale-user-name")
		return { provider: "tailscale", userId: login, name: name ? decodeEncodedWords(name) : login }
	},
}
