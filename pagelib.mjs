// Runs INSIDE the server's web editor (headless Chromium), where `window.editor` is the real tldraw Editor.
// engine.mjs injects it with page.evaluate(installAgentLib); it must stay self-contained (no imports, no closures).
export function installAgentLib() {
	if (window.__agent) return true
	const ed = window.editor
	const STOP = new Set("the a an and or of to in on for with is are be by at as it this that from not no we you your can will".split(" "))
	const rich = (n) => (!n ? "" : n.type === "text" ? (n.text ?? "") : (n.content ?? []).map(rich).join(n.type === "doc" ? "\n" : ""))
	const textOf = (s) => (s.props && s.props.richText ? rich(s.props.richText) : s.props && typeof s.props.text === "string" ? s.props.text : s.type === "frame" ? (s.props.name ?? "") : "")
	const r3 = (v) => (typeof v === "number" ? Math.round(v * 1000) / 1000 : v)
	const pb = (id) => { const b = ed.getShapePageBounds(id); return b ? { x: b.x, y: b.y, w: b.w, h: b.h } : null }

	function pageId(p) {
		const pages = ed.getPages()
		if (p === undefined || p === null) return pages[0].id
		if (typeof p === "number" || /^\d+$/.test(String(p))) { const pg = pages[Number(p)]; if (!pg) throw new Error("no page at index " + p); return pg.id }
		const pg = pages.find((x) => x.id === p || x.id === "page:" + p); if (!pg) throw new Error("no such page: " + p); return pg.id
	}

	function clusters(p) {
		const pid = pageId(p); ed.setCurrentPage(pid)
		const ids = [...ed.getCurrentPageShapeIds()]
		const parent = new Map(ids.map((i) => [i, i]))
		const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x) } return x }
		const union = (a, b) => { if (!parent.has(a) || !parent.has(b)) return; const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb) }
		const bb = new Map()
		for (const id of ids) { const b = pb(id); if (b) bb.set(id, b) }
		for (const id of ids) { const s = ed.getShape(id); if (s.parentId && s.parentId.startsWith("shape:")) union(id, s.parentId) }   // frames and groups
		for (const id of ids) { const s = ed.getShape(id); if (s.type === "arrow") for (const b of ed.getBindingsFromShape(id, "arrow")) union(id, b.toId) }   // arrows with what they join
		const PAD = 24
		const arr = [...bb.entries()].sort((a, b) => a[1].x - b[1].x)   // proximity (and containment: contained shapes overlap)
		for (let i = 0; i < arr.length; i++) for (let j = i + 1; j < arr.length; j++) {
			const [ia, A] = arr[i], [ib, B] = arr[j]
			if (B.x > A.x + A.w + PAD) break
			if (B.y <= A.y + A.h + PAD && A.y <= B.y + B.h + PAD) union(ia, ib)
		}
		const groups = new Map()
		for (const id of ids) { const r = find(id); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(id) }
		const out = []
		for (const members of groups.values()) {
			let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, any = false
			for (const id of members) { const b = bb.get(id); if (!b) continue; any = true; x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y); x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h) }
			const withText = members.map((id) => ed.getShape(id)).map((s) => ({ s, t: textOf(s).trim() })).filter((o) => o.t)
			const frame = members.map((id) => ed.getShape(id)).find((s) => s.type === "frame" && s.props.name)
			let label = frame ? frame.props.name : ""
			if (!label && withText.length) {
				withText.sort((a, b) => { const A = bb.get(a.s.id), B = bb.get(b.s.id); const d = ((B?.w ?? 0) * (B?.h ?? 0)) - ((A?.w ?? 0) * (A?.h ?? 0)); return d || ((A?.y ?? 0) - (B?.y ?? 0)) || ((A?.x ?? 0) - (B?.x ?? 0)) })
				label = withText[0].t.split("\n")[0].slice(0, 80)
			}
			const counts = new Map()
			for (const o of withText) for (const w of o.t.toLowerCase().match(/[a-z][a-z0-9'-]{2,}/g) ?? []) if (!STOP.has(w)) counts.set(w, (counts.get(w) ?? 0) + 1)
			const keywords = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 8).map((e) => e[0])
			if (!label) { const kinds = {}; for (const id of members) { const t = ed.getShape(id).type; kinds[t] = (kinds[t] ?? 0) + 1 } const top = Object.entries(kinds).sort((a, b) => b[1] - a[1])[0]; label = top[1] + " " + (top[0] === "draw" ? "freehand strokes" : top[0] + " shapes") }
			const first = members.slice().sort((a, b) => ((bb.get(a)?.y ?? 0) - (bb.get(b)?.y ?? 0)) || ((bb.get(a)?.x ?? 0) - (bb.get(b)?.x ?? 0)))[0]
			out.push({ id: "c_" + first.replace(/^shape:/, ""), label, keywords, shapeCount: members.length, bounds: any ? { x: r3(x0), y: r3(y0), w: r3(x1 - x0), h: r3(y1 - y0) } : null, shapeIds: members })
		}
		out.sort((a, b) => b.shapeCount - a.shapeCount || a.id.localeCompare(b.id))
		return out
	}

	function shapeInfo(id) {
		const s = ed.getShape(id), b = pb(id), t = ed.getShapePageTransform(id), pt = t.point()
		const { richText, segments, ...rest } = s.props
		const props = {}
		for (const k of Object.keys(rest)) props[k] = typeof rest[k] === "number" ? r3(rest[k]) : rest[k]
		if (segments) props.pointCount = segments.length
		if (b) { props.w = r3(b.w); props.h = r3(b.h) }
		const txt = textOf(s); if (txt || richText) props.text = txt
		if (s.type === "arrow") {
			const info = ed.getArrowInfo ? ed.getArrowInfo(s) : null
			const toPage = (p) => (p ? (() => { const q = t.applyToPoint(p); return { pageX: r3(q.x), pageY: r3(q.y) } })() : null)
			props.start = info ? toPage(info.start.point) : null; props.end = info ? toPage(info.end.point) : null
			const bs = ed.getBindingsFromShape(id, "arrow")
			props.bindingFromId = bs.find((x) => x.props.terminal === "start")?.toId ?? null
			props.bindingToId = bs.find((x) => x.props.terminal === "end")?.toId ?? null
		}
		return { id, type: s.type, pageX: r3(pt.x), pageY: r3(pt.y), pageRotation: r3(t.rotation()), parentId: s.parentId, props, meta: s.meta }
	}

	async function screenshot(ids, scale, dark) {
		const r = await ed.toImage(ids, { format: "png", scale, background: true, padding: 16, darkMode: !!dark })
		const buf = new Uint8Array(await r.blob.arrayBuffer()); let str = ""
		for (let i = 0; i < buf.length; i += 0x8000) str += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000))
		return { data: btoa(str), width: r.width, height: r.height }
	}

	window.__agent = { pageId, clusters, shapeInfo, screenshot, textOf, pb }
	return true
}
