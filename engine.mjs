// A headless Chromium running the server's own web editor, so tools can use the REAL tldraw Editor
// (text measurement, bindings, export) instead of re-implementing it. Started on demand, one page per board,
// closed after a period of no use (Chromium is heavy on a small machine).
import { chromium } from "playwright-core"
import { execSync } from "node:child_process"
import { openSync, writeSync, closeSync, readFileSync, unlinkSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { loadConfig } from "./config.mjs"
import { installAgentLib } from "./pagelib.mjs"
import { installOpsLib } from "./ops.mjs"

const cfg = loadConfig()
const expand = (p) => p.replace(/^~(?=\/|$)/, homedir())
let browser = null, context = null, idleTimer = null, chain = Promise.resolve()
const pages = new Map()
// The web editor keeps its user (id, name) in localStorage and a fresh browser profile would invent a new user on
// every launch; give it one stable identity instead, so it shows on the board under the agent's name.
export const browserUserId = "agent-" + cfg.agentName.replace(/[^A-Za-z0-9_-]/g, "-")

// One headless browser per MACHINE, not per process: each MCP session and each cli.mjs call is its own process, and
// two Chromiums (about 600 MB each) do not fit beside the server on a small machine. A lock file holding the owner's
// pid makes other processes wait; a lock left by a dead process is taken over.
const LOCK = join(tmpdir(), "office-agent-browser.lock")
let haveLock = false
async function lockBrowser() {
	const t0 = Date.now()
	for (;;) {
		try { const fd = openSync(LOCK, "wx", 0o600); writeSync(fd, String(process.pid)); closeSync(fd); haveLock = true; return } catch (e) { if (e.code !== "EEXIST") throw e }
		let owner = 0; try { owner = Number(readFileSync(LOCK, "utf8")) } catch {}
		let alive = false; try { if (owner) { process.kill(owner, 0); alive = true } } catch (e) { alive = e.code === "EPERM" }
		if (!alive) { try { unlinkSync(LOCK) } catch {} continue }
		if (Date.now() - t0 > (cfg.browser?.waitSeconds ?? 180) * 1000) throw new Error("another agent on this machine is using the headless browser (only one runs at a time, to save memory); try again in a minute")
		await new Promise((r) => setTimeout(r, 1000))
	}
}
function unlockBrowser() {
	if (!haveLock) return
	haveLock = false
	try { if (Number(readFileSync(LOCK, "utf8")) === process.pid) unlinkSync(LOCK) } catch {}
}

async function ensureBrowser() {
	if (browser?.isConnected()) return
	if (!haveLock) await lockBrowser()
	const lib = cfg.browser?.libraryPath ? expand(cfg.browser.libraryPath) : null
	browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"], env: { ...process.env, ...(lib ? { LD_LIBRARY_PATH: lib + (process.env.LD_LIBRARY_PATH ? ":" + process.env.LD_LIBRARY_PATH : "") } : {}) } })
	context = await browser.newContext({ extraHTTPHeaders: { authorization: "Bearer " + cfg.token }, viewport: { width: 1600, height: 1000 }, colorScheme: "light" })
	// The token rides on every request (extraHTTPHeaders), so the page may only talk to the server itself: an image or
	// embed on a board pointing elsewhere must not receive the token, nor make this machine fetch internal addresses.
	const origin = new URL(cfg.url).origin
	await context.route((u) => u.origin !== origin, (route) => route.abort("blockedbyclient"))
	await context.addInitScript(({ id, name }) => {
		const key = "tldraw:userPreferences"
		let cur = {}; try { cur = JSON.parse(localStorage.getItem(key) ?? "{}") ?? {} } catch {}
		localStorage.setItem(key, JSON.stringify({ ...cur, editor: { ...(cur.editor ?? {}), id, name, color: "#7B66DC" } }))
	}, { id: browserUserId, name: cfg.agentName })
	pages.clear()
}

async function openPage(boardId) {
	const have = pages.get(boardId); if (have && !have.isClosed()) return have
	const page = await context.newPage()
	await page.goto(`${cfg.url}/f/${boardId}`, { waitUntil: "domcontentloaded", timeout: 60000 })
	await page.waitForFunction(() => window.editor && window.editor.getPages().length > 0, null, { timeout: 60000 })
	// wait for the synced content to settle (an empty board never gets any shapes, so also stop after a few seconds)
	const t0 = Date.now(); let last = -1, stable = 0
	while (Date.now() - t0 < 20000) {
		const n = await page.evaluate(() => window.editor.getCurrentPageShapes().length)
		stable = n === last ? stable + 1 : 0; last = n
		if (stable >= 3 && (n > 0 || Date.now() - t0 > 3000)) break
		await new Promise((r) => setTimeout(r, 400))
	}
	await page.evaluate(installAgentLib)
	await page.evaluate(installOpsLib)
	pages.set(boardId, page)
	return page
}

/** Run fn(page) on the board's editor page. Calls are serialised so memory use stays bounded. */
export function withBoardPage(boardId, fn) {
	const run = async () => {
		clearTimeout(idleTimer)
		try { await ensureBrowser(); return await fn(await openPage(boardId)) }
		finally { idleTimer = setTimeout(closeBrowser, (cfg.browser?.idleSeconds ?? 90) * 1000); idleTimer.unref?.() }
	}
	const result = chain.then(run, run); chain = result.catch(() => {}); return result
}
export async function closeBrowser() { try { await browser?.close() } catch {} browser = null; context = null; pages.clear(); unlockBrowser() }

// Never leave Chromium behind: kill it when this process exits, is signalled, or its parent (the MCP client) goes away.
// (Playwright has no browser.process(), so find Chromium by walking this process's children.)
const descendants = (pid) => { const out = []; try { for (const k of execSync(`pgrep -P ${pid}`, { encoding: "utf8" }).split(/\s+/).filter(Boolean).map(Number)) out.push(...descendants(k), k) } catch {} return out }
const killNow = () => { for (const pid of descendants(process.pid)) { try { process.kill(pid, "SIGKILL") } catch {} } unlockBrowser() }
process.on("exit", killNow)
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => { killNow(); process.exit(0) })
process.stdin.on("close", () => { killNow(); process.exit(0) })
process.stdin.on("end", () => { killNow(); process.exit(0) })
