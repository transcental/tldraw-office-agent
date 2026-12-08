// MCP server (stdio): lets an agent read and edit tldraw office boards with no app or window open.
// Safety: only boards listed in config.json ("boards") can be read or edited, and agents may only delete shapes
// they created themselves (meta.createdBy = the configured agentName).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { z } from "zod"
import { cfg, httpFetch, openBoard, shapes, sleep } from "./lib.mjs"
const { getIndexAbove } = await import("@tldraw/utils")

const ALLOWED = cfg.boards
const AGENT = cfg.agentName

const text = (obj) => ({ content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 1) }] })
const fail = (msg) => ({ isError: true, content: [{ type: "text", text: msg }] })
const allowed = (id) => ALLOWED.includes(id)
const plain = (rt) => !rt ? "" : (function walk(n) { return n.type === "text" ? n.text ?? "" : (n.content ?? []).map(walk).join(n.type === "doc" ? "\n" : "") })(rt)
const toRich = (s) => ({ type: "doc", content: String(s).split("\n").map((line) => line ? { type: "paragraph", content: [{ type: "text", text: line }] } : { type: "paragraph" }) })
const brief = (s) => ({ id: s.id, type: s.type, x: Math.round(s.x), y: Math.round(s.y), w: s.props?.w, h: s.props?.h, text: plain(s.props?.richText) || undefined, parent: s.parentId, meta: Object.keys(s.meta ?? {}).length ? s.meta : undefined })

async function withBoard(id, fn, { write = false } = {}) {
	if (!allowed(id)) return fail(`Board ${id} is not on this server's allowlist (${ALLOWED.join(", ")}).`)
	const b = await openBoard(id)
	try { const r = await fn(b); if (write) await sleep(1500); return r } finally { b.close() }
}

const server = new McpServer({ name: "office-boards", version: "0.1.0" })
const board = z.string().describe("Board id, from list_boards")

server.registerTool("list_boards", { description: "List the boards this agent is allowed to use (id and name)." }, async () => {
	const r = await httpFetch("/api/boards")
	if (!r.ok) return fail("server answered " + r.status)
	const all = await r.json(); const list = Array.isArray(all) ? all : all.boards ?? []
	return text(list.filter((b) => allowed(b.id ?? b.boardId)).map((b) => ({ id: b.id ?? b.boardId, name: b.name ?? b.title })))
})

server.registerTool("read_board", {
	description: "Read shapes on a board (compact). Filter by type or by text; returns at most `limit` shapes plus counts.",
	inputSchema: { board, type: z.string().optional().describe("e.g. geo, text, arrow, image, note"), contains: z.string().optional().describe("case-insensitive text filter"), limit: z.number().int().min(1).max(400).default(120) },
}, ({ board: id, type, contains, limit }) => withBoard(id, ({ store }) => {
	const all = shapes(store); const counts = {}; for (const s of all) counts[s.type] = (counts[s.type] ?? 0) + 1
	let list = all.filter((s) => (!type || s.type === type) && (!contains || plain(s.props?.richText).toLowerCase().includes(contains.toLowerCase())))
	return text({ total: all.length, counts, matched: list.length, shapes: list.slice(0, limit).map(brief) })
}))

server.registerTool("update_shape", {
	description: "Change a shape: position (x, y), size (w, h), label text, colour or fill. Only the fields you give are changed.",
	inputSchema: { board, shapeId: z.string(), x: z.number().optional(), y: z.number().optional(), w: z.number().optional(), h: z.number().optional(), text: z.string().optional(), color: z.string().optional(), fill: z.string().optional() },
}, ({ board: id, shapeId, x, y, w, h, text: label, color, fill }) => withBoard(id, ({ store }) => {
	const s = store.get(shapeId); if (!s) return fail("no such shape: " + shapeId)
	const props = { ...s.props }
	if (w !== undefined) props.w = w; if (h !== undefined) props.h = h; if (color !== undefined) props.color = color; if (fill !== undefined) props.fill = fill
	if (label !== undefined) props.richText = toRich(label)
	store.put([{ ...s, x: x ?? s.x, y: y ?? s.y, props }])
	return text({ updated: brief(store.get(shapeId)) })
}, { write: true }))

server.registerTool("create_box", {
	description: "Add a rectangle with a label. Marked as created by this agent so it can be deleted later.",
	inputSchema: { board, x: z.number(), y: z.number(), w: z.number().default(260), h: z.number().default(90), text: z.string(), color: z.string().default("grey"), fill: z.string().default("solid"), parentId: z.string().optional().describe("a frame or page id; default: the first page") },
}, ({ board: id, x, y, w, h, text: label, color, fill, parentId }) => withBoard(id, ({ store }) => {
	const all = shapes(store); const tpl = all.find((s) => s.type === "geo"); if (!tpl) return fail("board has no geo shape to copy defaults from")
	const parent = parentId ?? store.allRecords().find((r) => r.typeName === "page")?.id
	const sid = "shape:agent-" + Math.random().toString(36).slice(2, 12)
	const index = getIndexAbove(all.filter((s) => s.parentId === parent).map((s) => s.index).sort().pop() ?? "a1")
	store.put([{ id: sid, typeName: "shape", type: "geo", x, y, rotation: 0, isLocked: false, opacity: 1, parentId: parent, index, meta: { createdBy: AGENT },
		props: { ...tpl.props, w, h, color, fill, richText: toRich(label) } }])
	return text({ created: brief(store.get(sid)) })
}, { write: true }))

server.registerTool("delete_shapes", {
	description: `Delete shapes this agent created (meta.createdBy = ${AGENT}). Anything else is refused: never remove shapes you did not make.`,
	inputSchema: { board, shapeIds: z.array(z.string()).min(1).max(50) },
}, ({ board: id, shapeIds }) => withBoard(id, ({ store }) => {
	const refused = shapeIds.filter((sid) => store.get(sid)?.meta?.createdBy !== AGENT)
	if (refused.length) return fail("refused (not created by this agent, or not found): " + refused.join(", "))
	store.remove(shapeIds); return text({ deleted: shapeIds })
}, { write: true }))

await server.connect(new StdioServerTransport())
