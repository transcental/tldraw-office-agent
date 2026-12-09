// End-to-end check of every tool against a THROWAWAY board: it adds, edits and removes shapes, comments and an image
// there, and creates (then deletes) one more board. Run it next to the server, with the agent's config.
//   node test/mcp-test.mjs <throwaway-board-id> <some-other-board-id>
// The second board must NOT be allowed by your config: the test confirms it is refused (it is never written to).
// OFFLINE=1 skips the one check that fetches an image from the internet.
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { readFileSync, writeFileSync, existsSync, mkdtempSync, rmSync } from "node:fs"
import { deflateSync } from "node:zlib"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const [TEST, OTHER] = process.argv.slice(2)
if (!TEST || !OTHER) { console.error("usage: node test/mcp-test.mjs <throwaway-board-id> <other-board-id>"); process.exit(2) }
const root = join(dirname(fileURLToPath(import.meta.url)), "..")
process.env.OFFICE_AGENT_BOARDS = TEST
// keep this run's created-boards.json and ops-state.json apart from the live agent's (they sit beside the code)
process.env.OFFICE_AGENT_STATE_DIR = mkdtempSync(join(tmpdir(), "office-agent-test-"))
const { openBoard, shapes, sleep, httpFetch, cfg } = await import("../lib.mjs")
const { InstancePresenceRecordType } = await import("@tldraw/tlschema")

const transport = new StdioClientTransport({
	command: process.execPath, args: ["--disable-warning=ExperimentalWarning", "mcp.mjs"], cwd: root,
	env: { ...process.env, OFFICE_AGENT_BOARDS: TEST }, stderr: "inherit",
})
const c = new Client({ name: "test", version: "0" }); await c.connect(transport)
const call = async (name, args) => { const r = await c.callTool({ name, arguments: args }); const t = r.content.find((x) => x.type === "text")?.text ?? ""; let json; try { json = JSON.parse(t) } catch {} return { err: !!r.isError, text: t, json, content: r.content } }
let failed = 0, passed = 0
const check = (label, ok, detail = "") => { console.log((ok ? "PASS " : "FAIL ") + label + (ok ? "" : "  " + String(detail).slice(0, 1500))); if (ok) passed++; else failed++ }
const ops = (o, extra = {}) => call("apply_ops", { board: TEST, ops: o, ...extra })
const res = (r, i) => r.json?.results?.[i] ?? {}
const B = (r, i) => res(r, i).bounds
const overlap = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
const run = "test-" + Date.now()

// ---- phase 1 tools ------------------------------------------------------------------------------------------------
const list = await call("list_boards", {}); check("list_boards shows only the allowed board", !list.err && list.text.includes(TEST) && !list.text.includes(OTHER), list.text)
const read = await call("read_board", { board: TEST, limit: 1 }); check("read_board returns counts", !read.err && /"total"/.test(read.text), read.text)
const made = await call("create_box", { board: TEST, x: 100, y: -400, text: "MCP made this", color: "blue" })
const boxId = /"id": "(shape:agent-[a-z0-9]+)"/.exec(made.text)?.[1]; check("create_box", !made.err && !!boxId, made.text)
check("create_box defaults to the small status-box text size", /"size": "s"/.test(made.text), made.text)
const upd = await call("update_shape", { board: TEST, shapeId: boxId, text: "MCP edited this", x: 140 }); check("update_shape", !upd.err && upd.text.includes("MCP edited this"), upd.text)
const big = await call("update_shape", { board: TEST, shapeId: boxId, size: "l", font: "sans" }); check("update_shape sets text size and font", !big.err && /"size": "l"/.test(big.text) && /"font": "sans"/.test(big.text), big.text)
const back = await call("read_board", { board: TEST, contains: "MCP edited", limit: 3 }); check("a fresh read sees the edit", back.text.includes(boxId), back.text)
const off = await call("read_board", { board: OTHER }); check("a board that is not allowed is refused", off.err, off.text)
const offOps = await call("apply_ops", { board: OTHER, ops: [{ op: "add", text: "x", at: { x: 0, y: 0 } }] }); check("apply_ops on a board that is not allowed is refused", offOps.err, offOps.text)

// A shape somebody else made (no createdBy), planted directly, for the refusal checks.
const foreign = "shape:test-foreign-" + Date.now().toString(36)
{
	const b = await openBoard(TEST), page = b.store.allRecords().find((r) => r.typeName === "page")
	const props = { w: 200, h: 80, geo: "rectangle", dash: "draw", growY: 0, url: "", scale: 1, flipX: false, flipY: false, color: "black", labelColor: "black", fill: "none", size: "m", font: "draw", align: "middle", verticalAlign: "middle", richText: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Somebody else's box" }] }] } }
	b.store.put([{ id: foreign, typeName: "shape", type: "geo", x: 2000, y: 2000, rotation: 0, isLocked: false, opacity: 1, parentId: page.id, index: "a0V", meta: {}, props }])
	await sleep(1500); b.close()
}
const other = await call("delete_shapes", { board: TEST, shapeIds: [foreign] }); check("deleting a shape the agent did not make is refused", other.err, other.text)
const del = await call("delete_shapes", { board: TEST, shapeIds: [boxId] }); check("deleting its own box works", !del.err, del.text)

// ---- apply_ops ----------------------------------------------------------------------------------------------------
const a1 = await ops([
	{ op: "add", kind: "box", id: "t-alpha", text: "Alpha", at: { x: 0, y: 0 }, color: "blue", fill: "solid" },
	{ op: "add", kind: "box", text: "Beta has a longer label", target: "t-alpha", relation: "below", gap: 50 },
	{ op: "connect", from: "t-alpha", to: { created: "last" }, text: "then", id: "t-arrow" },
	{ op: "add", kind: "label", text: "Heading", target: { text: "Alpha" }, relation: "above", align: "start" },
	{ op: "add", kind: "note", text: "A note", target: { description: "blue box alpha" }, relation: "right_of", gap: 300 },
	{ op: "add", kind: "box", text: "This card has enough words in it that it has to wrap onto more than one line of text", at: { x: 0, y: 900 } },
], { runId: run })
check("apply_ops add/connect batch runs", !a1.err && a1.json?.failed === 0, a1.text)
check("apply_ops reports synced (a fresh connection sees the shapes)", a1.json?.synced === true, a1.text)
check("add with an id makes shape:<id>", res(a1, 0).id === "shape:t-alpha", JSON.stringify(res(a1, 0)))
check("a box sizes to its text", B(a1, 0) && B(a1, 0).w >= 60 && B(a1, 0).w < 200 && B(a1, 0).h < 120, JSON.stringify(B(a1, 0)))
check("long text wraps at a capped width", B(a1, 5) && B(a1, 5).w <= 404 && B(a1, 5).h > B(a1, 0).h, JSON.stringify(B(a1, 5)))
check("relation below with gap", B(a1, 1) && Math.abs(B(a1, 1).y - (B(a1, 0).y + B(a1, 0).h + 50)) < 1, JSON.stringify([B(a1, 0), B(a1, 1)]))
check("relation above, align start", B(a1, 3) && B(a1, 3).y + B(a1, 3).h <= B(a1, 0).y && Math.abs(B(a1, 3).x - B(a1, 0).x) < 1, JSON.stringify([B(a1, 0), B(a1, 3)]))
check("connect binds both ends", JSON.stringify(res(a1, 2).bound ?? []).includes("start→shape:t-alpha") && (res(a1, 2).bound ?? []).length === 2, JSON.stringify(res(a1, 2)))
check("{description} finds the blue box", res(a1, 4).ok && B(a1, 4).x >= B(a1, 0).x + B(a1, 0).w + 300 - 1, JSON.stringify(res(a1, 4)))
const betaId = res(a1, 1).id
{
	const b = await openBoard(TEST), binds = b.store.allRecords().filter((r) => r.typeName === "binding" && r.fromId === "shape:t-arrow"); b.close()
	check("on the server the arrow has exactly a start and an end binding", binds.length === 2 && binds.some((x) => x.props.terminal === "start" && x.toId === "shape:t-alpha") && binds.some((x) => x.props.terminal === "end" && x.toId === betaId), JSON.stringify(binds))
}
{
	const b = await openBoard(TEST), beta = b.store.get(betaId); b.close()
	check("a box added next to one of its kind takes its style", beta?.props?.color === "blue" && beta?.props?.fill === "solid", JSON.stringify(beta?.props))
}

const a2 = await ops([
	{ op: "add", kind: "box", text: "Gamma", target: { created: 0 }, relation: "right_of", align: "center" },
	{ op: "restyle", targets: [{ created: "last" }], color: "green", dash: "dashed", font: "mono" },
	{ op: "resize", target: { created: "last" }, scale: 2, anchor: "center" },
	{ op: "rename", target: "t-alpha", text: "Alpha, now with a much longer name", fit: "widen" },
	{ op: "label", target: betaId, text: "look here", arrow: true, side: "left" },
	{ op: "place", subject: { created: "last" }, at: { x: -600, y: -300 } },
], { runId: run })
check("runId: {created: 0} reaches a shape from an earlier call", res(a2, 0).ok && B(a2, 0).x > B(a1, 0).x, JSON.stringify(res(a2, 0)))
check("restyle", res(a2, 1).ok, JSON.stringify(res(a2, 1)))
check("resize scale 2 around the centre", res(a2, 2).ok && Math.abs(B(a2, 2).w - 2 * B(a2, 0).w) < 2 && Math.abs((B(a2, 2).x + B(a2, 2).w / 2) - (B(a2, 0).x + B(a2, 0).w / 2)) < 2, JSON.stringify([B(a2, 0), B(a2, 2)]))
check("rename fit widen keeps the text on one line", res(a2, 3).ok && /widened/.test(res(a2, 3).adjusted ?? "") && B(a2, 3).h < 120, JSON.stringify(res(a2, 3)))
check("label with an arrow", res(a2, 4).ok && !!res(a2, 4).arrow && res(a2, 4).side === "left", JSON.stringify(res(a2, 4)))
check("place at", res(a2, 5).ok && Math.abs(B(a2, 5).x + 600) < 1 && Math.abs(B(a2, 5).y + 300) < 1, JSON.stringify(res(a2, 5)))

const a3 = await ops([
	{ op: "add", kind: "box", text: "Twin", at: { x: 1200, y: 900 } },
	{ op: "add", kind: "box", text: "Twin", at: { x: 1400, y: 900 } },
	{ op: "place", subject: { text: "Twin" }, at: { x: 0, y: 0 } },
	{ op: "add", kind: "shape", geo: "diamond", text: "Still runs", at: { x: 1600, y: 900 } },
	{ op: "add", kind: "box", text: "x", at: { x: 0, y: 0 }, id: "t-alpha" },
	{ op: "remove", targets: [foreign] },
	{ op: "connect", from: "t-alpha", to: { point: { x: 700, y: -200 } }, id: "t-arrow", color: "red" },
	{ op: "path", points: [{ x: 0, y: 1300 }, { x: 100, y: 1350 }, { x: 200, y: 1300 }], smooth: true },
	{ op: "path", points: [{ x: 300, y: 1300 }, { x: 400, y: 1300 }, { x: 350, y: 1380 }], closed: true, fill: "solid", color: "red" },
	{ op: "duplicate", subject: "t-alpha", at: { x: 1200, y: 1300 }, text: "Alpha copy", id: "t-copy" },
])
check("an ambiguous {text} is an error listing the candidates", !res(a3, 2).ok && /matches 2 shapes/.test(res(a3, 2).error) && /Twin/.test(res(a3, 2).error), JSON.stringify(res(a3, 2)))
check("after a failed op the rest still run", res(a3, 3).ok, JSON.stringify(res(a3, 3)))
check("add with an id already in use is refused", !res(a3, 4).ok && /already used/.test(res(a3, 4).error), JSON.stringify(res(a3, 4)))
check("remove of a shape the agent did not make is refused", !res(a3, 5).ok && /not made by this agent/.test(res(a3, 5).error), JSON.stringify(res(a3, 5)))
check("connect reusing an arrow id replaces it, and binds to a shape and a point", res(a3, 6).ok && res(a3, 6).id === "shape:t-arrow" && (res(a3, 6).bound ?? []).length === 1, JSON.stringify(res(a3, 6)))
check("path (open, smooth) and path (closed, filled)", res(a3, 7).ok && res(a3, 8).ok, JSON.stringify([res(a3, 7), res(a3, 8)]))
check("duplicate with new text and id", res(a3, 9).ok && res(a3, 9).id === "shape:t-copy" && Math.abs(B(a3, 9).x - 1200) < 1, JSON.stringify(res(a3, 9)))
const bogus = await ops([{ op: "bogus" }]); check("an unknown op is rejected before anything runs", bogus.err, bogus.text)
{
	const b = await openBoard(TEST)
	const arrow = b.store.get("shape:t-arrow"), binds = b.store.allRecords().filter((r) => r.typeName === "binding" && r.fromId === "shape:t-arrow")
	check("the replacement arrow is on the server, red, with one binding", arrow?.props?.color === "red" && binds.length === 1 && binds[0].toId === "shape:t-alpha", JSON.stringify({ arrow: arrow?.props?.color, binds }))
	check("an op that failed left nothing behind", !shapes(b.store).some((s) => s.type === "geo" && JSON.stringify(s.props.richText).includes('"x"')), "found the refused shape")
	b.close()
}

// untangle, remove, batchKey
const a4 = await ops([
	{ op: "add", kind: "box", id: "t-u1", text: "One", at: { x: 3000, y: 0 }, w: 200, h: 100 },
	{ op: "add", kind: "box", id: "t-u2", text: "Two", at: { x: 3050, y: 30 }, w: 200, h: 100 },
	{ op: "add", kind: "box", id: "t-u3", text: "Three", at: { x: 3100, y: 60 }, w: 200, h: 100 },
	{ op: "untangle", targets: ["t-u2", "t-u3"], keepNear: ["t-u1"] },
])
{
	const ids = ["t-u1", "t-u2", "t-u3"].map((x) => "shape:" + x)
	const info = (await call("get_cluster_info", { board: TEST, clusterIds: (await call("get_page_info", { board: TEST })).json.clusters.map((x) => x.id) })).json
	const bx = ids.map((i) => { const s = info.shapes.find((q) => q.id === i); return { x: s.pageX, y: s.pageY, w: s.props.w, h: s.props.h } })
	check("untangle leaves no overlaps and keeps keepNear in place", res(a4, 3).ok && !overlap(bx[0], bx[1]) && !overlap(bx[0], bx[2]) && !overlap(bx[1], bx[2]) && bx[0].x === 3000 && bx[0].y === 0, JSON.stringify({ r: res(a4, 3), bx }))
}
const key = "test-batch-" + Date.now()
const k1 = await ops([{ op: "add", kind: "box", text: "Batch once", at: { x: 3000, y: 600 } }], { batchKey: key })
const k2 = await ops([{ op: "add", kind: "box", text: "Batch once", at: { x: 3000, y: 600 } }], { batchKey: key })
{
	const r = await call("read_board", { board: TEST, contains: "Batch once" })
	check("batchKey: resending returns the first result and adds nothing", !k1.err && !!k2.json?.replayed && k2.json.results[0].id === k1.json.results[0].id && r.json?.matched === 1, JSON.stringify({ k2: k2.json?.replayed, matched: r.json?.matched }))
}
const rm = await ops([{ op: "remove", targets: ["t-u1", "t-u2", "t-u3"] }])
{
	const r = await call("read_board", { board: TEST, contains: "Three" })
	check("remove deletes the agent's own shapes", res(rm, 0).ok && rm.json.synced && r.json?.matched === 0, rm.text)
}

// frames and locks (planted directly: apply_ops cannot make frames)
{
	const b = await openBoard(TEST), page = b.store.allRecords().find((r) => r.typeName === "page")
	const geo = (id, extra) => ({ id, typeName: "shape", type: "geo", rotation: 0, isLocked: false, opacity: 1, meta: {}, props: { w: 120, h: 60, geo: "rectangle", dash: "draw", growY: 0, url: "", scale: 1, flipX: false, flipY: false, color: "black", labelColor: "black", fill: "none", size: "m", font: "draw", align: "middle", verticalAlign: "middle", richText: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: extra.text }] }] } }, ...extra, text: undefined })
	b.store.put([
		{ id: "shape:test-frame", typeName: "shape", type: "frame", x: 5000, y: 0, rotation: 0, isLocked: false, opacity: 1, parentId: page.id, index: "a1V", meta: { createdBy: cfg.agentName }, props: { w: 400, h: 300, name: "Test frame", color: "black" } },
		{ ...geo("shape:test-inframe", { text: "In the frame" }), x: 20, y: 40, parentId: "shape:test-frame", index: "a1" },
		{ ...geo("shape:test-locked", { text: "Locked box" }), x: 5600, y: 0, parentId: page.id, index: "a1W", isLocked: true },
	].map(({ text, ...r }) => r))
	await sleep(1500); b.close()
}
const fr = await ops([
	{ op: "resize", target: "test-frame", h: 360 },
	{ op: "remove", targets: ["test-frame"] },
	{ op: "restyle", targets: ["test-locked"], color: "red" },
	{ op: "place", subject: "test-inframe", at: { x: 5000, y: 600 } },
])
check("resize a frame", res(fr, 0).ok && Math.abs(B(fr, 0).h - 360) < 1, JSON.stringify(res(fr, 0)))
check("removing the agent's frame is refused while it holds someone else's shape", !res(fr, 1).ok && /test-inframe/.test(res(fr, 1).error), JSON.stringify(res(fr, 1)))
check("a locked shape is not changed, and the op says why", !res(fr, 2).ok && /locked/.test(res(fr, 2).error), JSON.stringify(res(fr, 2)))
{
	const b = await openBoard(TEST), moved = b.store.get("shape:test-inframe"); b.close()
	check("a shape placed outside its frame leaves the frame", res(fr, 3).ok && moved?.parentId?.startsWith("page:") && Math.abs(moved.x - 5000) < 1, JSON.stringify(moved && { parentId: moved.parentId, x: moved.x }))
}
const frDel = await call("delete_shapes", { board: TEST, shapeIds: ["shape:test-frame"] }); check("delete_shapes on the (now empty) agent frame works", !frDel.err, frDel.text)

// ---- presence: get_board_users, get_user_state, {selected: true} --------------------------------------------------
const nobody = await call("get_user_state", { board: TEST }); check("get_user_state with nobody on the board says so", nobody.err && /nobody/.test(nobody.text), nobody.text)
{
	const page = (await call("get_board_info", { board: TEST })).json.pages[0].id
	const presence = InstancePresenceRecordType.create({ id: InstancePresenceRecordType.createId("test-person"), userId: "user:test-person", userName: "Test person", currentPageId: page, selectedShapeIds: [betaId], camera: { x: -100, y: -50, z: 2 }, screenBounds: { x: 0, y: 0, w: 1000, h: 600 }, cursor: { x: 10, y: 20, type: "default", rotation: 0 }, lastActivityTimestamp: Date.now(), color: "#ff0000", brush: null, scribbles: [], chatMessage: "", followingUserId: null, meta: {} })
	const person = await openBoard(TEST, { presence })
	await sleep(1500)
	const users = await call("get_board_users", { board: TEST }); check("get_board_users sees the person", users.text.includes("Test person"), users.text)
	const st = await call("get_user_state", { board: TEST }); const s = st.json ?? {}
	check("get_user_state: page, selection, viewport", !st.err && s.name === "Test person" && s.selectedShapeIds?.[0] === betaId && s.viewport?.x === 100 && s.viewport?.w === 500, st.text)
	const byId = await call("get_user_state", { board: TEST, userId: s.userId ?? "x" }); check("get_user_state by userId", !byId.err && byId.json?.name === "Test person", byId.text)
	const sel = await ops([{ op: "restyle", targets: { selected: true }, color: "orange" }])
	check("{selected: true} is that person's selection", res(sel, 0).ok && res(sel, 0).ids?.[0] === betaId, sel.text)
	person.close()
}

// ---- editor read tools --------------------------------------------------------------------------------------------
const bi = await call("get_board_info", { board: TEST }); check("get_board_info: pages and people", !bi.err && bi.json?.pages?.length >= 1 && Array.isArray(bi.json?.people), bi.text)
const pi = await call("get_page_info", { board: TEST }); check("get_page_info: clusters", !pi.err && pi.json?.clusterCount > 0 && pi.json.clusters[0].bounds, pi.text)
const ci = await call("get_cluster_info", { board: TEST, clusterIds: pi.json.clusters.map((x) => x.id) })
check("get_cluster_info: shapes with page positions and arrow bindings", !ci.err && ci.json?.shapes?.some((s) => s.type === "arrow" && s.props.bindingFromId), ci.text.slice(0, 500))
const shot = await call("get_cluster_screenshot", { board: TEST, clusterIds: pi.json.clusters.map((x) => x.id), size: 800 })
check("get_cluster_screenshot returns a PNG", !shot.err && shot.content[0].type === "image" && Buffer.from(shot.content[0].data, "base64").subarray(1, 4).toString() === "PNG", shot.text)

// ---- comments -----------------------------------------------------------------------------------------------------
const person = bi.json.people.find((p) => !p.agent) ?? bi.json.people[0]
const w1 = await call("write_comment", { board: TEST, shapeId: "shape:t-alpha", text: `Test thread on Alpha\nsecond line${person ? ` for @[x](${person.id})` : ""}`, agentName: "Test agent" })
check("write_comment starts a thread on a shape", !w1.err && w1.json?.newThread && w1.json?.synced, w1.text)
const w2 = await call("write_comment", { board: TEST, threadId: w1.json?.threadId, text: "A reply" })
check("write_comment replies in a thread", !w2.err && w2.json?.threadId === w1.json?.threadId && !w2.json.newThread, w2.text)
const w3 = await call("write_comment", { board: TEST, x: 500, y: 500, page: 0, text: "A point thread" }); check("write_comment at a point", !w3.err && w3.json?.newThread, w3.text)
const w4 = await call("write_comment", { board: TEST, x: 1, y: 1, text: "bad @[nobody](no-such-person)" }); check("a mention of someone not on the server is refused", w4.err && /cannot mention/.test(w4.text), w4.text)
const w5 = await call("write_comment", { board: TEST, text: "where?" }); check("write_comment needs a thread, shape or point", w5.err, w5.text)
const rc = await call("read_page_comments", { board: TEST })
{
	const t = rc.json?.threads?.find((x) => x.threadId === w1.json?.threadId)
	check("read_page_comments lists the thread with its anchor and both comments", !rc.err && t && t.anchor.shapeId === "shape:t-alpha" && t.comments.length === 2, rc.text)
	check("comments show the agent author", t?.comments?.[0]?.author?.name === "Test agent (agent)", JSON.stringify(t?.comments?.[0]))
	check("mentions read back as @[name](id)", !person || t?.comments?.[0]?.text.includes(`@[${person.name}](${person.id})`), JSON.stringify(t?.comments?.[0]))
	check("most recently active thread first", rc.json?.threads?.[0]?.threadId === w3.json?.threadId || rc.json?.threads?.[0]?.threadId === w1.json?.threadId, rc.text)
}
// resolve one thread directly (no tool for it), then check includeResolved
{
	const b = await openBoard(TEST), t = b.store.get(w3.json.threadId)
	b.store.put([{ ...t, resolved: { at: Date.now(), by: "test" } }]); await sleep(1500); b.close()
	const open = await call("read_page_comments", { board: TEST }), all = await call("read_page_comments", { board: TEST, includeResolved: true })
	check("resolved threads are hidden unless includeResolved", !open.text.includes(w3.json.threadId) && all.text.includes(w3.json.threadId), open.text)
}

// ---- images -------------------------------------------------------------------------------------------------------
function png(w, h, rgb) {
	const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
	const crc = (buf) => { let c = 0xffffffff; for (const x of buf) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
	const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const cr = Buffer.alloc(4); cr.writeUInt32BE(crc(td)); return Buffer.concat([len, td, cr]) }
	const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2
	const raw = Buffer.alloc((w * 3 + 1) * h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(rgb, y * (w * 3 + 1) + 1 + x * 3)
	return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))])
}
const im = await call("add_image", { board: TEST, data: png(120, 60, [220, 40, 40]).toString("base64"), name: "red.png", x: 0, y: 1500, altText: "a red rectangle" })
check("add_image from data: placed at its natural size", !im.err && im.json?.w === 120 && im.json?.h === 60 && im.json?.synced, im.text)
const im2 = await call("add_image", { board: TEST, data: png(40, 40, [40, 40, 220]).toString("base64"), w: 80 })
check("add_image with w scales, and without x/y goes beside the page's content", !im2.err && im2.json?.w === 80 && im2.json?.h === 80 && im2.json.x > 1000, im2.text)
{
	const pg = await call("get_page_info", { board: TEST })
	const cl = pg.json.clusters.find((x) => x.bounds && Math.abs(x.bounds.y - 1500) < 1 && x.bounds.x === 0)
	const s = cl && await call("get_cluster_screenshot", { board: TEST, clusterIds: [cl.id], size: 240 })
	// the rendered image is mostly the red we uploaded if the server serves the asset back to the editor
	const ok = s && !s.err && s.content[0].type === "image" && Buffer.from(s.content[0].data, "base64").length > 300
	check("the image renders in a screenshot", ok, s?.text ?? "no cluster at the image's position")
	if (ok) writeFileSync(join(tmpdir(), "office-agent-test-image.png"), Buffer.from(s.content[0].data, "base64"))
}
const bad1 = await call("add_image", { board: TEST, url: "http://example.com/a.png" }); check("add_image refuses http urls", bad1.err && /https/.test(bad1.text), bad1.text)
const bad2 = await call("add_image", { board: TEST, url: "https://127.0.0.1/a.png" }); check("add_image refuses private addresses", bad2.err && /private or local/.test(bad2.text), bad2.text)
const bad3 = await call("add_image", { board: TEST, data: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>").toString("base64") }); check("add_image refuses non-images (and SVG)", bad3.err && /PNG, JPEG/.test(bad3.text), bad3.text)
if (!process.env.OFFLINE) {
	const web = await call("add_image", { board: TEST, url: "https://upload.wikimedia.org/wikipedia/commons/4/47/PNG_transparency_demonstration_1.png", x: 600, y: 1500, w: 200 })
	check("add_image from an https url", !web.err && web.json?.mimeType === "image/png" && web.json?.w === 200, web.text)
}

// ---- boards -------------------------------------------------------------------------------------------------------
const nb = await call("create_board", { name: "office-agent test board (delete me)" })
check("create_board", !nb.err && !!nb.json?.boardId, nb.text)
if (nb.json?.boardId) {
	const rn = await call("rename_board", { board: nb.json.boardId, name: "office-agent test board renamed (delete me)" })
	check("rename_board on the new board (allowed because the agent made it)", !rn.err && rn.json?.previousName === "office-agent test board (delete me)", rn.text)
	// clean up: delete it on the server (retry while our connection lets go) and forget it
	let gone = false
	for (let i = 0; i < 10 && !gone; i++) { const r = await httpFetch("/api/boards/" + nb.json.boardId, { method: "DELETE" }); gone = r.ok || r.status === 404; if (!gone) await sleep(1500) }
	if (existsSync(cfg.createdFile)) writeFileSync(cfg.createdFile, JSON.stringify(JSON.parse(readFileSync(cfg.createdFile, "utf8")).filter((x) => x !== nb.json.boardId), null, 1), { mode: 0o600 })
	check("the test board was deleted again", gone)
}

// tidy the planted shape (not the agent's, so the tools cannot remove it)
{ const b = await openBoard(TEST); b.store.remove([foreign, "shape:test-inframe", "shape:test-locked"]); await sleep(1500); b.close() }
await c.close(); rmSync(process.env.OFFICE_AGENT_STATE_DIR, { recursive: true, force: true }); console.log(failed ? `${failed} FAILED, ${passed} passed` : `all ${passed} passed`); process.exit(failed ? 1 : 0)
