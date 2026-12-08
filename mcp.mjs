// MCP server (stdio): lets an agent read and edit tldraw office boards with no app or window open.
// Safety: only boards listed in config.json ("boards") can be read or edited, and agents may only delete shapes
// they created themselves (meta.createdBy = the configured agentName).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { z } from "zod"
import { readFileSync, writeFileSync, existsSync } from "node:fs"
import { cfg, httpFetch, openBoard, shapes, sleep } from "./lib.mjs"
import { withBoardPage } from "./engine.mjs"
const { getIndexAbove } = await import("@tldraw/utils")

const created = () => { try { return existsSync(cfg.createdFile) ? JSON.parse(readFileSync(cfg.createdFile, "utf8")) : [] } catch { return [] } }
const ALLOWED_LIST = () => [...cfg.boards, ...created()]
const AGENT = cfg.agentName

const text = (obj) => ({ content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 1) }] })
const fail = (msg) => ({ isError: true, content: [{ type: "text", text: msg }] })
const allowed = (id) => ALLOWED_LIST().includes(id)
const plain = (rt) => !rt ? "" : (function walk(n) { return n.type === "text" ? n.text ?? "" : (n.content ?? []).map(walk).join(n.type === "doc" ? "\n" : "") })(rt)
const toRich = (s) => ({ type: "doc", content: String(s).split("\n").map((line) => line ? { type: "paragraph", content: [{ type: "text", text: line }] } : { type: "paragraph" }) })
const brief = (s) => ({ id: s.id, type: s.type, x: Math.round(s.x), y: Math.round(s.y), w: s.props?.w, h: s.props?.h, size: s.props?.size, font: s.props?.font, text: plain(s.props?.richText) || undefined, parent: s.parentId, meta: Object.keys(s.meta ?? {}).length ? s.meta : undefined })

async function withBoard(id, fn, { write = false } = {}) {
	if (!allowed(id)) return fail(`Board ${id} is not on this server's allowlist (${ALLOWED_LIST().join(", ")}).`)
	const b = await openBoard(id)
	try { const r = await fn(b); if (write) await sleep(1500); return r } finally { b.close() }
}

const server = new McpServer({ name: "office-boards", version: "0.1.0" })
const board = z.string().describe("Board id, from list_boards")
const SIZE = z.enum(["s", "m", "l", "xl"]).describe("text size: s is the small status-box size, m medium, l large, xl extra large")
const FONT = z.enum(["draw", "sans", "serif", "mono"])
const ALIGN = z.enum(["start", "middle", "end"])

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
	description: "Change a shape: position (x, y), box size (w, h), label text, colour, fill, text size, font or alignment. Only the fields you give are changed.",
	inputSchema: { board, shapeId: z.string(), x: z.number().optional(), y: z.number().optional(), w: z.number().optional(), h: z.number().optional(), text: z.string().optional(), color: z.string().optional(), fill: z.string().optional(), size: SIZE.optional(), font: FONT.optional(), align: ALIGN.optional(), verticalAlign: ALIGN.optional() },
}, ({ board: id, shapeId, x, y, w, h, text: label, color, fill, size, font, align, verticalAlign }) => withBoard(id, ({ store }) => {
	const s = store.get(shapeId); if (!s) return fail("no such shape: " + shapeId)
	const props = { ...s.props }
	if (w !== undefined) props.w = w; if (h !== undefined) props.h = h; if (color !== undefined) props.color = color; if (fill !== undefined) props.fill = fill
	if (size !== undefined) props.size = size; if (font !== undefined) props.font = font; if (align !== undefined) props.align = align; if (verticalAlign !== undefined) props.verticalAlign = verticalAlign
	if (label !== undefined) props.richText = toRich(label)
	store.put([{ ...s, x: x ?? s.x, y: y ?? s.y, props }])
	return text({ updated: brief(store.get(shapeId)) })
}, { write: true }))

server.registerTool("create_box", {
	description: "Add a rectangle with a label. Marked as created by this agent so it can be deleted later. Text size defaults to s (the small status-box size); pass `like` (a shape id) to copy its size and font instead.",
	inputSchema: { board, x: z.number(), y: z.number(), w: z.number().default(260), h: z.number().default(90), text: z.string(), color: z.string().default("grey"), fill: z.string().default("solid"), size: SIZE.optional(), font: FONT.optional(), like: z.string().optional().describe("copy text size and font from this shape"), parentId: z.string().optional().describe("a frame or page id; default: the first page") },
}, ({ board: id, x, y, w, h, text: label, color, fill, size, font, like, parentId }) => withBoard(id, ({ store }) => {
	const all = shapes(store); const tpl = all.find((s) => s.type === "geo"); if (!tpl) return fail("board has no geo shape to copy defaults from")
	const src = like ? store.get(like) : undefined; if (like && !src) return fail("no such shape to copy from: " + like)
	const parent = parentId ?? store.allRecords().find((r) => r.typeName === "page")?.id
	const sid = "shape:agent-" + Math.random().toString(36).slice(2, 12)
	const index = getIndexAbove(all.filter((s) => s.parentId === parent).map((s) => s.index).sort().pop() ?? "a1")
	store.put([{ id: sid, typeName: "shape", type: "geo", x, y, rotation: 0, isLocked: false, opacity: 1, parentId: parent, index, meta: { createdBy: AGENT },
		props: { ...tpl.props, w, h, color, fill, size: size ?? src?.props?.size ?? "s", font: font ?? src?.props?.font ?? tpl.props.font, richText: toRich(label) } }])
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


// ---- Tools that use the real editor in a headless browser (see engine.mjs) -------------------------------------
const pageArg = z.union([z.number().int(), z.string()]).optional().describe("page id or 0-based index from get_board_info; default the first page")
const guard = (id, fn) => (allowed(id) ? fn().catch((e) => fail(String(e?.message ?? e))) : Promise.resolve(fail(`Board ${id} is not on this server's allowlist (${ALLOWED_LIST().join(", ")}).`)))
const clusterIdsArg = z.union([z.array(z.string()).min(1).max(100), z.string()]).describe("cluster ids from get_page_info")

server.registerTool("get_board_info", { description: "A board's name, its pages (id, name, shape count) and the people on this server (id, name) who can be mentioned in comments.", inputSchema: { board } },
	({ board: id }) => guard(id, async () => {
		const [info, people, boards] = await Promise.all([
			withBoardPage(id, (p) => p.evaluate(() => window.editor.getPages().map((pg, i) => ({ index: i, id: pg.id, name: pg.name, shapeCount: window.editor.getPageShapeIds(pg.id).size })))),
			httpFetch("/api/people").then((r) => r.json()).catch(() => ({ people: [] })),
			httpFetch("/api/boards").then((r) => r.json()).catch(() => []),
		])
		const list = Array.isArray(boards) ? boards : boards.boards ?? []
		return text({ board: id, name: list.find((b) => (b.id ?? b.boardId) === id)?.name, pages: info, people: (people.people ?? []).map((u) => ({ id: u.id, name: u.name })) })
	}))

server.registerTool("get_page_info", {
	description: "The shape clusters on a page: shapes near each other, inside a frame or group, or joined by arrows. Every shape is in exactly one cluster; they come largest first with id, label, keywords, shapeCount and page-space bounds. Call this before get_cluster_info or get_cluster_screenshot and pass them cluster ids from here.",
	inputSchema: { board, page: pageArg, limit: z.number().int().min(1).max(300).default(100) },
}, ({ board: id, page, limit }) => guard(id, () => withBoardPage(id, async (p) => {
	const cl = await p.evaluate((pg) => window.__agent.clusters(pg).map(({ shapeIds, ...c }) => c), page ?? null)
	return text({ clusterCount: cl.length, clusters: cl.slice(0, limit), ...(cl.length > limit ? { note: `showing the ${limit} largest; raise limit to see more` } : {}) })
})))

server.registerTool("get_cluster_info", {
	description: "Full detail for one or more clusters from get_page_info: every shape with its page position, rotation, parent, props (rich text replaced by plain `text`; arrows give page-space start/end and the shapes they are bound to) and meta. Pass several clusterIds in one call. Large answers are split: pass the returned nextCursor to continue.",
	inputSchema: { board, page: pageArg, clusterIds: clusterIdsArg, cursor: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(300).default(150) },
}, ({ board: id, page, clusterIds, cursor, limit }) => guard(id, () => withBoardPage(id, async (p) => {
	const want = Array.isArray(clusterIds) ? clusterIds : [clusterIds]
	const r = await p.evaluate(({ pg, want }) => {
		const all = window.__agent.clusters(pg), out = []
		for (const w of want) { const c = all.find((x) => x.id === w); if (!c) return { error: "no such cluster: " + w + " (ids change when shapes move: call get_page_info again)" }; out.push(c) }
		return { clusters: out.map((c) => ({ id: c.id, label: c.label, keywords: c.keywords, numberOfShapes: c.shapeIds.length, shapeIds: c.shapeIds })) }
	}, { pg: page ?? null, want })
	if (r.error) return fail(r.error)
	const flat = r.clusters.flatMap((c) => c.shapeIds.map((sid) => ({ c: c.id, sid })))
	const slice = flat.slice(cursor, cursor + limit)
	const shapesOut = await p.evaluate((ids) => ids.map((x) => ({ cluster: x.c, ...window.__agent.shapeInfo(x.sid) })), slice)
	return text({ clusters: r.clusters.map(({ shapeIds, ...c }) => c), firstShapeIndex: cursor, shapes: shapesOut, ...(cursor + limit < flat.length ? { nextCursor: cursor + limit } : {}) })
})))

server.registerTool("get_cluster_screenshot", {
	description: "A PNG screenshot of one or more clusters from get_page_info, rendered together in their relative positions with the real editor. The longer side is at most `size` pixels (default 2560; pass a smaller size to spend fewer image tokens). About 200 text shapes fit one image: split text-heavy pages across calls.",
	inputSchema: { board, page: pageArg, clusterIds: clusterIdsArg, size: z.number().int().min(64).max(2560).default(1600), theme: z.enum(["light", "dark"]).default("light") },
}, ({ board: id, page, clusterIds, size, theme }) => guard(id, () => withBoardPage(id, async (p) => {
	const want = Array.isArray(clusterIds) ? clusterIds : [clusterIds]
	const r = await p.evaluate(async ({ pg, want, size, dark }) => {
		const all = window.__agent.clusters(pg), ids = []
		for (const w of want) { const c = all.find((x) => x.id === w); if (!c) return { error: "no such cluster: " + w + " (ids change when shapes move: call get_page_info again)" }; ids.push(...c.shapeIds) }
		const b = window.editor.getShapesPageBounds(ids); if (!b) return { error: "nothing to render" }
		const scale = Math.min(8, size / Math.max(b.w + 32, b.h + 32))
		return { ...(await window.__agent.screenshot(ids, scale, dark)), shapes: ids.length }
	}, { pg: page ?? null, want, size, dark: theme === "dark" })
	if (r.error) return fail(r.error)
	return { content: [{ type: "image", data: r.data, mimeType: "image/png" }, { type: "text", text: `${r.width}x${r.height}px, ${r.shapes} shapes` }] }
})))

server.registerTool("get_board_users", { description: "Who is on a board right now (from live presence): id, name, current page, selected shapes. Includes the person's own sessions only if they have the board open.", inputSchema: { board } },
	({ board: id }) => guard(id, async () => {
		const b = await openBoard(id)
		try {
			await sleep(1500)
			const present = b.store.allRecords().filter((r) => r.typeName === "instance_presence")
			return text({ count: present.length, users: present.map((r) => ({ id: r.userId, name: r.userName, currentPageId: r.currentPageId, selectedShapeIds: r.selectedShapeIds, cursor: r.cursor ? { x: Math.round(r.cursor.x), y: Math.round(r.cursor.y) } : undefined, lastActivityAt: r.lastActivityTimestamp })) })
		} finally { b.close() }
	}))

server.registerTool("create_board", { description: "Create a new, empty board on the server and return its id and link. The agent may then use it without it being listed in the config.", inputSchema: { name: z.string().min(1).max(200) } },
	async ({ name }) => {
		const r = await httpFetch("/api/boards", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) })
		if (!r.ok) return fail("server answered " + r.status + ": " + (await r.text()).slice(0, 200))
		const b = await r.json(); const list = created(); list.push(b.boardId); writeFileSync(cfg.createdFile, JSON.stringify([...new Set(list)], null, 1), { mode: 0o600 })
		return text({ boardId: b.boardId, name: b.name, url: `${cfg.url.replace(/^http:\/\/127\.0\.0\.1:\d+/, "")}/f/${b.boardId}` })
	})

server.registerTool("rename_board", { description: "Rename a board and return its new and previous names.", inputSchema: { board, name: z.string().min(1).max(200) } },
	({ board: id, name }) => guard(id, async () => {
		const prev = await httpFetch("/api/boards").then((r) => r.json()).then((l) => (Array.isArray(l) ? l : l.boards ?? []).find((x) => (x.id ?? x.boardId) === id)?.name).catch(() => undefined)
		const r = await httpFetch("/api/boards/" + id, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) })
		if (!r.ok) return fail("server answered " + r.status + ": " + (await r.text()).slice(0, 200))
		return text({ boardId: id, name, previousName: prev })
	}))

await server.connect(new StdioServerTransport())
