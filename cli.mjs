// Call this server's tools from a shell, for agents whose session did not load the MCP server (a session only picks
// up MCP servers when it starts). It runs mcp.mjs and calls the tools through a real MCP client, so behaviour is
// identical.
//   node cli.mjs --list                      the tools and their descriptions
//   node cli.mjs <tool> '<json args>'        one call (args may also come on stdin)
//   node cli.mjs batch < calls.json          several calls in one session: [["tool", {args}], ...]
// Output is JSON: { isError, text, images: [{ mimeType, data (base64) }] } per call (an array for batch).
// Over ssh: ssh <server> 'cd <this folder> && node cli.mjs apply_ops' < args.json
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const [cmd, inline] = process.argv.slice(2)
if (!cmd) { console.error("usage: node cli.mjs --list | <tool> ['<json args>'] | batch < calls.json"); process.exit(2) }
const readStdin = async () => { if (process.stdin.isTTY) return ""; let s = ""; for await (const c of process.stdin) s += c; return s }

const client = new Client({ name: "office-boards-cli", version: "1" })
await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--disable-warning=ExperimentalWarning", join(here, "mcp.mjs")], cwd: here, env: process.env, stderr: "inherit" }))
const call = async (name, args) => {
	const r = await client.callTool({ name, arguments: args ?? {} })
	return { isError: !!r.isError, text: r.content.filter((x) => x.type === "text").map((x) => x.text).join("\n"), images: r.content.filter((x) => x.type === "image").map(({ mimeType, data }) => ({ mimeType, data })) }
}
let out, failed = false
try {
	if (cmd === "--list") out = (await client.listTools()).tools.map((t) => ({ name: t.name, description: t.description }))
	else if (cmd === "batch") { out = []; for (const [name, args] of JSON.parse(await readStdin())) { const r = await call(name, args); out.push({ tool: name, ...r }); failed ||= r.isError } }
	else { const raw = inline ?? (await readStdin()); out = await call(cmd, raw.trim() ? JSON.parse(raw) : {}); failed = out.isError }
} catch (e) { out = { isError: true, text: String(e?.message ?? e) }; failed = true }
process.stdout.write(JSON.stringify(out, null, 1) + "\n")
await client.close(); process.exit(failed ? 1 : 0)
