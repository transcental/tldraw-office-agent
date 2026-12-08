// Comment threads, through the sync client (no browser). Threads and comments are the `comment-thread` and `comment`
// records from @tldraw/tlschema. The web editor shows an author id of the form agent:<name> as "<name> (agent)".
import { httpFetch, openBoard, pagesOf, confirm } from "./lib.mjs"   // first: it sets up the browser stand-ins
import { createComment, createCommentThread } from "@tldraw/tlschema"

const PAGE_SIZE = 20

/** People who can be mentioned or who wrote comments: the server's user directory (id → name). */
export async function directory() {
	const r = await httpFetch("/api/users").then((x) => x.json()).catch(() => ({ users: [] }))
	return new Map((r.users ?? []).filter((u) => u.name).map((u) => [u.id, u.name]))
}

export const agentAuthorId = (name) => "agent:" + String(name).replace(/:/g, " ").trim().slice(0, 40)
export function authorName(id, dir) {
	if (typeof id !== "string") return "unknown"
	if (dir.has(id)) return dir.get(id)
	if (!id.startsWith("agent:")) return "unknown"
	const rest = id.slice(6), split = rest.lastIndexOf(":")
	const agent = (split === -1 ? rest : rest.slice(0, split)).trim(), person = split === -1 ? "" : rest.slice(split + 1)
	return person && dir.has(person) ? `${agent} (${dir.get(person)}’s agent)` : `${agent} (agent)`
}

// Rich text to plain text, with mentions written as @[name](id) (the form write_comment takes).
function bodyText(node, dir) {
	if (!node) return ""
	if (node.type === "text") return node.text ?? ""
	if (node.type === "mention") return `@[${dir.get(node.attrs?.id) ?? node.attrs?.label ?? node.attrs?.id}](${node.attrs?.id})`
	if (node.type === "hardBreak") return "\n"
	return (node.content ?? []).map((c) => bodyText(c, dir)).join(node.type === "doc" || node.type === "bulletList" || node.type === "orderedList" ? "\n" : "")
}
// Plain text with @[name](id) mentions to a rich-text doc. Unknown ids are an error: only people on the server can be mentioned.
function toBody(text, dir) {
	const bad = []
	const para = (line) => {
		const content = []; let last = 0
		for (const m of line.matchAll(/@\[([^\]]*)\]\(([^)\s]+)\)/g)) {
			if (m.index > last) content.push({ type: "text", text: line.slice(last, m.index) })
			if (dir.has(m[2])) content.push({ type: "mention", attrs: { id: m[2], label: dir.get(m[2]) } }); else { bad.push(m[2]); content.push({ type: "text", text: m[0] }) }
			last = m.index + m[0].length
		}
		if (last < line.length) content.push({ type: "text", text: line.slice(last) })
		return content.length ? { type: "paragraph", content } : { type: "paragraph" }
	}
	const doc = { type: "doc", content: String(text).split("\n").map(para) }
	return { doc, bad }
}

function pageIdOf(store, page) {
	const pages = pagesOf(store)
	if (page === undefined || page === null) return pages[0].id
	if (typeof page === "number" || /^\d+$/.test(String(page))) { const p = pages[Number(page)]; if (!p) throw new Error("no page at index " + page); return p.id }
	const p = pages.find((x) => x.id === page || x.id === "page:" + page); if (!p) throw new Error("no such page: " + page); return p.id
}
function shapePage(store, id) {
	let r = store.get(id)
	while (r && r.typeName === "shape") r = store.get(r.parentId)
	return r?.typeName === "page" ? r.id : null
}
const plain = (rt) => (!rt ? "" : (function walk(n) { return n.type === "text" ? n.text ?? "" : (n.content ?? []).map(walk).join(n.type === "doc" ? "\n" : "") })(rt))

export async function readPageComments(boardId, { page, cursor, includeResolved }) {
	const [dir, b] = await Promise.all([directory(), openBoard(boardId)])
	try {
		const { store } = b, pageId = pageIdOf(store, page)
		const all = store.allRecords()
		const comments = all.filter((r) => r.typeName === "comment" && !r.isDeleted).sort((x, y) => x.createdAt - y.createdAt)
		const byThread = new Map(); for (const c of comments) { if (!byThread.has(c.threadId)) byThread.set(c.threadId, []); byThread.get(c.threadId).push(c) }
		const threads = all.filter((r) => r.typeName === "comment-thread" && r.pageId === pageId && !r.isDeleted && (includeResolved || !r.resolved))
			.map((t) => ({ t, list: byThread.get(t.id) ?? [], at: Math.max(t.createdAt, ...(byThread.get(t.id) ?? []).map((c) => c.editedAt ?? c.createdAt)) }))
			.sort((x, y) => y.at - x.at)
		const start = Number(cursor ?? 0) || 0, slice = threads.slice(start, start + PAGE_SIZE)
		const anchor = (a) => {
			if (a.type === "shape") { const s = store.get(a.shapeId); return { type: "shape", shapeId: a.shapeId, ...(s ? { shapeText: plain(s.props?.richText).slice(0, 120) || undefined } : { shapeDeleted: true }) } }
			if (a.type === "point") return { type: "point", x: Math.round(a.x), y: Math.round(a.y) }
			if (a.type === "region") return { type: "region", x: Math.round(a.x), y: Math.round(a.y), w: Math.round(a.w), h: Math.round(a.h) }
			return { type: a.type }
		}
		return {
			pageId, threadCount: threads.length,
			threads: slice.map(({ t, list }) => ({
				threadId: t.id, anchor: anchor(t.anchor), startedBy: { id: t.createdBy, name: authorName(t.createdBy, dir) },
				resolved: t.resolved ? { at: new Date(t.resolved.at).toISOString(), by: authorName(t.resolved.by, dir) } : null,
				comments: list.map((c) => ({ id: c.id, author: { id: c.authorId, name: authorName(c.authorId, dir) }, text: bodyText(c.body, dir), createdAt: new Date(c.createdAt).toISOString(), ...(c.editedAt ? { editedAt: new Date(c.editedAt).toISOString() } : {}) })),
			})),
			...(start + PAGE_SIZE < threads.length ? { nextCursor: String(start + PAGE_SIZE) } : {}),
		}
	} finally { b.close() }
}

export async function writeComment(boardId, { text, threadId, shapeId, x, y, page, agentName }) {
	const where = [threadId !== undefined, shapeId !== undefined, x !== undefined || y !== undefined].filter(Boolean).length
	if (where !== 1) throw new Error("give exactly one of: threadId (to reply), shapeId (new thread on a shape), or x and y (new thread at a point)")
	if ((x === undefined) !== (y === undefined)) throw new Error("x and y go together")
	const dir = await directory()
	const { doc, bad } = toBody(text, dir)
	if (bad.length) throw new Error(`cannot mention ${bad.join(", ")}: not a person on this server (use ids from get_board_info's people)`)
	const author = agentAuthorId(agentName)
	if (author === "agent:") throw new Error("agentName is empty")
	const b = await openBoard(boardId)
	let out
	try {
		const { store } = b, put = []
		let thread
		if (threadId !== undefined) {
			thread = store.get(threadId.startsWith("comment-thread:") ? threadId : "comment-thread:" + threadId)
			if (!thread || thread.isDeleted) throw new Error("no such thread: " + threadId + " (ids come from read_page_comments)")
		} else {
			let pageId, anchor
			if (shapeId !== undefined) {
				const id = shapeId.startsWith("shape:") ? shapeId : "shape:" + shapeId
				if (!store.get(id)) throw new Error("no such shape: " + shapeId)
				pageId = shapePage(store, id); anchor = { type: "shape", shapeId: id, x: 1, y: 0, isPrecise: false }
			} else { pageId = pageIdOf(store, page); anchor = { type: "point", x, y } }
			thread = createCommentThread({ anchor, createdBy: author, pageId })
			put.push(thread)
		}
		const comment = createComment({ authorId: author, body: doc, pageId: thread.pageId, threadId: thread.id })
		put.push(comment)
		store.put(put)
		out = { threadId: thread.id, commentId: comment.id, pageId: thread.pageId, newThread: threadId === undefined, author: { id: author, name: authorName(author, dir) }, ...(thread.resolved ? { note: "this thread is resolved; the reply does not reopen it" } : {}) }
	} finally { setTimeout(() => b.close(), 1500) }
	out.synced = await confirm(boardId, [out.commentId])
	return out
}
