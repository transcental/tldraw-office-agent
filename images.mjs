// add_image without a browser: fetch or decode the image, upload it to the server's asset store the way the web
// editor does (PUT /api/boards/:id/assets/:sha256, then src "asset:<sha256>"), and add asset + image records.
import { createHash } from "node:crypto"
import { lookup as dnsLookup } from "node:dns"
import { request } from "node:https"
import { BlockList, isIP } from "node:net"
import { networkInterfaces } from "node:os"
import { httpFetch, openBoard, pagesOf, shapes, confirm } from "./lib.mjs"
const { getIndexAbove } = await import("@tldraw/utils")

export const MAX_BYTES = 10 * 1024 * 1024
const MAX_NATURAL_W = 1000

// Addresses an https url must not resolve to: this runs next to the server, so a url must not reach the server
// itself, the local network or the tailnet.
const blocked = new BlockList()
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3]]) blocked.addSubnet(net, bits, "ipv4")
for (const [net, bits] of [["::", 96], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8], ["64:ff9b::", 96], ["2001:db8::", 32]]) blocked.addSubnet(net, bits, "ipv6")
// and this machine's own addresses, public ones included
for (const list of Object.values(networkInterfaces())) for (const a of list ?? []) blocked.addAddress(a.address.replace(/%.*$/, ""), a.family === "IPv6" || a.family === 6 ? "ipv6" : "ipv4")
function isBlocked(addr) {
	const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(addr)
	if (m) return blocked.check(m[1], "ipv4")
	return blocked.check(addr, isIP(addr) === 6 ? "ipv6" : "ipv4")
}
// A dns lookup that refuses private addresses, used for the connection itself (so a second lookup cannot differ).
function safeLookup(host, opts, cb) {
	dnsLookup(host, { ...opts, all: true }, (err, list) => {
		if (err) return cb(err)
		if (!list?.length) return cb(Object.assign(new Error(`${host} has no address`), { code: "ENOTFOUND" }))
		const bad = list.find((a) => isBlocked(a.address))
		if (bad) return cb(Object.assign(new Error(`refusing ${host}: it resolves to a private or local address (${bad.address})`), { code: "EBLOCKED" }))
		if (opts?.all) cb(null, list); else cb(null, list[0].address, list[0].family)
	})
}

function getOnce(url) {
	return new Promise((resolve, reject) => {
		const req = request(url, { method: "GET", lookup: safeLookup, timeout: 20000, headers: { "user-agent": "tldraw-office-agent", accept: "image/*" } }, (res) => {
			if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
				res.resume()
				try { return resolve({ redirect: new URL(res.headers.location, url).toString() }) } catch { return reject(new Error("the url redirected to an invalid address")) }
			}
			if (res.statusCode !== 200) { res.resume(); return reject(new Error(`the url answered ${res.statusCode}`)) }
			if (Number(res.headers["content-length"] ?? 0) > MAX_BYTES) { res.destroy(); return reject(new Error("the image is larger than 10 MB")) }
			const chunks = []; let n = 0
			res.on("data", (c) => { n += c.length; if (n > MAX_BYTES) { res.destroy(); reject(new Error("the image is larger than 10 MB")) } else chunks.push(c) })
			res.on("end", () => resolve({ bytes: Buffer.concat(chunks) }))
			res.on("error", reject)
		})
		req.on("timeout", () => req.destroy(new Error("the url took too long to answer")))
		const deadline = setTimeout(() => req.destroy(new Error("the download took longer than 60 s")), 60000)   // the timeout above is only for silence
		req.on("close", () => clearTimeout(deadline))
		req.on("error", reject)
		req.end()
	})
}
export async function fetchImage(url) {
	for (let hops = 0; hops < 4; hops++) {
		const u = new URL(url)
		if (u.protocol !== "https:") throw new Error("only https urls are fetched")
		if (u.username || u.password) throw new Error("urls with credentials are not fetched")
		const literal = u.hostname.replace(/^\[|\]$/g, "")   // an address in the url itself never goes through the dns lookup
		if (isIP(literal) && isBlocked(literal)) throw new Error(`refusing ${u.hostname}: a private or local address`)
		const r = await getOnce(u.toString())
		if (!r.redirect) return r.bytes
		url = r.redirect
	}
	throw new Error("too many redirects")
}

// Type and natural size from the file's own header. Only the formats tldraw.com's MCP takes (no SVG: it can carry script).
export function sniff(buf) {
	const be32 = (o) => buf.readUInt32BE(o), le16 = (o) => buf.readUInt16LE(o), le24 = (o) => buf[o] | (buf[o + 1] << 8) | (buf[o + 2] << 16)
	if (buf.length > 24 && buf.toString("latin1", 1, 4) === "PNG") return { mimeType: "image/png", w: be32(16), h: be32(20), isAnimated: buf.includes("acTL") && buf.indexOf("acTL") < buf.indexOf("IDAT") }
	if (buf.length > 10 && buf.toString("latin1", 0, 3) === "GIF") return { mimeType: "image/gif", w: le16(6), h: le16(8), isAnimated: (buf.toString("latin1").match(/\x00\x21\xF9\x04/g) ?? []).length > 1 }
	if (buf.length > 30 && buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") {
		const kind = buf.toString("latin1", 12, 16)
		if (kind === "VP8X") return { mimeType: "image/webp", w: le24(24) + 1, h: le24(27) + 1, isAnimated: !!(buf[20] & 2) }
		if (kind === "VP8L") { const b = buf.readUInt32LE(21); return { mimeType: "image/webp", w: (b & 0x3fff) + 1, h: ((b >> 14) & 0x3fff) + 1, isAnimated: false } }
		if (kind === "VP8 ") return { mimeType: "image/webp", w: le16(26) & 0x3fff, h: le16(28) & 0x3fff, isAnimated: false }
	}
	if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
		for (let o = 2; o + 9 < buf.length;) {
			if (buf[o] !== 0xff) { o++; continue }
			const marker = buf[o + 1], len = buf.readUInt16BE(o + 2)
			if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { mimeType: "image/jpeg", w: buf.readUInt16BE(o + 7), h: buf.readUInt16BE(o + 5), isAnimated: false }
			o += 2 + len
		}
	}
	return null
}

export async function addImage(boardId, { url, data, name, x, y, w, altText, page, agent }) {
	if ((url === undefined) === (data === undefined)) throw new Error("give exactly one of url (an https image) or data (the file, base64)")
	const bytes = url !== undefined ? await fetchImage(url) : Buffer.from(String(data).replace(/^data:[^,]*,/, ""), "base64")
	if (!bytes.length) throw new Error("the image is empty")
	if (bytes.length > MAX_BYTES) throw new Error("the image is larger than 10 MB")
	const info = sniff(bytes)
	if (!info || !info.w || !info.h) throw new Error("not a PNG, JPEG, GIF or WebP image")
	let fileName = name ?? "image"
	if (name === undefined && url !== undefined) try { fileName = decodeURIComponent(new URL(url).pathname.split("/").pop() || "image") } catch {}
	const sha = createHash("sha256").update(bytes).digest("hex")
	const up = await httpFetch(`/api/boards/${boardId}/assets/${sha}`, { method: "PUT", headers: { "content-type": info.mimeType }, body: bytes })
	if (!up.ok) throw new Error(`the server refused the upload (${up.status}): ${(await up.text()).slice(0, 200)}`)
	const W = w ?? Math.min(info.w, MAX_NATURAL_W), H = W * (info.h / info.w)

	const b = await openBoard(boardId)
	let out
	try {
		const { store } = b, pages = pagesOf(store)
		const pg = page === undefined ? pages[0] : pages.find((p) => p.id === page || p.id === "page:" + page) ?? pages[Number(page)]
		if (!pg) throw new Error("no such page: " + page)
		const onPage = shapes(store).filter((s) => s.parentId === pg.id)
		let px = x, py = y
		if (px === undefined || py === undefined) {
			// beside whatever is already on the page: to the right of it, level with its top
			const boxes = onPage.map((s) => ({ x: s.x, y: s.y, r: s.x + (s.props?.w ?? 0) * (s.props?.scale ?? 1), })).filter((q) => Number.isFinite(q.r))
			px = boxes.length ? Math.max(...boxes.map((q) => q.r)) + 80 : 0
			py = boxes.length ? Math.min(...onPage.map((s) => s.y)) : 0
		}
		const assetId = "asset:" + sha.slice(0, 32)
		const put = []
		if (!store.get(assetId)) put.push({ id: assetId, typeName: "asset", type: "image", props: { w: info.w, h: info.h, name: fileName.slice(0, 200), isAnimated: info.isAnimated, mimeType: info.mimeType, src: "asset:" + sha, fileSize: bytes.length }, meta: {} })
		const id = "shape:image-" + Math.random().toString(36).slice(2, 12)
		const index = getIndexAbove(onPage.map((s) => s.index).sort().pop() ?? "a1")
		put.push({ id, typeName: "shape", type: "image", x: px, y: py, rotation: 0, isLocked: false, opacity: 1, parentId: pg.id, index, meta: { createdBy: agent },
			props: { w: W, h: H, playing: true, url: "", assetId, crop: null, flipX: false, flipY: false, altText: altText ?? "" } })
		store.put(put)
		out = { id, assetId, pageId: pg.id, x: Math.round(px), y: Math.round(py), w: Math.round(W), h: Math.round(H), mimeType: info.mimeType, naturalSize: { w: info.w, h: info.h }, bytes: bytes.length }
	} finally { setTimeout(() => b.close(), 1500) }
	out.synced = await confirm(boardId, [out.id, out.assetId])
	return out
}
