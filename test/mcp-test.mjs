// End-to-end check against a THROWAWAY board (it creates, edits and deletes a box on it).
//   node test/mcp-test.mjs <throwaway-board-id> <some-other-board-id>
// The second board must NOT be allowed by your config: the test confirms it is refused.
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const [TEST, OTHER] = process.argv.slice(2)
if (!TEST || !OTHER) { console.error("usage: node test/mcp-test.mjs <throwaway-board-id> <other-board-id>"); process.exit(2) }
const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const transport = new StdioClientTransport({
	command: process.execPath, args: ["--disable-warning=ExperimentalWarning", "mcp.mjs"], cwd: root,
	env: { ...process.env, OFFICE_AGENT_BOARDS: TEST }, stderr: "inherit",
})
const c = new Client({ name: "test", version: "0" }); await c.connect(transport)
const call = async (name, args) => { const r = await c.callTool({ name, arguments: args }); return { err: !!r.isError, text: r.content[0].text } }
let failed = 0
const check = (label, ok, detail = "") => { console.log((ok ? "PASS " : "FAIL ") + label + (ok ? "" : "  " + detail)); if (!ok) failed++ }

const list = await call("list_boards", {}); check("list_boards shows only the allowed board", !list.err && list.text.includes(TEST) && !list.text.includes(OTHER), list.text)
const read = await call("read_board", { board: TEST, limit: 1 }); check("read_board returns counts", !read.err && /"total"/.test(read.text), read.text)
const made = await call("create_box", { board: TEST, x: 100, y: -400, text: "MCP made this", color: "blue" })
const id = /"id": "(shape:agent-[a-z0-9]+)"/.exec(made.text)?.[1]; check("create_box", !made.err && !!id, made.text)
check("create_box defaults to the small status-box text size", /"size": "s"/.test(made.text), made.text)
const upd = await call("update_shape", { board: TEST, shapeId: id, text: "MCP edited this", x: 140 }); check("update_shape", !upd.err && upd.text.includes("MCP edited this"), upd.text)
const big = await call("update_shape", { board: TEST, shapeId: id, size: "l", font: "sans" }); check("update_shape sets text size and font", !big.err && /"size": "l"/.test(big.text) && /"font": "sans"/.test(big.text), big.text)
const back = await call("read_board", { board: TEST, contains: "MCP edited", limit: 3 }); check("a fresh read sees the edit", back.text.includes(id), back.text)
const first = JSON.parse((await call("read_board", { board: TEST, limit: 1 })).text).shapes?.[0]?.id
const other = await call("delete_shapes", { board: TEST, shapeIds: [first] }); check("deleting a shape the agent did not make is refused", other.err, other.text)
const off = await call("read_board", { board: OTHER }); check("a board that is not allowed is refused", off.err, off.text)
const del = await call("delete_shapes", { board: TEST, shapeIds: [id] }); check("deleting its own box works", !del.err, del.text)
await c.close(); console.log(failed ? `${failed} FAILED` : "all passed"); process.exit(failed ? 1 : 0)
