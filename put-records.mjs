// Add exact records to a board: shapes with their own ids and props (freehand segments included), plus the bindings
// between them and the assets they use. For merging content from another board or a .tldr file, which the editing tools
// cannot do (they make new shapes). Additive only: an id the board already has is an error (or skipped with
// --skip-existing); nothing on the board is changed or removed. Everything is validated before anything is written.
//   node put-records.mjs <board> --ids <id,id,...> [--page <pageId>] [--dry-run] [--skip-existing] [--no-mark] < file.tldr
//   node put-records.mjs <board> --ids-file ids.txt ...      (one id per line)
//   node put-records.mjs <board> --all ...                   (every shape in the file)
// Input on stdin: a .tldr file ({ schema, records }) or { records } already in this server's schema version. Records
// are migrated from the file's schema to the server's. Shapes whose parent page is not on the board go onto --page
// (default: the board's first page). Shapes get meta.createdBy = agentName (so delete_shapes can undo them) unless
// --no-mark. Prints a JSON summary; exit code 1 on any error.
import { existsSync, readFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { cfg, openBoard, confirm, sleep, httpFetch } from "./lib.mjs"
const { getIndexAbove } = await import("@tldraw/utils")

const argv = process.argv.slice(2), board = argv[0]
const flag = (f) => argv.includes(f), opt = (f) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : undefined)
const out = (o, code) => { process.stdout.write(JSON.stringify(o, null, 1) + "\n"); process.exit(code) }
if (!board || board.startsWith("--")) out({ error: "usage: node put-records.mjs <board> (--ids a,b | --ids-file f | --all) [--page p] [--dry-run] [--skip-existing] [--no-mark] < file.tldr" }, 2)
const created = existsSync(cfg.createdFile) ? JSON.parse(readFileSync(cfg.createdFile, "utf8")) : []
if (![...cfg.boards, ...created].includes(board)) out({ error: `board ${board} is not on this server's allowlist` }, 1)

let raw = ""; for await (const c of process.stdin) raw += c
const input = JSON.parse(raw)
const sid = (x) => (x.startsWith("shape:") ? x : "shape:" + x)
const wanted = flag("--all") ? null : new Set((opt("--ids") ?? (opt("--ids-file") ? readFileSync(opt("--ids-file"), "utf8") : "")).split(/[\s,]+/).filter(Boolean).map(sid))
if (wanted && !wanted.size) out({ error: "give --ids, --ids-file or --all" }, 2)

const b = await openBoard(board)
let summary, code = 0
try {
	const { store } = b, schema = store.schema
	// bring the file's records up (or down) to the server's schema version
	let records = input.records
	if (input.schema) {
		const res = schema.migrateStoreSnapshot({ store: Object.fromEntries(records.map((r) => [r.id, r])), schema: input.schema })
		if (res.type !== "success") out({ error: "could not migrate the file to this server's schema: " + (res.reason ?? JSON.stringify(res)) }, 1)
		records = Object.values(res.value)
	}
	const byId = new Map(records.map((r) => [r.id, r]))
	const fileShapes = records.filter((r) => r.typeName === "shape")
	const missing = wanted ? [...wanted].filter((id) => !byId.has(id)) : []
	if (missing.length) out({ error: "not in the file: " + missing.join(", ") }, 1)
	let shapes = fileShapes.filter((r) => !wanted || wanted.has(r.id))
	const has = (id) => !!store.get(id)
	const existing = shapes.filter((r) => has(r.id)).map((r) => r.id)
	if (existing.length && !flag("--skip-existing")) out({ error: `additive only: the board already has ${existing.length} of these ids (pass --skip-existing to leave those out)`, existing }, 1)
	shapes = shapes.filter((r) => !has(r.id))
	const batch = new Set(shapes.map((r) => r.id))

	// parents: a page not on this board becomes the target page; a shape parent must be on the board or in the batch
	const pages = store.allRecords().filter((r) => r.typeName === "page").sort((x, y) => (x.index < y.index ? -1 : 1))
	const page = opt("--page") ?? pages[0].id
	if (!store.get(page)) out({ error: "no such page on the board: " + page }, 1)
	const problems = [], remapped = []
	shapes = shapes.map((r) => {
		if (String(r.parentId).startsWith("page:")) {
			const p = !opt("--page") && store.get(r.parentId)?.typeName === "page" ? r.parentId : page   // same page id on the board: keep it
			if (p !== r.parentId) remapped.push(r.id)
			return { ...r, parentId: p }
		}
		if (!batch.has(r.parentId) && !has(r.parentId)) problems.push(`${r.id}: its parent ${r.parentId} is neither on the board nor in this batch`)
		return r
	})
	// indices: keep the original unless a sibling already on the board uses it
	const reindexed = []
	const taken = new Map()
	for (const s of store.allRecords()) if (s.typeName === "shape") { if (!taken.has(s.parentId)) taken.set(s.parentId, new Set()); taken.get(s.parentId).add(s.index) }
	shapes.sort((x, y) => (x.index < y.index ? -1 : x.index > y.index ? 1 : 0))
	shapes = shapes.map((r) => {
		const set = taken.get(r.parentId) ?? new Set(); taken.set(r.parentId, set)
		let index = r.index
		if (set.has(index)) { index = getIndexAbove([...set].sort().pop()); reindexed.push(r.id) }
		set.add(index)
		return { ...r, index, meta: flag("--no-mark") ? r.meta : { ...r.meta, createdBy: cfg.agentName } }
	})
	// bindings between shapes that will both exist; assets the shapes use
	const willExist = (id) => batch.has(id) || has(id)
	const bindings = records.filter((r) => r.typeName === "binding" && (batch.has(r.fromId) || batch.has(r.toId)) && willExist(r.fromId) && willExist(r.toId) && !has(r.id))
	const assetIds = new Set(shapes.map((s) => s.props?.assetId).filter(Boolean))
	const assets = [...assetIds].filter((id) => !has(id)).map((id) => byId.get(id)).filter(Boolean)
	const warnings = []
	for (const id of assetIds) if (!byId.get(id) && !has(id)) warnings.push(`asset ${id} is used but is in neither the file nor the board: the image will not show`)
	for (const a of assets) if (/^https?:/.test(a.props?.src ?? "") && !String(a.props.src).startsWith(cfg.url)) warnings.push(`asset ${a.id} points at ${String(a.props.src).slice(0, 80)}: the image depends on that address staying up`)

	// images kept inline as data: urls would travel with every sync of the board: store them like the editor does
	const uploads = []
	for (const [i, a] of assets.entries()) {
		const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(a.props?.src ?? "")
		if (!m) continue
		const bytes = m[2] ? Buffer.from(m[3], "base64") : Buffer.from(decodeURIComponent(m[3]))
		const sha = createHash("sha256").update(bytes).digest("hex")
		uploads.push({ id: a.id, sha, bytes, type: m[1] ?? "application/octet-stream" })
		assets[i] = { ...a, props: { ...a.props, src: "asset:" + sha, fileSize: bytes.length } }
	}
	const all = [...assets, ...shapes, ...bindings]
	for (const r of all) { try { schema.types[r.typeName].validate(r) } catch (e) { problems.push(`${r.id}: ${String(e?.message ?? e).slice(0, 300)}`) } }
	const counts = {}; for (const s of shapes) counts[s.type] = (counts[s.type] ?? 0) + 1
	summary = { board, page, dryRun: flag("--dry-run"), shapes: shapes.length, byType: counts, bindings: bindings.length, assets: assets.length, imagesUploaded: uploads.length || undefined, skippedExisting: existing.length && flag("--skip-existing") ? existing : undefined, parentsMovedToPage: remapped.length || undefined, reindexed: reindexed.length ? reindexed : undefined, warnings: warnings.length ? warnings : undefined }
	if (problems.length) { summary.errors = problems; summary.written = false; code = 1 }
	else if (!flag("--dry-run") && all.length) {
		for (const u of uploads) {
			const r = await httpFetch(`/api/boards/${board}/assets/${u.sha}`, { method: "PUT", headers: { "content-type": u.type }, body: u.bytes })
			if (!r.ok) throw new Error(`the server refused the image for ${u.id} (${r.status})`)
		}
		store.put(all)
		await sleep(1500)
		summary.written = true
		summary.synced = await confirm(board, all.map((r) => r.id)).catch(() => false)
		if (!summary.synced) code = 1
	} else summary.written = false
} catch (e) { summary = { error: String(e?.message ?? e) }; code = 1 }
finally { b.close() }
out(summary, code)
