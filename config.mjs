// Settings come from config.json next to this file (or the file named by OFFICE_AGENT_CONFIG), and can be
// overridden by environment variables. There is deliberately no default board: you must name the boards an
// agent may touch.
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const expand = (p) => p.replace(/^~(?=\/|$)/, homedir())

export function loadConfig() {
	const path = process.env.OFFICE_AGENT_CONFIG ?? join(here, "config.json")
	const file = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {}
	const stateDir = expand(process.env.OFFICE_AGENT_STATE_DIR ?? file.stateDir ?? here)   // where the two files below live
	const cfg = {
		url: process.env.OFFICE_URL ?? file.url ?? "http://127.0.0.1:3333",
		tokenFile: expand(process.env.OFFICE_AGENT_TOKEN_FILE ?? file.tokenFile ?? "~/.config/office-agent/token"),
		boards: (process.env.OFFICE_AGENT_BOARDS ? process.env.OFFICE_AGENT_BOARDS.split(",") : (file.boards ?? [])).map((s) => s.trim()).filter(Boolean),
		agentName: process.env.OFFICE_AGENT_NAME ?? file.agentName ?? "office-agent",
		// Headless browser (for the tools that need the real editor): libraryPath is only needed when Chromium's system
		// libraries are not installed system-wide; idleSeconds closes the browser after that long without use.
		browser: { libraryPath: file.browser?.libraryPath, idleSeconds: file.browser?.idleSeconds ?? 90 },
		createdFile: join(stateDir, "created-boards.json"),   // boards this agent created: allowed without listing them in config
		stateFile: join(stateDir, "ops-state.json"),          // apply_ops runIds and batchKeys, so they survive restarts
		// apply_ops `remove` (and replacing an arrow by id) only touches shapes this agent made, unless this is true.
		allowRemoveAny: (process.env.OFFICE_AGENT_ALLOW_REMOVE_ANY ?? String(file.allowRemoveAny ?? false)) === "true",
	}
	if (!cfg.boards.length) throw new Error('No boards allowed: set "boards" in config.json or OFFICE_AGENT_BOARDS (comma-separated board ids).')
	cfg.token = readFileSync(cfg.tokenFile, "utf8").trim()
	return cfg
}
