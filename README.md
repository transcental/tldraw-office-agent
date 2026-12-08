# tldraw-office-agent

Let an AI agent read and edit boards on a [tldraw office](https://office.tldraw.com) team server **without any app or window open**, as an MCP server.

tldraw office's own agent route works through the desktop app, so an agent can only touch what a person has open on their machine. A tldraw office server also speaks tldraw's live-sync protocol over a websocket, which needs no window. This project is three small pieces on top of that:

| File | What it is | Where it runs |
| --- | --- | --- |
| `auth.mjs` | A sign-in module for the server: keeps your Tailscale sign-in working and adds a bearer-token door for agents | inside the server (its data folder) |
| `lib.mjs` | A headless sync client: joins a board with the token and gives you the shapes as records | wherever the MCP server runs |
| `mcp.mjs` | A stdio MCP server with five tools on top of the client | next to the server, launched over ssh or locally |

> **Unofficial.** Not affiliated with or endorsed by tldraw. tldraw office is closed source and its server and the tldraw packages this uses have their own licences; check them for your use. This was built against server **1.26.0** (tldraw `5.7.0-next.ce65b26bfd08`) and is lightly tested.

## Tools

- `list_boards`: the boards this agent may use (id and name).
- `read_board`: shapes in compact form. Filter by `type` or by text (`contains`); always returns `total` and counts by type.
- `update_shape`: change `x`, `y`, `w`, `h`, label `text`, `color`, `fill`, text `size` (`s`, `m`, `l`, `xl`), `font` or `align` / `verticalAlign` of a shape. Only the fields you pass change.
- `create_box`: add a labelled rectangle, marked `meta.createdBy: <agentName>`. Text size defaults to `s`; pass `size`, `font` or `like` (a shape id to copy size and font from).
- `delete_shapes`: delete shapes **this agent created**. Anything else is refused.

Every tool takes `board` (the board id: the last part of a `/f/<id>` link, or from `list_boards`).

Tools that use the **real editor** in a headless browser (see "Browser" below), modelled on the tldraw.com MCP:

- `get_board_info`: board name, pages (id, name, shape count) and the people on the server (for mentions).
- `get_page_info`: shape clusters on a page (near each other, in a frame or group, or joined by arrows), largest first, with id, label, keywords, count and page-space bounds.
- `get_cluster_info`: every shape in one or more clusters, with page position, rotation, parent, props (plain `text` instead of rich text; arrows give page-space ends and what they are bound to) and meta. Pages through large answers with `nextCursor`.
- `get_cluster_screenshot`: a PNG of one or more clusters rendered by the editor (`size` up to 2560, light or dark).
- `get_board_users`: who is on a board now (live presence: page, selection, cursor).
- `create_board`, `rename_board`: new boards are allowed automatically (tracked in `created-boards.json`).

Planned next, to match tldraw.com's MCP: an `apply_ops` batch editor (add, place, connect, label, restyle, resize, remove, untangle, path, duplicate), comments, and images.

## Safety model

- **Allowlist.** Only boards named in `config.json` can be read or edited. There is no default.
- **Delete rule.** An agent can only delete what it made itself.
- **The token is a master key for the allowed role.** The agent signs in as a normal editor user, so the token can edit **every** board on the server at the server level; the MCP allowlist only limits this MCP server, not someone holding the token. Keep the token file private (mode 600), and keep the server reachable only by people you trust (for example tailnet-only behind `tailscale serve`).
- **Local forgery.** With the built-in Tailscale policy, any process on the server machine can send the identity header, because the server trusts loopback. That is true with or without this project.
- The client validates every record before pushing, so a malformed edit never reaches the server.

## Setup

Requires Node 22.13+ and a running tldraw office server.

### 1. Sign-in on the server

1. Make a token: `mkdir -p ~/.config/office-agent && head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > ~/.config/office-agent/token && chmod 600 ~/.config/office-agent/token`
2. Copy `auth.mjs` into the server's data folder and edit the constants at its top (token path, user id).
3. In the data folder's `office-server.json`, set `"auth": { "policy": "./auth.mjs" }` and keep your other `auth` keys (for example `admins`). Back the old file up first.
4. Restart the server. Check: with no credentials `GET /api/boards` is 401; with `Authorization: Bearer <token>` it is 200; your normal sign-in still works.

`auth.mjs` reimplements the built-in `tailscale` policy. If you use Google, Okta or another sign-in, do not use this file as is: write a `getUser` that keeps your sign-in and adds the bearer door (see [Use your own sign-in system](https://office.tldraw.com/docs/custom-signin)).

### 2. The client and MCP server

```sh
npm install
cp config.example.json config.json   # set "boards", and "url" / "tokenFile" if not the defaults
```

**Pin the tldraw packages to your server's build.** `office-server version` prints it (`tldraw 5.7.0-next.…`); set the `@tldraw/*` versions in `package.json` to match, and bump them whenever the server updates. A mismatch shows up as `CLIENT_TOO_OLD` or a sync error.

### 3. Register with your agent

Run it where it can reach the server's websocket (the same machine is simplest, over ssh):

```sh
claude mcp add --scope user office-boards -- ssh -T your-server "cd /path/to/tldraw-office-agent && exec node --disable-warning=ExperimentalWarning mcp.mjs"
# or locally: claude mcp add --scope user office-boards -- node /path/to/mcp.mjs
```

### 4. Test it (on a throwaway board)

Import or create a scratch board, then:

```sh
node test/mcp-test.mjs <scratch-board-id> <any-other-board-id>
```

It creates, edits and deletes a box on the scratch board and checks that the other board and foreign deletes are refused.

## Browser (for the editor-based tools)

The server serves its full web editor, and `window.editor` is the real tldraw `Editor`. `engine.mjs` starts a headless Chromium (Playwright), signs in with the agent token, opens the board page, and runs code against that editor. It starts on demand, keeps one page per board, runs one call at a time, and closes after `browser.idleSeconds` (default 90) without use. **Memory:** about 650 MB while open; on a 2 GB machine keep the idle time short.

```sh
npm install                        # includes playwright-core
npx playwright-core install chromium
```

If Chromium's system libraries are missing and you have no root, fetch the `.deb`s as a normal user and unpack them (no sudo): `apt-get download libatk1.0-0t64 libatspi2.0-0t64 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libxkbcommon0 libxrender1 libxi6`, `dpkg -x` each into a folder, and set `"browser": { "libraryPath": "<folder>/usr/lib/aarch64-linux-gnu" }` in `config.json` (check with `ldd` on the headless shell until nothing is "not found"). On Debian with root, `npx playwright-core install-deps chromium` does it.

## Things that bit me

- The sync adapter in `@tldraw/sync-core` expects a browser: it needs stand-ins for `window`, `document`, `requestAnimationFrame` and `window.devicePixelRatio`, and builds sockets from the global `WebSocket` (see `lib.mjs`).
- The schema must include `commentSchemaRecords` from `@tldraw/tlschema`; the server has the comment record types and answers `CLIENT_TOO_OLD` without them.
- New shapes need a valid fractional index (`getIndexAbove` from `@tldraw/utils`) and every prop: copy the props of an existing shape of the same type rather than guessing.
- Playwright has no `browser.process()`; if you need to be sure Chromium dies with your process, walk the child tree (see `engine.mjs`). Also, `pkill -f <pattern>` run over ssh matches the ssh shell's own command line.
- A `.tldraw` file's `documents.state` column is a BLOB holding JSON bytes. Storing text makes the server throw on load (relevant if you build files yourself).

## Config

`config.json` (or the env var in brackets): `url` (`OFFICE_URL`, default `http://127.0.0.1:3333`), `tokenFile` (`OFFICE_AGENT_TOKEN_FILE`), `boards` (`OFFICE_AGENT_BOARDS`, comma separated), `agentName` (`OFFICE_AGENT_NAME`, default `office-agent`; the `createdBy` marker). `OFFICE_AGENT_CONFIG` points at a different config file.

## Licence

MIT for this project's code. See `LICENSE`.
