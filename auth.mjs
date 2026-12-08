// @ts-check
// Sign-in module for a tldraw office server (office-server.json: { "auth": { "policy": "./auth.mjs", ... } }).
//  1. Behaves like the built-in "tailscale" policy: trusts Tailscale identity headers, but only from loopback
//     (which is where `tailscale serve` proxies from). Delete this part if you use another sign-in.
//  2. Adds an agent door: "Authorization: Bearer <token>", where the token is the contents of TOKEN_FILE.
//     It signs in as the user agent:<AGENT_USER_ID>. Replace the file to rotate; no restart needed.
// Copy this file into the server's data folder, set the policy, restart the server.
import { readFileSync } from "node:fs"
import { timingSafeEqual } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"

const TOKEN_FILE = join(homedir(), ".config", "office-agent", "token") // edit me
const AGENT_USER_ID = "office-agent" // edit me
const AGENT_NAME = "Office agent"

const isLoopback = (a) => a === "::1" || a.startsWith("127.") || a.startsWith("::ffff:127.")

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
	getUser({ request, ip }) {
		const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")
		if (bearer) return agentTokenOk(bearer[1]) ? { provider: "agent", userId: AGENT_USER_ID, name: AGENT_NAME } : null
		if (!isLoopback(ip)) return null
		const login = request.headers.get("tailscale-user-login")
		if (!login) return null
		const name = request.headers.get("tailscale-user-name")
		return { provider: "tailscale", userId: login, name: name ? decodeEncodedWords(name) : login }
	},
}
