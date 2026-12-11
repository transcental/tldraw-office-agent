# tldraw-office-agent

Let an AI agent read and edit boards on a [tldraw office](https://office.tldraw.com) team server **without any app or window open**, as an MCP server.

tldraw office's own agent route works through the desktop app, so an agent can only touch what a person has open on their machine (tldraw.com's MCP has the same limit: the board must be open in your browser tab). A tldraw office server also speaks tldraw's live-sync protocol over a websocket, which needs no window, and serves its full web editor. This project builds on both, and aims to offer the same tools as tldraw.com's MCP:

| File | What it is | Where it runs |
| --- | --- | --- |
| `auth.mjs` | A sign-in module for the server: keeps your Tailscale sign-in working and adds a bearer-token door for agents | inside the server (its data folder) |
| `lib.mjs` | A headless sync client: joins a board with the token and gives you the records | wherever the MCP server runs |
| `engine.mjs`, `pagelib.mjs`, `ops.mjs` | A headless Chromium running the server's own web editor, and the code that runs inside it (`ops.mjs` is `apply_ops`) | wherever the MCP server runs |
| `comments.mjs`, `images.mjs` | Comments and images, through the sync client | wherever the MCP server runs |
| `mcp.mjs` | The stdio MCP server | next to the server, launched over ssh or locally |
| `cli.mjs` | The same tools from a shell (for sessions that did not load the MCP server) | next to `mcp.mjs` |
| `put-records.mjs` | Add exact records (shapes with their ids and props, their bindings and images) from a `.tldr` file to a board, additive only | next to `mcp.mjs` |

> **Unofficial.** Not affiliated with or endorsed by tldraw. tldraw office is closed source and its server and the tldraw packages this uses have their own licences; check them for your use. This was built against server **1.26.0** (tldraw `5.7.0-next.ce65b26bfd08`).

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
- `apply_ops`: edit a board with a batch of ops, the same op language as tldraw.com's MCP (below).
- `get_user_state`: a person's page, selection, viewport (page coordinates) and cursor; without `userId`, the most recently active person.

Comments and images (sync client, no browser):

- `read_page_comments`: open threads on a page, most recently active first, 20 at a time (`cursor`, `includeResolved`), with anchor, author and comments; mentions as `@[name](id)`.
- `write_comment`: reply (`threadId`), or start a thread on a shape (`shapeId`) or at a point (`x`, `y`, `page`). Shown on the board as "<agentName> (agent)". Mention people as `@[name](id)` with ids from `get_board_info`.
- `add_image`: a PNG, JPEG, GIF or WebP (10 MB max) from an https `url` (fetched by the server; private and local addresses are refused) or from base64 `data`; optional `x`, `y`, `w`, `altText`, `page`. Uploaded to the server's own asset store, so the board does not depend on the url.

### apply_ops

`apply_ops` takes `board`, `ops` (1 to 1000, run in order), and optionally `page`, `runId` and `batchKey`. Each op reports its own result (where shapes went, what was adjusted, warnings); a failing op is undone and the rest still run. +y is down.

| op | does |
| --- | --- |
| `add` | a new `label` (text), `note`, `box`, `ellipse` or `shape` (any `geo`) with `text`, at `at` or relative to a `target` (`relation`: above, below, left_of, right_of, inside, centered_on; `gap`; `align`). A box sizes to its text unless given `w`/`h`. |
| `place` | move a `subject` and/or change its `w`, `h`, `text`, style |
| `label` | a text label on a shape or `{point}`, optional `arrow`, `side` |
| `connect` | an arrow bound to two shapes (or points), optional `text`; reusing an arrow's `id` replaces it |
| `rename` | new text, `fit`: `widen` or `shrink_text` |
| `restyle` | style fields on `targets`, or copy them `like` another shape |
| `resize` | `w`/`h` or `scale`, `anchor` top-left or center |
| `remove` | delete `targets` (only shapes this agent made, unless `allowRemoveAny`) |
| `untangle` | spread overlapping `targets`; `keepNear` shapes stay put; `maxDistance` |
| `path` | a polyline or `smooth` curve through page `points`; `closed` makes it fillable |
| `duplicate` | copy a `subject` to `at` |

Style fields: `color`, `fill`, `dash`, `size`, `font`, `textAlign`, `verticalAlign`. A shape added next to a `target` of its own kind takes the target's style unless given. Shapes are referred to by id, `{text}`, `{description}` (e.g. "blue box deploy"), `{selected: true}` (the selection of the most recently active person on the board) or `{created: "last" | index | "all"}` (shapes made under the same `runId`). A `{text}` or `{description}` that fits several shapes is an error that lists them. A `batchKey` makes a batch run at most once: sending it again returns the first result.

### Differences from tldraw.com's MCP

- Nobody needs the board open. `page` defaults to the first page, and `{selected: true}` / `get_user_state` without `userId` use the most recently active person on the board, since there is no "user you act for".
- `board` instead of `boardId`; boards must be allowlisted (or created by the agent).
- `remove` (and replacing an arrow by id) only touches shapes the agent made, unless `allowRemoveAny` is set.
- No `create_image_upload`: the MCP client usually reaches this server over ssh, so there is no upload URL it could use. Send the file as base64 `data` to `add_image` instead.
- No `search_boards` (use `list_boards`), `list_workspaces` (one server is one workspace) or `send_feedback` (this is not tldraw's server).

## Sign-in: Google for people, a token for agents

`auth.mjs` (with `google-signin.mjs` next to it in the server's data folder) signs people in with Google (OpenID Connect, authorization code with PKCE, state bound to a cookie, nonce, ID token checked against Google's keys, verified email required) and admits only emails in `allow.json` (`{"allow": ["you@example.com"]}`, read on every request). Users are `google:<email>`; put that id in `auth.admins` for admins. Create a Google OAuth web client with the redirect URI `<origin>/auth/callback` and put `{"clientId", "clientSecret"}` in `google.json` (mode 600). Paths are set at the top of `auth.mjs`.

Two other doors stay for things that can't do a browser sign-in: the agent's bearer token, and Tailscale identity headers from loopback (behind `tailscale serve`) for logins on the allow list, which sign in as the same `google:<email>` user. Requests that arrive through Cloudflare (any `cf-*` header) only get the Google sign-in, so the token and Tailscale headers can't be used from the internet. `node test/google-signin-test.mjs` runs an offline test of the flow (forged, replayed and mismatched cases included).

## Safety model

- **Allowlist.** Only boards named in `config.json` can be read or edited. There is no default.
- **Delete rule.** An agent can only delete what it made itself (`meta.createdBy`), in `delete_shapes` and in `apply_ops` (`remove`, and replacing an arrow by id). Set `allowRemoveAny: true` to allow removing anything, as tldraw.com's MCP does.
- **Image urls.** `add_image` fetches only https urls, refuses any that resolve to private, loopback, link-local, carrier-grade NAT (which includes Tailscale) or multicast addresses (checked on the connection itself, and on each redirect), and caps the size at 10 MB. SVG is refused.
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

A Claude Code (or other) session only loads MCP servers when it starts, so a session that was already running when you registered this one will not have the tools. Such an agent (or any script) can use the same tools from a shell with `cli.mjs`, which runs `mcp.mjs` and calls the tools through a real MCP client:

```sh
node cli.mjs --list                                    # tools and descriptions
node cli.mjs read_board '{"board":"<id>","limit":1}'   # one call; args may also come on stdin
node cli.mjs batch < calls.json                        # [["tool",{args}],...] in one session (the browser starts once)
ssh your-server 'cd /path/to/tldraw-office-agent && node cli.mjs apply_ops' < args.json
```

Output is JSON (`isError`, `text`, `images` as base64 PNG), one object per call; the exit code is 1 if any call failed.

To merge content from another board exactly (same ids, props, freehand strokes), which the editing tools cannot do because they make new shapes, use `put-records.mjs` with a `.tldr` file on stdin. It migrates the records to the server's schema, adds the chosen shapes with the bindings between them and the images they use (moving inline `data:` images into the server's asset store), refuses any id the board already has (or `--skip-existing`), keeps original indices unless they clash, validates everything before writing, and reads back afterwards. Start with `--dry-run`:

```sh
node put-records.mjs <board> --ids shape:a,shape:b --dry-run < other.tldr
node put-records.mjs <board> --ids-file ids.txt < other.tldr        # or --all
```

### 4. Test it (on a throwaway board)

Import or create a scratch board, then:

```sh
node test/mcp-test.mjs <scratch-board-id> <any-other-board-id>
```

It exercises every tool on the scratch board (about 70 checks, a minute or so): shapes, `apply_ops` (every op, refs, `runId`, `batchKey`, refusals), presence (it joins as a pretend person with a selection), comments, images (one check fetches an image from Wikimedia; set `OFFLINE=1` to skip it), and it creates, renames and deletes one more board. It never writes to the other board, and it leaves its shapes, comments and images on the scratch board, so delete that board afterwards.

## Browser (for the editor-based tools)

The server serves its full web editor, and `window.editor` is the real tldraw `Editor`. `engine.mjs` starts a headless Chromium (Playwright), signs in with the agent token, opens the board page, and runs code against that editor. It starts on demand, keeps one page per board, runs one call at a time, and closes after `browser.idleSeconds` (default 90) without use. **Memory:** about 600 to 650 MB (all Chromium processes) while open; on a 2 GB machine keep the idle time short. The browser shows on boards as a user named after `agentName` (with one fixed id, so it does not add a new user to the server each time it starts).

```sh
npm install                        # includes playwright-core
npx playwright-core install chromium
```

If Chromium's system libraries are missing and you have no root, fetch the `.deb`s as a normal user and unpack them (no sudo): `apt-get download libatk1.0-0t64 libatspi2.0-0t64 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libxkbcommon0 libxrender1 libxi6`, `dpkg -x` each into a folder, and set `"browser": { "libraryPath": "<folder>/usr/lib/aarch64-linux-gnu" }` in `config.json` (check with `ldd` on the headless shell until nothing is "not found"). On Debian with root, `npx playwright-core install-deps chromium` does it.

## Things that bit me

- The sync adapter in `@tldraw/sync-core` expects a browser: it needs stand-ins for `window`, `document`, `requestAnimationFrame` and `window.devicePixelRatio`, and builds sockets from the global `WebSocket` (see `lib.mjs`).
- The schema must include `commentSchemaRecords` from `@tldraw/tlschema`; the server has the comment record types and answers `CLIENT_TOO_OLD` without them.
- New shapes need a valid fractional index (`getIndexAbove` from `@tldraw/utils`) and every prop.
- Removing shapes with a raw store edit does not remove their bindings (the editor does that for you); remove them yourself, or an arrow later made with the same id picks the old binding up.
- `ws` in Node can deliver buffered messages after `close()`; the sync adapter asserts that never happens. Drop the message handler when closing (see `lib.mjs`).
- `TLSyncClient` only sends presence when given a `presenceMode` signal set to `"full"`.
- A geo shape's `growY` is only recomputed when its text, font or size changes, not its width: after resizing, recompute it (see `regrow` in `ops.mjs`).
- The web editor (in the headless browser) stores its user in `localStorage` (`tldraw:userPreferences`); a fresh profile makes a new user on the server every launch.
- Playwright has no `browser.process()`; if you need to be sure Chromium dies with your process, walk the child tree (see `engine.mjs`). Also, `pkill -f <pattern>` run over ssh matches the ssh shell's own command line.
- A `.tldraw` file's `documents.state` column is a BLOB holding JSON bytes. Storing text makes the server throw on load (relevant if you build files yourself).

## Config

`config.json` (or the env var in brackets): `url` (`OFFICE_URL`, default `http://127.0.0.1:3333`), `tokenFile` (`OFFICE_AGENT_TOKEN_FILE`), `boards` (`OFFICE_AGENT_BOARDS`, comma separated), `agentName` (`OFFICE_AGENT_NAME`, default `office-agent`; the `createdBy` marker, the default comment author name and the browser's user name), `allowRemoveAny` (`OFFICE_AGENT_ALLOW_REMOVE_ANY`, default false), `browser.libraryPath`, `browser.idleSeconds`. The agent keeps `created-boards.json` and `ops-state.json` (apply_ops runs and batches, kept a week) next to the code, or in `stateDir` (`OFFICE_AGENT_STATE_DIR`); the test uses a temporary one so it never touches a live agent's. Only one headless browser runs per machine at a time (a lock file in the temp folder); a second process waits up to `browser.waitSeconds` (180). `OFFICE_AGENT_CONFIG` points at a different config file.

## Licence

MIT for this project's code. See `LICENSE`.
