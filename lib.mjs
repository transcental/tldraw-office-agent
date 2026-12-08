// A headless tldraw sync client: joins a board on a tldraw office server over its live-sync websocket
// (/connect/:boardId) with a bearer token, so an agent can read and edit shapes with no app or window open.
import { randomUUID } from "node:crypto"
import WS from "ws"
import { loadConfig } from "./config.mjs"

const cfg = loadConfig()

// The websocket adapter in @tldraw/sync-core builds sockets from the global WebSocket and cannot set headers,
// so replace the global with a `ws` subclass that adds the token to the upgrade request.
globalThis.WebSocket = class extends WS {
	constructor(url, protocols) { super(url, protocols, { headers: { authorization: "Bearer " + cfg.token } }) }
}
// The adapter and the store expect a browser: give them inert stand-ins.
const _et = { addEventListener() {}, removeEventListener() {} }
globalThis.window = globalThis.window ?? Object.assign(Object.create(_et), { devicePixelRatio: 1, innerWidth: 1280, innerHeight: 800 })
globalThis.document = globalThis.document ?? Object.assign(Object.create(_et), { hidden: false })
globalThis.requestAnimationFrame ??= (cb) => setTimeout(() => cb(Date.now()), 16)
globalThis.cancelAnimationFrame ??= (id) => clearTimeout(id)

const { TLSyncClient, ClientWebSocketAdapter } = await import("@tldraw/sync-core")
// The server's schema includes the comment record types; without them it answers CLIENT_TOO_OLD.
const { createTLSchema, commentSchemaRecords } = await import("@tldraw/tlschema")
const { Store } = await import("@tldraw/store")
const { atom } = await import("@tldraw/state")

export { cfg }
export const httpFetch = (path, init = {}) => fetch(cfg.url + path, { ...init, headers: { ...(init.headers ?? {}), authorization: "Bearer " + cfg.token } })

/** Join a board. Resolves with { store, client, close() }. Edits made with store.put/remove are pushed to the server. */
export async function openBoard(boardId) {
	const store = new Store({
		schema: createTLSchema({ records: commentSchemaRecords }),
		props: { defaultName: "", assets: { upload: async () => { throw new Error("uploads are not supported") }, resolve: () => null }, onMount: () => {} },
	})
	const wsBase = cfg.url.replace(/^http/, "ws")
	const socket = new ClientWebSocketAdapter(() => `${wsBase}/connect/${boardId}?sessionId=${randomUUID()}`)
	let client
	await new Promise((resolve, reject) => {
		const t = setTimeout(() => reject(new Error("timed out waiting for the board to load")), 20000)
		client = new TLSyncClient({
			store, socket, presence: atom("presence", null),
			onLoad() { clearTimeout(t); resolve() },
			onSyncError(reason) { clearTimeout(t); reject(new Error("sync error: " + reason)) },
		})
	})
	return { store, client, close() { client.close?.(); socket.close?.() } }
}
export const shapes = (store) => store.allRecords().filter((r) => r.typeName === "shape")
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
