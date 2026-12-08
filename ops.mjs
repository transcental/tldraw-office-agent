// The apply_ops language (the same ops as tldraw.com's MCP), run INSIDE the server's web editor (headless Chromium).
// engine.mjs injects it with page.evaluate(installOpsLib); like pagelib.mjs it must stay self-contained (no imports
// from this file, no closures over module scope). It needs pagelib's window.__agent.
export async function installOpsLib() {
	if (window.__agentOps) return true
	const ed = window.editor
	const { toRichText, createShapeId, createBindingId, getIndices, b64Vecs } = await import("tldraw")
	const A = window.__agent
	const STYLE_KEYS = ["color", "fill", "dash", "size", "font", "textAlign", "verticalAlign"]
	const SIZES = ["s", "m", "l", "xl"]
	const GAP = 40, INSIDE_PAD = 20, LABEL_GAP = 12, MAX_FIT_W = 400, MIN_BOX_W = 60, MIN_BOX_H = 48

	const fail = (msg) => { throw new Error(msg) }
	const sid = (x) => (String(x).startsWith("shape:") ? String(x) : "shape:" + x)
	const kindOf = (s) => (s.type === "geo" ? "geo" : s.type)
	const textOf = (s) => A.textOf(s)
	const quote = (s) => { const t = textOf(s).replace(/\s+/g, " ").trim(); return t ? ` "${t.length > 40 ? t.slice(0, 40) + "…" : t}"` : ` (${s.type === "geo" ? s.props.geo : s.type})` }
	const norm = (t) => String(t).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()
	const words = (t) => norm(t).split(" ").filter(Boolean)
	const r1 = (v) => Math.round(v * 10) / 10
	const box = (b) => ({ x: r1(b.x), y: r1(b.y), w: r1(b.w), h: r1(b.h) })
	const bounds = (id) => ed.getShapePageBounds(id) ?? fail("shape has no bounds: " + id)
	const collide = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
	const contains = (a, b) => b.x >= a.x - 0.5 && b.y >= a.y - 0.5 && b.x + b.w <= a.x + a.w + 0.5 && b.y + b.h <= a.y + a.h + 0.5
	const ancestors = (id) => { const out = []; let s = ed.getShape(id); while (s && String(s.parentId).startsWith("shape:")) { out.push(s.parentId); s = ed.getShape(s.parentId) } return out }
	const descendants = (id) => { const out = []; const walk = (x) => { for (const c of ed.getSortedChildIdsForParent(x)) { out.push(c); walk(c) } }; walk(id); return out }

	// ---- references -----------------------------------------------------------------------------------------------
	const pageShapes = (ctx) => [...ed.getPageShapeIds(ctx.pageId)].map((i) => ed.getShape(i))
	function byId(x, ctx) {
		const id = sid(x), s = ed.getShape(id)
		if (!s) fail(`no shape with id ${x}`)
		if (ed.getAncestorPageId(s) !== ctx.pageId) fail(`shape ${id} is on another page`)
		return id
	}
	function ambiguous(what, list) { fail(`${what} matches ${list.length} shapes: ${list.slice(0, 8).map((s) => s.id + quote(s)).join(", ")}${list.length > 8 ? ", …" : ""}. Refer to one by id.`) }
	function byText(q, ctx, many) {
		const nq = norm(q), all = pageShapes(ctx).filter((s) => textOf(s).trim())
		const exact = all.filter((s) => norm(textOf(s)) === nq)
		if (exact.length === 1 || (many && exact.length)) return exact.map((s) => s.id)
		if (exact.length > 1) ambiguous(`{text: "${q}"}`, exact)
		const part = all.filter((s) => norm(textOf(s)).includes(nq))
		if (part.length === 1 || (many && part.length)) return part.map((s) => s.id)
		if (part.length > 1) ambiguous(`{text: "${q}"}`, part)
		// fuzzy: most of the query's words appear in the shape's text
		const qw = words(q); let best = [], top = 0
		for (const s of all) { const sw = new Set(words(textOf(s))); const hit = qw.filter((w) => sw.has(w)).length / Math.max(qw.length, 1); if (hit > top + 1e-9) { top = hit; best = [s] } else if (Math.abs(hit - top) < 1e-9 && hit > 0) best.push(s) }
		if (top >= 0.5 && best.length === 1) return [best[0].id]
		if (top >= 0.5 && many) return best.map((s) => s.id)
		if (top >= 0.5) ambiguous(`{text: "${q}"}`, best)
		fail(`no shape on this page has text like "${q}"`)
	}
	const COLORS = new Set(["black", "grey", "gray", "light-violet", "violet", "purple", "blue", "light-blue", "yellow", "orange", "green", "light-green", "light-red", "red", "white", "pink"])
	const COLOR_ALIAS = { gray: "grey", purple: "violet", pink: "light-red" }
	const KINDS = { box: ["geo", "rectangle"], rectangle: ["geo", "rectangle"], rect: ["geo", "rectangle"], square: ["geo", "rectangle"], card: ["geo", "rectangle"], ellipse: ["geo", "ellipse"], circle: ["geo", "ellipse"], oval: ["geo", "ellipse"], diamond: ["geo", "diamond"], triangle: ["geo", "triangle"], star: ["geo", "star"], cloud: ["geo", "cloud"], heart: ["geo", "heart"], hexagon: ["geo", "hexagon"], note: ["note"], sticky: ["note"], text: ["text"], label: ["text"], heading: ["text"], title: ["text"], arrow: ["arrow"], connector: ["arrow"], line: ["line"], frame: ["frame"], image: ["image"], picture: ["image"], photo: ["image"], drawing: ["draw"], group: ["group"], shape: [] }
	const FILLER = new Set("the a an one that this with which shape says saying called named labelled labeled reads reading of on in at to".split(" "))
	function byDescription(q, ctx) {
		const raw = norm(q).replace(/light (red|green|blue|violet)/g, "light-$1").split(" ").filter(Boolean)
		const colors = raw.filter((w) => COLORS.has(w)).map((w) => COLOR_ALIAS[w] ?? w)
		const kinds = raw.filter((w) => KINDS[w]).map((w) => KINDS[w]).filter((k) => k.length)
		const rest = raw.filter((w) => !COLORS.has(w) && !KINDS[w] && !FILLER.has(w))
		let best = [], top = -1
		for (const s of pageShapes(ctx)) {
			if (colors.length && !colors.includes(s.props.color)) continue
			if (kinds.length && !kinds.some(([t, g]) => s.type === t && (!g || s.props.geo === g))) continue
			const sw = new Set(words(textOf(s)))
			const hits = rest.filter((w) => sw.has(w)).length
			if (rest.length && !hits) continue
			const score = hits * 2 + colors.length + kinds.length
			if (score > top) { top = score; best = [s] } else if (score === top) best.push(s)
		}
		if (!best.length || top <= 0) fail(`no shape on this page fits the description "${q}"`)
		if (best.length > 1) ambiguous(`{description: "${q}"}`, best)
		return best[0].id
	}
	function created(which, ctx) {
		const here = (i) => ed.getShape(i) && ed.getAncestorPageId(ed.getShape(i)) === ctx.pageId
		if (which === "all") return ctx.created.filter(here)
		if (!ctx.created.length) fail("no shapes have been created in this run yet (pass the same runId to reach shapes from earlier calls)")
		const id = which === "last" ? ctx.created[ctx.created.length - 1] : ctx.created[which]
		if (!id) fail(`{created: ${which}} is out of range: this run has created ${ctx.created.length} shapes`)
		if (!ed.getShape(id)) fail(`{created: ${which}} (${id}) no longer exists`)
		if (!here(id)) fail(`{created: ${which}} (${id}) is on another page`)
		return [id]
	}
	function selected(ctx) {
		if (!ctx.selection) fail("{selected: true} needs someone to have the board open: nobody is on it right now")
		const ids = ctx.selection.filter((i) => ed.getShape(i))
		if (!ids.length) fail(`${ctx.selectionBy} has nothing selected`)
		return ids
	}
	// One shape (or a page point when allowPoint).
	function one(ref, ctx, { allowPoint = false, what = "target" } = {}) {
		if (ref === undefined || ref === null) fail(`${what} is required`)
		if (typeof ref === "string") return { id: byId(ref, ctx) }
		if (ref.point) { if (!allowPoint) fail(`${what} cannot be a point`); return { point: { x: ref.point.x, y: ref.point.y } } }
		let ids
		if (ref.text !== undefined) ids = byText(ref.text, ctx, false)
		else if (ref.description !== undefined) ids = [byDescription(ref.description, ctx)]
		else if (ref.selected) ids = selected(ctx)
		else if (ref.created !== undefined) ids = created(ref.created, ctx)
		else fail(`${what}: unknown reference ${JSON.stringify(ref)}`)
		if (ids.length > 1) fail(`${what} must be one shape, but ${JSON.stringify(ref)} is ${ids.length} shapes`)
		return { id: ids[0] }
	}
	function many(ref, ctx, what = "targets") {
		if (Array.isArray(ref)) return [...new Set(ref.map((r) => one(r, ctx, { what }).id))]
		if (ref && ref.text !== undefined) return byText(ref.text, ctx, true)
		if (ref && ref.selected) return selected(ctx)
		if (ref && ref.created === "all") return created("all", ctx)
		return [one(ref, ctx, { what }).id]
	}

	const unlocked = (id) => { if (ed.getShape(id).isLocked) fail(`${id}${quote(ed.getShape(id))} is locked: unlock it in the editor first`); return id }

	// ---- styles ---------------------------------------------------------------------------------------------------
	const defaults = (type) => ed.getShapeUtil(type).getDefaultProps()
	// Map the op's style fields onto the props a shape type has; report the ones it does not take.
	function styleProps(type, f, ignored) {
		const d = defaults(type), out = {}
		for (const k of STYLE_KEYS) {
			if (f[k] === undefined) continue
			const prop = k === "textAlign" ? ("align" in d ? "align" : "textAlign" in d ? "textAlign" : null) : k in d ? k : null
			if (!prop) { ignored.push(`${k} (a ${type} shape has no ${k})`); continue }
			out[prop] = f[k]
		}
		return out
	}
	function styleOf(s) {
		const p = s.props, out = {}
		for (const k of ["color", "fill", "dash", "size", "font", "verticalAlign"]) if (p[k] !== undefined) out[k] = p[k]
		if (p.align !== undefined) out.textAlign = p.align; else if (p.textAlign !== undefined) out.textAlign = p.textAlign
		return out
	}

	// ---- geometry -------------------------------------------------------------------------------------------------
	// The size a geo shape's label needs at the shape's current width (the editor's own measurement, padding included).
	function labelSize(id) { const s = ed.getShape(id), l = ed.getShapeUtil("geo").getUnscaledLabelSize(s); return { w: l.w * s.props.scale, h: l.h * s.props.scale } }
	const roundness = (s) => (["rectangle", "x-box", "check-box"].includes(s.props.geo) ? 1 : 1.45)   // text inside an ellipse etc. needs more room
	// The editor only recomputes a geo shape's extra height (growY) when its text or font changes; redo it after a resize.
	function regrow(id) {
		const s = ed.getShape(id)
		if (s?.type !== "geo" || !textOf(s).trim()) return
		const growY = Math.max(0, Math.ceil(labelSize(id).h * roundness(s) - s.props.h))
		if (growY !== s.props.growY) ed.updateShape({ id, type: "geo", props: { growY } })
	}
	// Size a geo shape to its text: its natural (one-line) width, capped so long text wraps, and the height that takes.
	function naturalWidth(id) { const s = ed.getShape(id), w0 = s.props.w; ed.updateShape({ id, type: "geo", props: { w: 4000 } }); const n = Math.ceil(labelSize(id).w * roundness(s)) + 4; ed.updateShape({ id, type: "geo", props: { w: w0 } }); return n }
	function fitGeo(id, w, h) {
		const s = ed.getShape(id)
		if (w !== undefined && h !== undefined) { ed.updateShape({ id, type: "geo", props: { w, h, growY: 0 } }); regrow(id); return }
		if (!textOf(s).trim()) { ed.updateShape({ id, type: "geo", props: { w: w ?? 160, h: h ?? 80, growY: 0 } }); return }
		const W = w ?? Math.max(MIN_BOX_W, Math.min(MAX_FIT_W, naturalWidth(id)))
		ed.updateShape({ id, type: "geo", props: { w: W } })
		ed.updateShape({ id, type: "geo", props: { h: h ?? Math.max(MIN_BOX_H, Math.ceil(labelSize(id).h * roundness(s))), growY: 0 } })
		regrow(id)
	}
	// Move a shape so its page-space bounds start at p.
	function moveTo(id, p) {
		const b = bounds(id), s = ed.getShape(id), pt = ed.getShapePageTransform(id).point()
		const dest = { x: pt.x + (p.x - b.x), y: pt.y + (p.y - b.y) }
		const local = ed.getPointInParentSpace(s, dest)
		ed.updateShape({ id, type: s.type, x: local.x, y: local.y })
	}
	// A shape moved out of the frame it belongs to would be clipped out of view: give it to the page instead
	// (the editor does the same when a shape is dragged out).
	function leaveFrameIfOutside(id) {
		const s = ed.getShape(id)
		if (!String(s.parentId).startsWith("shape:") || ed.getShape(s.parentId)?.type !== "frame") return
		if (!collide(bounds(id), bounds(s.parentId))) ed.reparentShapes([id], ed.getAncestorPageId(s))
	}
	function relPos(w, h, T, relation, gap, align) {
		const ax = align === "start" ? T.x : align === "end" ? T.x + T.w - w : T.x + (T.w - w) / 2
		const ay = align === "start" ? T.y : align === "end" ? T.y + T.h - h : T.y + (T.h - h) / 2
		switch (relation) {
			case "above": return { x: ax, y: T.y - gap - h }
			case "below": return { x: ax, y: T.y + T.h + gap }
			case "left_of": return { x: T.x - gap - w, y: ay }
			case "right_of": return { x: T.x + T.w + gap, y: ay }
			case "centered_on": return { x: T.x + (T.w - w) / 2, y: T.y + (T.h - h) / 2 }
			case "inside": {
				const pad = Math.min(gap, Math.max(0, (T.w - w) / 2), Math.max(0, (T.h - h) / 2))
				const ix = align === "start" ? T.x + pad : align === "end" ? T.x + T.w - w - pad : T.x + (T.w - w) / 2
				return { x: ix, y: T.y + pad }
			}
			default: fail("unknown relation: " + relation)
		}
	}
	// Shapes the subject should not overlap: everything on the page except arrows, itself, its own family, the
	// target's ancestors (when placed inside), and anything that already contains it.
	function obstacles(ctx, subject, skip = []) {
		const not = new Set([subject, ...descendants(subject), ...ancestors(subject), ...skip])
		return pageShapes(ctx).filter((s) => !not.has(s.id) && s.type !== "arrow" && s.type !== "group").map((s) => ({ id: s.id, b: ed.getShapePageBounds(s.id) })).filter((o) => o.b)
	}
	// Step the subject further along the relation until it no longer overlaps anything (frames it sits in excepted).
	function avoid(ctx, id, relation, gap, skip) {
		if (relation === "inside" || relation === "centered_on") return null
		const obs = obstacles(ctx, id, skip); let moved = 0, b = bounds(id), hit
		for (let i = 0; i < 40 && (hit = obs.find((o) => collide(b, o.b) && !contains(o.b, b))); i++) {
			const p = { x: b.x, y: b.y }
			if (relation === "above") p.y = hit.b.y - gap - b.h
			else if (relation === "below") p.y = hit.b.y + hit.b.h + gap
			else if (relation === "left_of") p.x = hit.b.x - gap - b.w
			else p.x = hit.b.x + hit.b.w + gap
			moved += Math.abs(p.x - b.x) + Math.abs(p.y - b.y); moveTo(id, p); b = bounds(id)
		}
		return moved ? `moved ${Math.round(moved)} further ${relation.replace("_of", "").replace("_", " ")} to keep clear of other shapes` : null
	}
	function overlapWarnings(ctx, id) {
		const b = bounds(id)
		const hits = obstacles(ctx, id).filter((o) => collide(b, o.b) && !contains(o.b, b) && !contains(b, o.b))
		return hits.length ? [`overlaps ${hits.slice(0, 5).map((o) => o.id + quote(ed.getShape(o.id))).join(", ")}`] : []
	}
	// Put a shape at `at` or next to `target`; returns an "adjusted" note.
	function position(ctx, id, f) {
		if (f.at) { moveTo(id, f.at); leaveFrameIfOutside(id); return null }
		if (f.target === undefined) return null
		const { id: tid } = one(f.target, ctx)
		const relation = f.relation ?? "below", gap = f.gap ?? (relation === "inside" ? INSIDE_PAD : GAP)
		const T = bounds(tid), b = bounds(id)
		if (relation === "inside") { const t = ed.getShape(tid); if (t.type === "frame" && ed.getShape(id).parentId !== tid) { if (ed.getAncestorPageId(t) !== ctx.pageId) fail("target is on another page"); ed.reparentShapes([id], tid) } }
		moveTo(id, relPos(b.w, b.h, T, relation, gap, f.align ?? "center"))
		const note = avoid(ctx, id, relation, gap, relation === "inside" ? [tid, ...ancestors(tid)] : [])
		leaveFrameIfOutside(id)
		return note
	}
	const meta = (ctx) => ({ createdBy: ctx.agent })
	function newId(ctx, want) {
		if (want === undefined) return createShapeId()
		const id = sid(want)
		if (ed.getShape(id)) fail(`id ${want} is already used by a shape on this board (refer to it, or pick another id)`)
		return id
	}

	// ---- ops ------------------------------------------------------------------------------------------------------
	const GEO_OF = { box: "rectangle", ellipse: "ellipse" }
	function opAdd(f, ctx) {
		const kind = f.kind ?? (f.geo ? "shape" : "box"), ignored = []
		const type = kind === "label" ? "text" : kind === "note" ? "note" : "geo"
		const id = newId(ctx, f.id)
		const props = { ...styleProps(type, f, ignored) }
		if (f.text !== undefined) props.richText = toRichText(f.text)
		if (type === "geo") props.geo = f.geo ?? GEO_OF[kind] ?? "rectangle"
		else if (f.geo) ignored.push(`geo (a ${kind} is not a geo shape)`)
		if (type === "text" && f.w !== undefined) { props.autoSize = false; props.w = f.w }
		if (type !== "geo" && f.h !== undefined) ignored.push(`h (a ${kind} sizes to its text)`)
		if (type === "note" && f.w !== undefined) ignored.push("w (notes have a fixed width)")
		// A shape added next to one of its own kind takes that shape's style unless the op gives it.
		if (f.target !== undefined) {
			const t = ed.getShape(one(f.target, ctx).id)
			if (kindOf(t) === type) { const inherited = styleProps(type, styleOf(t), []); for (const k of Object.keys(inherited)) props[k] ??= inherited[k] }
		}
		ed.createShape({ id, type, x: f.at?.x ?? 0, y: f.at?.y ?? 0, props, meta: meta(ctx) })
		if (type === "geo") fitGeo(id, f.w, f.h)
		ctx.created.push(id); ctx.made.push(id)
		const adjusted = position(ctx, id, f)
		return { id, bounds: box(bounds(id)), ...(adjusted ? { adjusted } : {}), ...(ignored.length ? { ignored } : {}), ...(f.at ? warn(overlapWarnings(ctx, id)) : {}) }
	}
	const warn = (w) => (w.length ? { warnings: w } : {})
	function setSize(id, w, h, ignored) {
		const s = ed.getShape(id)
		if (w === undefined && h === undefined) return
		if (s.type === "geo" || s.type === "frame") { ed.updateShape({ id, type: s.type, props: { ...(w !== undefined ? { w } : {}), ...(h !== undefined ? { h, ...(s.type === "geo" ? { growY: 0 } : {}) } : {}) } }); regrow(id); return }
		if (s.type === "text") { if (w !== undefined) ed.updateShape({ id, type: "text", props: { autoSize: false, w } }); if (h !== undefined) ignored.push("h (text shapes size to their text)"); return }
		const b = bounds(id)
		ed.resizeShape(id, { x: w !== undefined ? w / b.w : 1, y: h !== undefined ? h / b.h : 1 }, { scaleOrigin: { x: b.x, y: b.y } })
	}
	function opPlace(f, ctx) {
		const id = unlocked(one(f.subject, ctx, { what: "subject" }).id), s = ed.getShape(id), ignored = []
		const props = styleProps(s.type, f, ignored)
		if (f.text !== undefined) { if ("richText" in s.props) props.richText = toRichText(f.text); else if (s.type === "frame") props.name = f.text; else ignored.push(`text (a ${s.type} shape has no text)`) }
		if (Object.keys(props).length) ed.updateShape({ id, type: s.type, props })
		setSize(id, f.w, f.h, ignored)
		if (f.text !== undefined && f.w === undefined && f.h === undefined) regrow(id)
		const adjusted = position(ctx, id, f)
		return { id, bounds: box(bounds(id)), ...(adjusted ? { adjusted } : {}), ...(ignored.length ? { ignored } : {}), ...(f.relation !== "inside" && f.relation !== "centered_on" ? warn(overlapWarnings(ctx, id)) : {}) }
	}
	function bindEnd(arrow, terminal, target) {
		ed.createBindings([{ id: createBindingId(), type: "arrow", fromId: arrow, toId: target, props: { terminal, normalizedAnchor: { x: 0.5, y: 0.5 }, isExact: false, isPrecise: false, snap: "none" } }])
	}
	const centre = (id) => { const b = bounds(id); return { x: b.x + b.w / 2, y: b.y + b.h / 2 } }
	function makeArrow(ctx, idWanted, from, to, f, ignored) {
		const a = from.id ? centre(from.id) : from.point, b = to.id ? centre(to.id) : to.point
		if (from.id && to.id && from.id === to.id) fail("from and to are the same shape")
		let id
		if (idWanted !== undefined && ed.getShape(sid(idWanted))) {
			const old = ed.getShape(sid(idWanted))
			if (old.type !== "arrow") fail(`id ${idWanted} belongs to a ${old.type} shape, not an arrow`)
			if (ed.getAncestorPageId(old) !== ctx.pageId) fail(`arrow ${old.id} is on another page`)
			unlocked(old.id)
			if (!ctx.allowRemoveAny && old.meta?.createdBy !== ctx.agent) fail(`arrow ${old.id} was not made by this agent, so it cannot be replaced`)
			ed.deleteShapes([old.id]); id = old.id
		} else id = newId(ctx, idWanted)
		const props = { ...styleProps("arrow", f, ignored), start: { x: 0, y: 0 }, end: { x: b.x - a.x, y: b.y - a.y } }
		if (f.text !== undefined) props.richText = toRichText(f.text)
		ed.createShape({ id, type: "arrow", x: a.x, y: a.y, props, meta: meta(ctx) })
		if (from.id) bindEnd(id, "start", from.id)
		if (to.id) bindEnd(id, "end", to.id)
		ctx.created.push(id); ctx.made.push(id)
		return id
	}
	function opConnect(f, ctx) {
		const from = one(f.from, ctx, { allowPoint: true, what: "from" }), to = one(f.to, ctx, { allowPoint: true, what: "to" }), ignored = []
		const id = makeArrow(ctx, f.id, from, to, f, ignored)
		const bs = [...new Map(ed.getBindingsFromShape(id, "arrow").map((x) => [x.id, x])).values()]
		return { id, from: from.id ?? from.point, to: to.id ?? to.point, bound: bs.map((x) => x.props.terminal + "→" + x.toId), bounds: box(bounds(id)), ...(ignored.length ? { ignored } : {}) }
	}
	function opLabel(f, ctx) {
		const t = one(f.target, ctx, { allowPoint: true }), ignored = []
		const id = newId(ctx, f.id)
		const props = { ...styleProps("text", { color: f.color, size: f.size ?? "s" }, ignored), richText: toRichText(f.text) }
		ed.createShape({ id, type: "text", x: 0, y: 0, props, meta: meta(ctx) })
		ctx.created.push(id); ctx.made.push(id)
		const gap = f.gap ?? (f.arrow ? 60 : LABEL_GAP), b = bounds(id)
		const T = t.id ? bounds(t.id) : { x: t.point.x, y: t.point.y, w: 0, h: 0 }
		const REL = { above: "above", below: "below", left: "left_of", right: "right_of" }
		let side = f.side ?? "auto"
		if (side === "auto") {
			const obs = obstacles(ctx, id, t.id ? [t.id] : [])
			side = ["above", "right", "below", "left"].find((sd) => { const p = relPos(b.w, b.h, T, REL[sd], gap, "center"); const r = { x: p.x, y: p.y, w: b.w, h: b.h }; return !obs.some((o) => collide(r, o.b)) }) ?? "above"
		}
		moveTo(id, relPos(b.w, b.h, T, REL[side], gap, "center"))
		let arrow
		if (f.arrow) {
			arrow = makeArrow(ctx, undefined, { id }, t, { color: f.color }, ignored)
			for (const list of [ctx.created, ctx.made]) list.push(...list.splice(list.indexOf(id), 1))   // the label, not its arrow, is {created: "last"}
		}
		return { id, side, bounds: box(bounds(id)), ...(arrow ? { arrow } : {}), ...(ignored.length ? { ignored } : {}), ...warn(overlapWarnings(ctx, id)) }
	}
	function opRename(f, ctx) {
		const id = unlocked(one(f.target, ctx).id), s = ed.getShape(id), notes = []
		if (s.type === "frame") ed.updateShape({ id, type: "frame", props: { name: f.text } })
		else if ("richText" in s.props) ed.updateShape({ id, type: s.type, props: { richText: toRichText(f.text) } })
		else fail(`a ${s.type} shape has no text`)
		if (f.fit === "widen" && s.type === "geo") {
			const before = s.props.w, natural = naturalWidth(id)
			if (natural > before) { ed.updateShape({ id, type: "geo", props: { w: natural, growY: 0 } }); notes.push(`widened from ${Math.round(before)} to ${Math.round(natural)}`) }
			regrow(id)
		} else if (f.fit === "widen" && s.type === "text") ed.updateShape({ id, type: "text", props: { autoSize: true } })
		else if (f.fit === "shrink_text" && "size" in s.props) {
			const fits = () => { const x = ed.getShape(id); return x.type === "geo" || x.type === "note" ? !x.props.growY : true }
			for (let i = SIZES.indexOf(ed.getShape(id).props.size); i >= 0; i--) { ed.updateShape({ id, type: s.type, props: { size: SIZES[i] } }); if (fits()) break }
			const now = ed.getShape(id).props.size
			if (now !== s.props.size) notes.push(`text size ${s.props.size} → ${now}`)
			if (!fits()) notes.push("still does not fit at the smallest size; the shape grew taller")
		}
		return { id, bounds: box(bounds(id)), ...(notes.length ? { adjusted: notes.join("; ") } : {}), ...warn(overlapWarnings(ctx, id)) }
	}
	function opRestyle(f, ctx) {
		const ids = many(f.targets, ctx).map(unlocked), base = f.like !== undefined ? styleOf(ed.getShape(one(f.like, ctx, { what: "like" }).id)) : {}
		const fields = { ...base }; for (const k of STYLE_KEYS) if (f[k] !== undefined) fields[k] = f[k]
		if (!Object.keys(fields).length) fail("restyle needs a style field or `like`")
		const ignored = []
		for (const id of ids) { const s = ed.getShape(id); const props = styleProps(s.type, fields, f.like !== undefined ? [] : ignored); if (Object.keys(props).length) ed.updateShape({ id, type: s.type, props }) }
		return { ids, ...(ignored.length ? { ignored: [...new Set(ignored)] } : {}) }
	}
	function opResize(f, ctx) {
		const id = unlocked(one(f.target, ctx).id), s = ed.getShape(id), b = bounds(id), ignored = []
		let w = f.w, h = f.h
		if (f.scale !== undefined) { w = b.w * f.scale; h = b.h * f.scale }
		if (w === undefined && h === undefined) fail("resize needs w, h or scale")
		if (s.type === "image" && (w === undefined || h === undefined)) { const r = b.h / b.w; if (w === undefined) w = h / r; else h = w * r }
		if (s.type === "geo" || s.type === "frame" || s.type === "text") setSize(id, w, h, ignored)
		else ed.resizeShape(id, { x: w !== undefined ? w / b.w : 1, y: h !== undefined ? h / b.h : 1 }, { scaleOrigin: { x: b.x, y: b.y } })
		if (f.anchor === "center") { const n = bounds(id); moveTo(id, { x: b.x + (b.w - n.w) / 2, y: b.y + (b.h - n.h) / 2 }) }
		return { id, bounds: box(bounds(id)), ...(ignored.length ? { ignored } : {}), ...warn(overlapWarnings(ctx, id)) }
	}
	function opRemove(f, ctx) {
		const ids = many(f.targets, ctx).map(unlocked)
		const refused = ctx.allowRemoveAny ? [] : [...new Set(ids.flatMap((i) => [i, ...descendants(i)]))].filter((i) => ed.getShape(i).meta?.createdBy !== ctx.agent)
		if (refused.length) fail(`refused: ${refused.map((i) => i + quote(ed.getShape(i))).join(", ")} ${refused.length === 1 ? "was" : "were"} not made by this agent (it may only remove shapes it created, and removing a frame or group removes what is inside it); nothing was removed`)
		ed.deleteShapes(ids)
		return { removed: ids }
	}
	function opUntangle(f, ctx) {
		const notArrow = (i) => !["arrow", "line"].includes(ed.getShape(i).type)   // arrows follow the shapes they join
		const ids = many(f.targets, ctx).filter(notArrow), keep = new Set((f.keepNear ? many(f.keepNear, ctx, "keepNear") : []).filter(notArrow))
		const maxD = f.maxDistance ?? 600, PAD = 16
		const items = new Map(); for (const id of new Set([...ids, ...keep])) { const b = bounds(id); items.set(id, { id, b: { x: b.x, y: b.y, w: b.w, h: b.h }, o: { x: b.x, y: b.y }, fixed: keep.has(id) || !ids.includes(id) || ed.getShape(id).isLocked }) }
		const list = [...items.values()], related = (a, b) => ancestors(a.id).includes(b.id) || ancestors(b.id).includes(a.id)
		for (let iter = 0; iter < 200; iter++) {
			let any = false
			for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
				const A = list[i], B = list[j]
				if (A.fixed && B.fixed || related(A, B) || !collide(A.b, B.b)) continue
				const ox = Math.min(A.b.x + A.b.w, B.b.x + B.b.w) - Math.max(A.b.x, B.b.x) + PAD
				const oy = Math.min(A.b.y + A.b.h, B.b.y + B.b.h) - Math.max(A.b.y, B.b.y) + PAD
				const horiz = ox <= oy, d = horiz ? ox : oy
				const dir = horiz ? Math.sign((B.b.x + B.b.w / 2) - (A.b.x + A.b.w / 2)) || 1 : Math.sign((B.b.y + B.b.h / 2) - (A.b.y + A.b.h / 2)) || 1
				const share = A.fixed ? [0, 1] : B.fixed ? [1, 0] : [0.5, 0.5]
				const k = horiz ? "x" : "y"
				A.b[k] -= dir * d * share[0]; B.b[k] += dir * d * share[1]; any = true
			}
			if (!any) break
		}
		const moved = [], clamped = []
		for (const it of list) {
			if (it.fixed) continue
			let dx = it.b.x - it.o.x, dy = it.b.y - it.o.y; const dist = Math.hypot(dx, dy)
			if (dist < 0.5) continue
			if (dist > maxD) { dx *= maxD / dist; dy *= maxD / dist; clamped.push(it.id) }
			moveTo(it.id, { x: it.o.x + dx, y: it.o.y + dy }); leaveFrameIfOutside(it.id); moved.push({ id: it.id, dx: Math.round(dx), dy: Math.round(dy) })
		}
		const still = []
		for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) { const A = list[i], B = list[j]; if (!(A.fixed && B.fixed) && !related(A, B) && collide(bounds(A.id), bounds(B.id))) still.push(A.id + " & " + B.id) }
		return { moved, ...(clamped.length ? { adjusted: `kept within maxDistance ${maxD}: ${clamped.join(", ")}` } : {}), ...(still.length ? { warnings: ["still overlapping: " + still.slice(0, 8).join(", ")] } : {}) }
	}
	function catmullRom(pts, closed, steps = 8) {
		const P = closed ? [pts[pts.length - 1], ...pts, pts[0], pts[1]] : [pts[0], ...pts, pts[pts.length - 1]], out = []
		for (let i = 1; i < P.length - 2; i++) for (let t = 0; t < steps; t++) {
			const s = t / steps, [p0, p1, p2, p3] = [P[i - 1], P[i], P[i + 1], P[i + 2]]
			const f = (a, b, c, d) => 0.5 * (2 * b + (-a + c) * s + (2 * a - 5 * b + 4 * c - d) * s * s + (-a + 3 * b - 3 * c + d) * s * s * s)
			out.push({ x: f(p0.x, p1.x, p2.x, p3.x), y: f(p0.y, p1.y, p2.y, p3.y) })
		}
		if (!closed) out.push(pts[pts.length - 1])
		return out
	}
	function opPath(f, ctx) {
		const pts = f.points, o = pts[0], id = newId(ctx, f.id), ignored = []
		if (f.closed) {
			const rel = (f.smooth ? catmullRom(pts, true) : pts).map((p) => ({ x: p.x - o.x, y: p.y - o.y, z: 0.5 }))
			const segments = f.smooth ? [{ type: "free", path: b64Vecs.encodePoints(rel) }] : rel.map((p, i) => [p, rel[(i + 1) % rel.length]]).map((pair) => ({ type: "straight", path: b64Vecs.encodePoints(pair) }))
			ed.createShape({ id, type: "draw", x: o.x, y: o.y, props: { ...styleProps("draw", f, ignored), segments, isClosed: true, isComplete: true }, meta: meta(ctx) })
		} else {
			if (f.fill !== undefined && f.fill !== "none") ignored.push("fill (only a closed path can be filled)")
			const keys = getIndices(pts.length), points = {}
			pts.forEach((p, i) => { points[keys[i]] = { id: keys[i], index: keys[i], x: p.x - o.x, y: p.y - o.y } })
			ed.createShape({ id, type: "line", x: o.x, y: o.y, props: { ...styleProps("line", { ...f, fill: undefined }, ignored), spline: f.smooth ? "cubic" : "line", points }, meta: meta(ctx) })
		}
		ctx.created.push(id); ctx.made.push(id)
		return { id, bounds: box(bounds(id)), ...(ignored.length ? { ignored } : {}) }
	}
	function opDuplicate(f, ctx) {
		const { id: src } = one(f.subject, ctx, { what: "subject" }), s = ed.getShape(src), notes = []
		let id
		if (ed.getSortedChildIdsForParent(src).length) {
			// frames and groups: let the editor copy the children too
			const before = new Set(ed.getPageShapeIds(ctx.pageId))
			ed.duplicateShapes([src], { x: 0, y: 0 })
			id = [...ed.getPageShapeIds(ctx.pageId)].find((i) => !before.has(i) && ed.getShape(i).parentId === s.parentId)
			if (f.id !== undefined) notes.push("id ignored: a frame or group copy gets a new id")
			for (const d of [id, ...descendants(id)]) ed.updateShape({ id: d, type: ed.getShape(d).type, meta: { ...ed.getShape(d).meta, createdBy: ctx.agent } })
		} else {
			id = newId(ctx, f.id)
			const { id: _i, index: _x, ...rest } = structuredClone(s)
			ed.createShape({ ...rest, id, isLocked: false, meta: { ...s.meta, createdBy: ctx.agent } })
			if (s.type === "arrow") notes.push("the copy is not bound to the shapes the original connects")
		}
		if (f.text !== undefined) { const x = ed.getShape(id); if ("richText" in x.props) ed.updateShape({ id, type: x.type, props: { richText: toRichText(f.text) } }); else if (x.type === "frame") ed.updateShape({ id, type: "frame", props: { name: f.text } }) }
		if (ed.getShape(id).isLocked) ed.updateShape({ id, type: ed.getShape(id).type, isLocked: false })
		moveTo(id, f.at); leaveFrameIfOutside(id)
		ctx.created.push(id); ctx.made.push(id)
		return { id, from: src, bounds: box(bounds(id)), ...(notes.length ? { adjusted: notes.join("; ") } : {}), ...warn(overlapWarnings(ctx, id)) }
	}
	const OPS = { add: opAdd, place: opPlace, label: opLabel, connect: opConnect, rename: opRename, restyle: opRestyle, resize: opResize, remove: opRemove, untangle: opUntangle, path: opPath, duplicate: opDuplicate }

	// The selection of the most recently active other person on the board (not this headless editor).
	function humanSelection(pageId) {
		const me = ed.user.getId()
		const ps = ed.store.query.records("instance_presence").get().filter((p) => p.userId !== me && !String(p.userId).startsWith("agent"))
		ps.sort((a, b) => (b.lastActivityTimestamp ?? 0) - (a.lastActivityTimestamp ?? 0))
		const p = ps[0]
		if (!p) return { selection: null }
		return { selection: p.currentPageId === pageId ? p.selectedShapeIds : [], selectionBy: `${p.userName || "the most recently active person"}${p.currentPageId === pageId ? "" : " (on another page)"}` }
	}

	function apply({ ops, page, created: prior, agent, allowRemoveAny }) {
		const pageId = A.pageId(page)
		if (ed.getCurrentPageId() !== pageId) ed.setCurrentPage(pageId)
		const ctx = { pageId, created: [...(prior ?? [])].filter(Boolean), made: [], agent, allowRemoveAny, ...humanSelection(pageId) }
		const results = []
		ops.forEach((f, i) => {
			const fn = OPS[f.op]
			if (!fn) { results.push({ index: i, op: f.op, ok: false, error: `unknown op "${f.op}"` }); return }
			const mark = ed.markHistoryStoppingPoint("agent op " + i), madeBefore = ctx.made.length, createdBefore = ctx.created.length
			try { results.push({ index: i, op: f.op, ok: true, ...fn(f, ctx) }) }
			catch (e) {
				ed.bailToMark(mark)   // undo whatever this op did before it failed
				ctx.made.length = madeBefore; ctx.created.length = createdBefore
				results.push({ index: i, op: f.op, ok: false, error: String(e?.message ?? e) })
			}
		})
		return { pageId, results, made: ctx.made, created: ctx.created }
	}

	window.__agentOps = { apply }
	return true
}
