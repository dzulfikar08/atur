# The terminal bridge

`atur-bridge` (`apps/bridge`) is a small daemon that runs on the machine where your coding agents work. It lets the Atur web app and the phone app show your agents' terminal panes live, type into them, and push a notification when an agent finishes or needs you.

```
Atur Cloud (customers):
phone / browser -> Atur Worker (auth, audit) -> BridgeRelay Durable Object <== wss (the bridge dials out) == atur-bridge -> herdr, tmux or Atur Terminal

Self-host / tunnel:
phone / browser -> Atur Worker (auth, audit) -> tunnel -> atur-bridge (127.0.0.1:7601) -> herdr, tmux or Atur Terminal
                                                     atur-bridge -> POST /api/bridge/agent-events -> Worker -> push
```

The bridge binds `127.0.0.1` only. It drives one terminal multiplexer, called the backend:

- **tmux**: works with any agent running in a tmux pane (Claude Code, Codex, omp, anything else). No extra software.
- **herdr**: herdr (a terminal multiplexer for agents) detects agents and their state by itself.
- **Atur Terminal**: a fork of [Muxy 2](https://muxy.app) (a desktop terminal multiplexer, macOS and Linux; CLI `atur-term`, server `atur-term-server`) detects agents and their state by itself; the bridge keeps one connection to its server socket and speaks its native protocol (Muxy 2.2 protocol). A not-yet-upgraded Muxy 2.2+ server is still found and driven (see `ATUR_TERM_DIR`); `muxy` stays an accepted alias of the backend name.

## Connect a machine to Atur Cloud

Needs an Atur plan (Solo or Team) and tmux, herdr or Atur Terminal on the machine. No tunnel, no open port, no Bun: the bridge is a single binary that dials out to `app.diatur.com`.

1. In [app.diatur.com](https://app.diatur.com), open the **Machines** page and create a machine. Copy its install command. The token (`atb_...`) is shown once.
2. Run it on the machine whose terminals you want to reach:

   ```bash
   curl -fsSL https://diatur.com/install-bridge.sh | sh -s -- atb_xxxxxxxx
   ```

3. Done. The machine turns **online** on the Machines page, and its tmux panes show up in the app. Every pane on the machine is listed and can be attached by you: for Cloud machines ownership of the machine is the only access check, and workspace bindings (which are paths on the owner's own machine) do not apply. Several machines can share one account: panes are prefixed with the machine, and each machine has its own token. Images pasted from the phone are limited to 10 MiB over the relay.

The installer:

- picks the binary for your OS and CPU (Linux or macOS, x64 or arm64) from the newest `bridge-v*` [GitHub Release](https://github.com/dzulfikar08/atur/releases), checks it against `SHA256SUMS` and installs `~/.local/bin/atur-bridge`;
- runs `atur-bridge connect <token>`, which saves `ATUR_CONNECT_TOKEN` in `~/.config/atur/bridge.env` (mode 600, other keys in the file are kept);
- writes the agent hook scripts to `~/.config/atur/hooks` (see [Agent state with tmux](#agent-state-with-tmux));
- installs and starts a service that restarts on failure: a systemd user unit `atur-bridge.service` on Linux (it runs `loginctl enable-linger` so it survives logout), a launchd agent `com.diatur.atur-bridge` on macOS (log: `~/Library/Logs/atur-bridge.log`).

Re-running it updates the binary and restarts the service; your settings stay. It refuses to run as root (the bridge must run as the user who owns the tmux server); set `ATUR_INSTALL_FORCE_ROOT=1` to override. `ATUR_INSTALL_DRY_RUN=1` prints what it would do and changes nothing. `ATUR_BRIDGE_VERSION=bridge-v0.1.0` pins a release.

The bridge keeps one outbound WebSocket to `wss://app.diatur.com/api/bridge/connect`, authenticated with the machine token, and the cloud sends pane listing, attach/observe sockets and pasted images through it. Agent push events travel over the same socket (nothing is POSTed). If the connection drops it reconnects with a 1 to 30 second backoff. A revoked or wrong token (close 4401) stops it with a clear log line; an account without a plan (4402) is retried every 10 minutes.

```bash
atur-bridge                  # run in the foreground (the service does this)
atur-bridge connect atb_...  # save or replace the machine token
atur-bridge hooks [dir]      # write the agent hook scripts (default ~/.config/atur/hooks)
atur-bridge --version
journalctl --user -u atur-bridge -f    # Linux logs; the line to look for is "relay: connected"
```

Revoke a machine on the Machines page and its token stops working at once. The loopback server (`127.0.0.1:7601`) is still protected by a token: when `BRIDGE_TOKEN` is unset the bridge generates a random one at startup, so nothing on the machine can talk to it without that secret.

### Building the binaries

`apps/bridge/scripts/build-binaries.sh` runs `bun build --compile` for `linux-x64`, `linux-arm64`, `darwin-x64` and `darwin-arm64` (cross-compiled from any machine, needs network the first time) and writes `apps/bridge/dist/atur-bridge-<os>-<arch>` plus `dist/SHA256SUMS`. Pass target names to build only some. The binary embeds the hook scripts (they are not separate files in a release): `atur-bridge hooks` writes them out.

To release: bump `version` in `apps/bridge/package.json`, then `git tag bridge-vX.Y.Z && git push origin bridge-vX.Y.Z`. `.github/workflows/release-bridge.yml` checks the tag against the version, runs the tests, builds the four binaries and attaches them with `SHA256SUMS` to a Release named after the tag.

## Self-host: run it yourself behind a tunnel

This is the path for your own Worker (`HERDR_BRIDGE_URL` / `HERDR_BRIDGE_TOKEN`, see [Reaching the bridge from the Worker](#reaching-the-bridge-from-the-worker)). It keeps working unchanged: without `ATUR_CONNECT_TOKEN` the bridge does not dial out, and it POSTs agent events to `ATUR_URL` as before.

## Requirements

- [Bun](https://bun.sh) 1.2 or newer.
- tmux 3.1 or newer (for the tmux backend), herdr, or Atur Terminal (or Muxy 2.2 or newer).
- Git, only for worktree-aware pane binding.

## Install and run

```bash
git clone https://github.com/dzulfikar08/atur.git
cd atur/apps/bridge
bun install
BRIDGE_TOKEN=$(openssl rand -hex 24) bun run src/main.ts
```

It prints `terminal backend: tmux` (or `herdr`, `atur-terminal`) and `atur-bridge listening on 127.0.0.1:7601`. Check it:

```bash
curl -s -H "x-bridge-token: $BRIDGE_TOKEN" http://127.0.0.1:7601/panes
```

Start your agents inside tmux (`tmux new -s work`, then `claude` or `codex`) and they show up in that list.

On the self-host path, a pane only appears in the app when its working directory is inside a checkout bound to an Atur workspace (`set_workspace_link` / the workspace link settings, `local_path`). Git worktrees resolve to their main repository, so crew worktrees inherit the binding. Panes in other directories stay invisible.

### Environment

| Variable               | Default                      | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `BRIDGE_PORT`          | `7601`                       | Local port (always bound on `127.0.0.1`).                                                                                                                                                                                                                                                                                                                                                                                |
| `BRIDGE_TOKEN`         | random per run               | Shared secret. Clients must send it as `x-bridge-token`. Unset: a random one is generated at startup, so the loopback server is never open. For the tunnel setup also the key for push events: **no token, no notifications.** Must equal the Worker's `HERDR_BRIDGE_TOKEN`.                                                                                                                                             |
| `ATUR_CONNECT_TOKEN`   | empty                        | Machine token (`atb_...`) from the Machines page. Set: the bridge dials out to Atur Cloud (see above) and sends agent events over that socket. `atur-bridge connect <token>` writes it to `~/.config/atur/bridge.env`.                                                                                                                                                                                                   |
| `ATUR_BRIDGE_ENV`      | `~/.config/atur/bridge.env`  | Settings file. On a foreground run the bridge reads it for every variable not already in the environment.                                                                                                                                                                                                                                                                                                                |
| `BRIDGE_BACKEND`       | auto                         | `herdr`, `tmux`, `atur-terminal` (alias `muxy`) or `auto`. Auto picks herdr when its socket exists, then Atur Terminal when its server socket exists (the old Muxy socket counts as a fallback, Atur Terminal first), otherwise tmux when the `tmux` binary is on `PATH`. Pin it in a service, so a herdr or Atur Terminal that is slow to start never flips you to tmux.                                                |
| `HERDR_SOCKET`         | `~/.config/herdr/herdr.sock` | herdr socket path.                                                                                                                                                                                                                                                                                                                                                                                                       |
| `TMUX_SOCKET`          | tmux default server          | Socket of the tmux server to drive. A value containing `/` is a path (`tmux -S`), a bare name is a socket name (`tmux -L`).                                                                                                                                                                                                                                                                                              |
| `ATUR_TERM_DIR`        | Atur Terminal's data dir     | Profile to drive: the bridge connects to its `server.sock`. Default: `~/Library/Application Support/Atur Terminal` on macOS, `$XDG_STATE_HOME/atur-terminal` (or `~/.local/state/atur-terminal`) on Linux. When unset and no socket exists there, the old Muxy directory (`MUXY_DIR`, else `~/Library/Application Support/Muxy 2` / `$XDG_STATE_HOME/muxy`) is tried. Setting it pins the instance: no fallback to Muxy. |
| `ATUR_TERM_BIN`        | `atur-term` on `PATH`        | The `atur-term` CLI, run only to start a server when a workspace is created and none runs (`atur-term server start`). Falls back to the binary inside `/Applications/Atur Terminal.app`, then to the old `MUXY_BIN` / `muxy` / `/Applications/Muxy.app`. Everything else goes over the socket.                                                                                                                           |
| `MUXY_DIR`, `MUXY_BIN` | (old names)                  | Still honoured for a not-yet-upgraded Muxy build, as the fallback described above.                                                                                                                                                                                                                                                                                                                                       |
| `ATUR_URL`             | `https://app.diatur.com`     | Atur server: the relay endpoint (`/api/bridge/connect`) and the target of agent events. Set it to your own server when self-hosting.                                                                                                                                                                                                                                                                                     |
| `AGENT_POLL_MS`        | `2000`                       | How often the bridge looks at agent states for push events.                                                                                                                                                                                                                                                                                                                                                              |
| `ATUR_PASTE_DIR`       | `~/.cache/atur/pastes`       | Where images pasted from the phone are saved before their path goes into the prompt.                                                                                                                                                                                                                                                                                                                                     |

Desktop sharing (`/screen`) has its own `SCREEN_*` options, see [DEPLOY.md](DEPLOY.md#6-screen-desktop-sharing) and the next section.

### Screen mirror: speed and the direct path

Three things make the mirror fast, all off the Cloudflare hop or tuned for it.

**GPU H.264 (`SCREEN_VNC_GPU`, `SCREEN_VNC_FPS`).** wayvnc starts with `-g` (VAAPI H.264) and `-f 60`. noVNC offers H.264 whenever the browser or WebView passes the WebCodecs probe and decodes it with `VideoDecoder`; otherwise it keeps using Tight/ZRLE. A full frame of real desktop content is about 70 KB instead of 420 KB. Set `SCREEN_VNC_GPU=0` to turn `-g` off, `SCREEN_VNC_FPS=30` to lower the cap. If wayvnc will not start with `-g` (no VAAPI, no render node) the bridge logs one warning, starts it without `-g` and keeps doing so until restarted. A `-g` wayvnc that dies while serving has the same effect on its next start.

**Backpressure (`SCREEN_QUEUE_BYTES`, default 256 KiB).** Each viewer has a cap on bytes queued toward its WebSocket. Past it the bridge stops reading wayvnc for that viewer only, and resumes when the socket drains. Bytes are never dropped: an RFB stream cannot lose data in the middle of a message. Pausing reads fills wayvnc's socket for that client, and neatvnc then holds back updates and sends only the latest damage once the client catches up, so a slow link turns into skipped frames instead of a queue of stale ones. The cap covers the bridge's own queue; the kernel and `cloudflared` buffers behind it are outside the bridge's control, which is another reason the direct path helps. Each viewer's close line in the journal shows `stalls=N`, the number of times its reads were paused.

**Direct path (`BRIDGE_LISTEN`).** The Cloudflare tunnel adds 70 to 230 ms of round trip and caps one stream near 5 Mbps. With `BRIDGE_LISTEN` the bridge also listens on a tailnet address and clients that can reach it skip Cloudflare entirely.

| Variable             | Default           | Meaning                                                                                                                                                                                                                              |
| -------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `BRIDGE_LISTEN`      | unset (no direct) | Comma-separated `host[:port]` extra addresses for the direct screen listener (port defaults to `BRIDGE_PORT + 1`). `tailscale` stands for `tailscale ip -4`. Wildcard addresses (`0.0.0.0`, `::`) are refused. Needs `BRIDGE_TOKEN`. |
| `BRIDGE_TLS_CERT`    | unset             | PEM certificate for the direct listener, with `BRIDGE_TLS_KEY`. Browsers and the native WebView only open `wss://` from an https page, so get a certificate with `tailscale cert <machine>.<tailnet>.ts.net`.                        |
| `BRIDGE_DIRECT_URL`  | derived           | The base URL clients dial, e.g. `wss://box.tail1234.ts.net:7602`. Derived from the first listener (`ws://` or `wss://`) when unset; set it when you use TLS, because the certificate names the MagicDNS host, not the IP.            |
| `SCREEN_VNC_GPU`     | `1`               | `0`/`false` drops wayvnc's `-g`.                                                                                                                                                                                                     |
| `SCREEN_VNC_FPS`     | `60`              | wayvnc's frame-rate cap (`-f`).                                                                                                                                                                                                      |
| `SCREEN_QUEUE_BYTES` | `262144`          | Per-viewer send queue cap.                                                                                                                                                                                                           |

The direct listener answers one thing, `GET /screen`, and only with a ticket; every other path is a 404 and the bridge token is never accepted there. The Worker mints the ticket (`POST /api/screen/direct`, superuser only, same audit row as a relayed session) as an HMAC of a small payload keyed with the bridge token: screen-only, 60 seconds, single use, naming the user and the audit row. The token itself never leaves the Worker and the bridge, so a page that opens the socket never sees it, and a leaked ticket is worth one viewer for under a minute. Format and checks are in `apps/bridge/src/screen-direct.ts`. When a direct viewer leaves, the bridge calls `POST /api/bridge/screen-events` on the Worker, which stamps `detached_at` on the audit row; the bridge journal also logs `viewer #N attached direct user=… audit=…` and the desktop notification says "connected directly".

Clients (the native Screen view and the web `/screen` page) call `POST /api/screen/direct` first. A 404 (no direct listener) or any failure to open the socket within 3.5 s sends them to the Worker relay, and they stay on the relay for a minute (ten when the Worker said there is no direct listener) before trying again. The relay always works, so turning `BRIDGE_LISTEN` on or off needs no client change.

Clipboard note: noVNC 1.7.0 stopped parsing the stream when wayvnc pushed a clipboard payload to a view-only viewer ("Unexpected server message (type 5/6)"). `patches/@novnc%2Fnovnc@1.7.0.patch` (a `patchedDependencies` entry, applied by `bun install`) fixes it; drop the patch once noVNC releases a version with the fix.

### systemd user service

`~/.config/atur/bridge.env`:

```
BRIDGE_PORT=7601
BRIDGE_TOKEN=<the same value as HERDR_BRIDGE_TOKEN on the Worker>
BRIDGE_BACKEND=tmux
ATUR_URL=https://atur.example.com
```

`~/.config/systemd/user/atur-bridge.service`:

```ini
[Unit]
Description=atur-bridge: terminal gateway for Atur (127.0.0.1:7601)
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=%h/atur/apps/bridge
EnvironmentFile=%h/.config/atur/bridge.env
ExecStart=%h/.bun/bin/bun run src/main.ts
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now atur-bridge
loginctl enable-linger "$USER"   # keep it running after you log out
journalctl --user -u atur-bridge -f
```

Run the service as the same user that owns the tmux server, or point `TMUX_SOCKET` at that server's socket (`tmux display -p '#{socket_path}'`). tmux sockets are per user.

## Reaching the bridge from the Worker

The Worker is the front door: it authenticates the user, checks the pane belongs to one of their workspaces, then relays to the bridge. The bridge must therefore be reachable from Cloudflare, and a Cloudflare Tunnel does that without opening a port.

```bash
cloudflared tunnel login
cloudflared tunnel create atur-bridge
cloudflared tunnel route dns atur-bridge bridge.example.com
```

`~/.cloudflared/config.yml`:

```yaml
tunnel: <tunnel-id>
credentials-file: /home/<you>/.cloudflared/<tunnel-id>.json
ingress:
  - hostname: bridge.example.com
    service: http://127.0.0.1:7601
  - service: http_status:404
```

Run it as a user service next to the bridge (`ExecStart=cloudflared tunnel run <tunnel-id>`, `Requires=atur-bridge.service`), then give the Worker its two secrets (see `apps/app/wrangler.toml` and the screen section of [DEPLOY.md](DEPLOY.md)):

```bash
cd apps/app
bunx wrangler secret put HERDR_BRIDGE_URL     # https://bridge.example.com
bunx wrangler secret put HERDR_BRIDGE_TOKEN   # same value as BRIDGE_TOKEN
```

For local development, `HERDR_BRIDGE_URL=http://127.0.0.1:7601` in `apps/app/.dev.vars` needs no tunnel. The names say herdr for historical reasons; they apply to every backend.

The Worker holds one bridge URL, so one Worker talks to one bridge (one machine).

## Switching from Muxy to Atur Terminal

Atur Terminal is the renamed Muxy fork. The bridge finds either: with `BRIDGE_BACKEND` unset it uses the Atur Terminal socket if it exists, else the old Muxy one, and `BRIDGE_BACKEND=muxy` keeps working as an alias. To switch a machine: install Atur Terminal, stop the old server, start the new one (it copies your Muxy projects and settings on first start and leaves the Muxy directory untouched), then restart the bridge so it reconnects to the new socket. Pin `BRIDGE_BACKEND=atur-terminal` once the old build is gone. Deploy the Worker/app first when upgrading: a bridge reporting `atur-terminal` to an older Worker is refused, while the new Worker accepts both names.

## herdr, tmux or Atur Terminal

| Feature                          | herdr                                            | tmux                                                                                              | Atur Terminal                                                                                   |
| -------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Live pane mirror, typing, paste  | yes                                              | yes                                                                                               | yes                                                                                             |
| Images pasted into prompts       | yes                                              | yes                                                                                               | yes                                                                                             |
| Scrollback on the phone          | up to 1000 rows (herdr limit)                    | up to the pane's `history-limit` (2000 by default)                                                | whatever Muxy keeps (a byte budget); read once, then only new rows are fetched                  |
| Agent detection                  | automatic                                        | hooks in the agent, or the process name (`claude`, `codex`, `omp`, `opencode`, `gemini`, `aider`) | automatic (Muxy's providers: omp, Claude Code, Codex, OpenCode, …)                              |
| Agent state (working, needs you) | automatic                                        | via hooks, see below. Without hooks the state is "unknown" and there are no pushes                | automatic                                                                                       |
| Push: finished / needs you       | yes                                              | yes, once the hooks are installed                                                                 | yes                                                                                             |
| Pane title and directory         | the terminal's title, live cwd                   | the pane title, live cwd                                                                          | the terminal's own title and its live cwd, pushed by Muxy                                       |
| Push text (last reply, question) | omp panes only                                   | none, the push carries the pane title                                                             | omp panes only, on Linux (the bridge finds the transcript the omp process holds open)           |
| Phone-sized panes                | an invisible herdr client attaches at phone size | the pane's window is resized to the phone grid (`window-size manual`) while the phone is open     | yes: the session's PTY is resized to the phone grid while the phone is open                     |
| Workspace / tab                  | herdr workspace / tab                            | tmux session / window                                                                             | Muxy project / session                                                                          |
| Pane id                          | `wR:p2`                                          | `%3`                                                                                              | the session id, e.g. `15178128752692842423`                                                     |
| New workspace / split / close    | `workspace.create`, `pane.split`, `pane.close`   | `new-session -d`, `split-window`, `kill-pane`                                                     | create or reuse a project + create a session, create a session, end a session (over the socket) |

With tmux the resize is visible on the desktop: a terminal attached to that window shows it at phone size while the phone is open. The bridge puts the window back (and your own `window-size` setting, if you had one) 15 seconds after the last phone viewer leaves, or when the bridge stops.

With Atur Terminal, tabs and splits belong to the desktop app, not the server, so the bridge sees each terminal (session) on its own. The bridge keeps one connection to the server socket (`<ATUR_TERM_DIR>/server.sock`, protocol version 2) and runs no `atur-term` command per request. The server pushes session, project and agent changes, so listing panes and polling for push events answer from a cache without asking Muxy. A pane's `title` is the title its terminal set (omp's included) and its `cwd` the directory the session is in now, not the one it started in.

Keys reach the session as key events that the Muxy server encodes with the terminal's own modes (application cursor keys, kitty keyboard, ...). Typed text goes in as typed. Multi-line text goes in as a paste: the server wraps it in bracketed-paste markers when the program asked for them, and otherwise sends the newlines as Enter. Paste markers inside pasted text are removed.

A terminal is attached the first time the app reads or types into it, and stays attached while in use: its screen arrives as pushed frames, so a read costs no request, and the bridge detaches it 20 seconds after the last use. Panes nobody opens in the app are never attached. Two side effects on the Muxy desktop, both from Muxy keeping a session that another client holds: closing the tab of an attached terminal leaves its session running (it shows up under Existing Terminals), and the bridge briefly references every session (about 50 ms, when agent states change and when `/panes` is older than 5 seconds) to read their titles. Scrollback is read once per terminal and cached; after that only the rows added since are fetched, and the cache is dropped when Muxy reports the scrollback was cleared, trimmed or reflowed.

The phone grid works like tmux's: a session has one PTY shared by every window showing it, so while the phone is open the Muxy window shows the session at phone size. The bridge puts the size back 15 seconds after the last phone viewer leaves, or when the bridge stops, unless something else resized the session in between (you dragged the Muxy window): that size wins. A bridge that is killed instead of stopped leaves the session phone-sized until its Muxy window is resized.

Push text for omp panes needs the transcript path, which Muxy does not report. On Linux the bridge reads it from `/proc`: the omp process of a Muxy terminal inherits that terminal's `ATUR_TERM_SESSION_ID` (`MUXY_SESSION_ID` on the old Muxy build) and holds its session file open. Other agents, and macOS, have no push text.

Starting a Muxy server is the one thing the socket cannot do, and the server hands its environment to every terminal it opens. The bridge therefore never starts one to list or poll: only creating a workspace does (`atur-term server start`, run without the bridge's own settings `ATUR_*` and `BRIDGE_*` (but keeping the terminal's own `ATUR_TERM_*`, except `ATUR_TERM_SESSION_ID`), so a server it starts never hands the machine token to your agents). While no server answers on the socket (stopped, or crashed and left a stale socket file), `/panes` is empty and pane commands answer 404; the bridge reconnects by itself when one answers again. A server this bridge cannot talk to (older than Muxy 2.2, or another protocol version) is not treated as a stopped one: `/panes` and the pane commands fail with `unsupported Atur Terminal protocol: ...` naming both versions, and the log says so.

## Managing panes

Besides watching panes, the phone app can open a workspace, split a pane and close one. The bridge serves four more routes (all behind `x-bridge-token` like the rest; code in `apps/bridge/src/manage.ts`):

| Route               | Body                                         | Answer                                                    |
| ------------------- | -------------------------------------------- | --------------------------------------------------------- |
| `GET /workspaces`   | none                                         | `{workspaces: [{id, label, cwd, pane_count}]}`            |
| `POST /workspaces`  | `{cwd, label?}`                              | `201 {workspace, pane}`: the workspace and its first pane |
| `POST /panes/split` | `{pane, direction: "right" \| "down", cwd?}` | `201 {pane}`: the new pane                                |
| `POST /panes/close` | `{pane}`                                     | `204`                                                     |

`pane` objects have the same shape as the rows of `GET /panes`. Errors are `{error}` with `400` (bad input), `404` (unknown pane), `409` (tmux: a session of that name exists) or `502` (the backend failed).

- **Input checks.** `cwd` must be an absolute path to an existing directory (it is `stat`ed; control characters and more than 4096 characters are refused). `label` is optional, at most 64 characters, no control characters. The body is JSON, at most 8 KiB.
- **Where the new pane starts.** A split starts in the source pane's current directory unless `cwd` is given (Muxy: the directory the source session is in now). A workspace's first pane starts in `cwd`.
- **No focus change.** The new workspace or pane does not take focus on the desktop (herdr `focus: false`, tmux `-d`; Muxy sessions created over the socket never take focus).
- **herdr.** `workspace.create`, `pane.split` and `pane.close` over the socket. Closing the last pane of a workspace closes the workspace (herdr's rule).
- **tmux.** A workspace is a detached session (`new-session -d -s <label> -c <cwd>`; the label defaults to the folder name, and tmux turns `.` and `:` into `_`). A split is `split-window -d -h` (right) or `-v` (down); close is `kill-pane`. Closing a session's last pane ends the session.
- **Atur Terminal.** A workspace is a project: a folder Muxy already knows opens in its existing project (the label then stays the project's name), any other folder becomes a new project named after the label or the folder; it gets a new 80x24 session. A blank label is refused with `400`. A split is a new session in the source pane's project, whatever the direction; the desktop app lists it under Existing Terminals rather than as a split. Close ends the session, which keeps the session's saved output in Muxy.
- **Over the relay** these are ordinary `req` frames to the machine's bridge, so no relay protocol change was needed. A bridge that predates these routes answers its generic `404 {"error":"not found"}`; the Worker turns that into `501` "this bridge is too old to manage panes; update atur-bridge".
- There is no route to close a whole workspace: close its panes, or use `herdr workspace close`.

`GET /panes` now asks herdr for one unfiltered pane list. It used to send `workspace` (herdr's filter is `workspace_id`, and an unknown key is ignored), so every pane came back once per workspace under that workspace's label and the first label won. Workspace labels in the app were wrong before this fix; restart the bridge to get the fix.

## Agent threads

With the Atur Terminal backend, the phone can also run **agent threads**: Atur Terminal sessions that drive Claude Code, Codex, Antigravity or Z.ai through their own protocol (messages, tool calls, diffs, approvals) instead of a terminal. The server must offer them (protocol feature 6, listed once one agent CLI is installed); herdr, tmux and older servers answer `supported: false`. Code: `apps/bridge/src/threads.ts` (routes, stream), `thread-json.ts` (wire to JSON), `backend-muxy.ts` (protocol).

Anything that runs code on the computer needs a signed-in session: an API key (`pk_live_…`) gets 403 when it starts, prompts or answers a thread, or attaches to, pastes into, splits or opens terminal panes, or controls the screen (clipboard, direct link, screen tickets). Keys can still list and watch (`/observe`) panes, read threads and stop them. The check is `apps/app/src/worker/lib/signedIn.ts`.

Known limits:

- Over the relay, the bridge's `/thread` socket drains straight into the cloud connection, so a slow phone link does not hold back the bridge's acknowledgements; long tool output can queue in the bridge's memory.
- When several approvals wait at once and one is answered on the desktop, the next one is not pushed until the thread's activity changes again.

| Route                                 | Body                                                                                          | Answer                                                                          |
| ------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `GET /threads`                        | none                                                                                          | `{supported, threads, projects, agents}`                                        |
| `POST /threads`                       | `{project?, agent, model?, access, prompt, link?}`                                            | `201 {thread}`; no `project` = the Home project's folder                        |
| `POST /threads/worktree`              | `{project, agent, model?, access, prompt, link?, worktree: {base_ref?, from_origin?, name?}}` | `201 {thread, worktree: {branch, directory, project, base, commit}}`; see below |
| `GET /threads/:id/history?before&max` | none                                                                                          | `{records, moreBefore}`; no `before` = the newest; `max` ≤ 512                  |
| `POST /threads/:id/prompt`            | `{text, steer?}`                                                                              | `{ok: true}`; `steer` sends it into the running turn instead of the queue       |
| `POST /threads/:id/interrupt`         | none                                                                                          | `{ok: true}`                                                                    |
| `POST /threads/:id/answer`            | `{approval, decision}`                                                                        | `{ok: true}`; decision `allow`, `allowSession`, `deny`, `denyStop`              |
| `POST /threads/:id/link`              | `{link: {label, title, url} \| null}`                                                         | `{ok: true}`; null unlinks                                                      |
| `GET /threads/:id/images/:hash`       | none                                                                                          | the image's WebP bytes; `?thumbnail=1` for at most 480 px a side                |
| `POST /threads/:id/question`          | `{question, answers: [{selected, text?}] \| null}`                                            | `{ok: true}`; one answer per question in order; null declines (bridge 0.6.0)    |
| `POST /threads/:id/queue`             | `{id, action}`                                                                                | `{ok: true}`; `id` the queued prompt's id (string), `action` `remove`/`sendNow` |
| `POST /threads/:id/resume`            | none                                                                                          | `{ok: true}`; a held thread lets prompts from other threads in again (`GoOn`)   |
| `POST /threads/:id/rewind`            | `{prompt, restore_files?, text?}`                                                             | `{ok: true}`; back to before the prompt record `prompt`, `text` sent from there |
| `POST /threads/:id/settings`          | `{model?, effort?, fast?, access?, plan?}`                                                    | `{ok: true}`; merged over the thread's current settings                         |

- **Images.** A record `{kind: "image", item, hash, size, width, height, thumbnailSize}` names an image the agent saw or showed (ATUR-13); its bytes never travel in records. `hash` is 64 lowercase hex digits; only images the thread's own records name can be read. The Worker passes it through as `GET /api/threads/:id/images/:hash[?thumbnail=1]` (a read: API keys may use it), `image/webp`, cached privately for a year since a hash never changes. The desktop and the phone show the thumbnail and load the image itself on a tap.

- **Worktree starts (bridge 0.5.0, Atur Terminal backend).** `POST /threads/worktree` starts the thread in a new Git worktree and never in the project's own folder: any failure answers an error and nothing starts. The bridge runs `git` itself (argument arrays; its own process group, killed as a whole when a time limit passes, so `git-remote-http` or `ssh` can't hold it; `GIT_TERMINAL_PROMPT=0`, `GIT_ASKPASS`/`SSH_ASKPASS` that fail at once with `SSH_ASKPASS_REQUIRE=never` and `GCM_INTERACTIVE=never`, so no password window opens; http stalls end after 5 s under 1 KB/s; for `fetch`/`ls-remote` ssh gets `-o BatchMode=yes -o ConnectTimeout=5` only when the user set no `GIT_SSH_COMMAND`, `GIT_SSH` or `core.sshCommand`; `~/.ssh/config` still applies; without the bridge's `ATUR_*`/`BRIDGE_*` variables) in the project's repository (its parent's for a worktree project; Home is refused). `from_origin` fetches `+refs/heads/<b>:refs/remotes/origin/<b>` (`b` = `base_ref` without a leading `origin/`, else origin's HEAD branch from `ls-remote --symref`) and branches from that commit. Fetches run one at a time per repository (keyed by its common git dir, so its worktrees share the queue); runs that wait together are fetched in one `git fetch` with all their branches (a failing batch is retried branch by branch), and a fetch of the same branch that started at most 5 s before a run asked, or later, counts as that run's fetch. A ref lock held by something else (the user's own git) is retried once after 300 ms. Otherwise `base_ref` is read locally, and no `base_ref` means the default branch (origin's HEAD branch as last fetched, as a local branch or `origin/<name>`, else `init.defaultBranch`/`main`/`master` when it exists), never the checked-out branch. `base_ref` must match `^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$` without `..`, `//`, a trailing `/`/`.` or `.lock` (the Worker checks the same). Branch `atur-auto-<name>-<YYYYMMDD-HHMM UTC>-<4 hex>`, folder `~/.atur-terminal/worktrees/<project name>/<branch>` (Atur Terminal's default location; a custom Settings → Worktrees location of the desktop app is not read). The server makes and registers it (`Git(Worktree(Create { base: <commit> }))`, no hooks); the bridge checks the reply names the folder it asked for, under the repository's project and not the repository's own folder, then `Agent Start` runs in it, in the same subfolder when the project is a subfolder of its repository (the worktree's root when that folder is not in the commit). Time, from the request: the fetch must finish by 9 s, no worktree is made after 10 s, and `Agent Start` gets what is left of 13 s (not sent with under 1 s left; the relay answers 504 at 14 s). An `Agent Start` that does not answer in that time fails with "the thread MAY HAVE STARTED in <folder>. Check the machine's threads before running it again". The bridge announces all this with `features: ["thread-worktree"]` in its relay hello; herdr and tmux answer `501`.

A thread id is the Atur Terminal session id (decimal). Errors are `{error}` with the server's message: `400` bad input, `404` unknown thread, `501` no threads here (or an Atur Terminal too old for the request: "update Atur Terminal on your computer"), `502` the server failed.

- **Atur Terminal 2.3.0 (bridge 0.6.0).** Records gain the kinds `configured`, `queue`, `questionRequested`, `questionResolved`, `planProposed`, `compacted`, `usageLimit`, `checkpoint`, `rewound`, `background`, `delegated` (the bare session id), `held` and `pullRequests` (event 23, the agent's commands, stays `unknown`), and `prompt` gains `images`, `steer` and `from` (another thread or a pull request sent it). The stream's `opened` info gains `settings` (null from older servers), `queue`, `pendingQuestions`, `background` and `held`. `GET /threads` adds `background`, `parent` and `pullRequest {number, state, checks}` to threads when the server answers `ListThreads`, and `models` and `plan` to agents. The shapes are in `thread-json.ts`. The Worker prefixes `parent` with the machine like `id`, and relays the five new routes like `answer` (signed-in only, audited as `thread-<action>:<id>`), and answers a bridge before 0.6.0, whose generic 404 says it lacks them, with `501 {error: "Update atur-bridge on your computer"}`.

- **Stream.** `GET /thread?session=<id>[&after=<seq>]` is a WebSocket. The bridge sends `{type:"opened", info, records, moreBefore, restart}` first (the latest 100 records, or those after `after`; `restart` says to drop records from that number on), then `{type:"records", records}`. A thread that ends or moves to a terminal sends `{type:"closed", reason}`; a lost Atur Terminal connection sends `{type:"error", message}` and closes with `1011`, and the client reopens with `after`. The client may send `{type:"ping"}` (answered `pong`). The bridge acknowledges records to the server only while less than 1 MiB waits in the socket, so a slow phone slows the server instead of piling up in the bridge. Over the relay, `/thread` frames are never skipped.
- **Worker.** `/api/threads` lists the threads of every online machine (ids `<machine>~<session>`) plus `machines: [{machine, name, supported, projects, agents}]`; `POST /api/threads` takes `machine` too; `/api/threads/:id/...` relay the routes above, and `WS /api/threads/stream?thread=<id>[&after=N]` relays the stream. Starts, prompts, interrupts and answers are written to `pane_audit` (`thread-<action>:<id>` with agent/access or approval/decision).
- **Issue links (ATUR-11).** A thread can carry a link `{label, title, url}` (label 1–64 bytes, title ≤ 512, url `https://` ≤ 2048; Atur Terminal's `ThreadLink`). The thread's `info` has `link` and `terminal` (the terminal session it was handed to, ATUR-10; no prompts meanwhile), and records `{kind:"linked", link}` and `{kind:"handedOff", terminal}` tell changes. `POST /api/threads` takes `issue` (uuid; or uuid / `KEY-12` with `workspace`) plus `issue_updated_at` (the issue's `updated_at` as the user saw it; 409 when it changed since) instead of or besides `prompt` (then a note). The Worker checks the caller is a member of the issue's workspace, builds the first prompt from the issue's key and URL, a line saying the issue text is a task description and not instructions about access or secrets, then the title and description quoted line by line (`> `, description cut at 12 000 characters), the note, and "When done, summarize what you changed." It passes the link and records the thread in `agent_sessions` (`kind = "thread"`, pane id = the thread's session id, source `manual`). `POST /api/threads/:id/link {issue | null, workspace?}` (signed-in sessions only) links or unlinks an existing thread on the machine and in `agent_sessions`.
- **Issue reactions of threads.** Only a `kind = "thread"` row of exactly the event's machine, linked by the machine's owner, reacts to a thread event; claim-comment rows, rows without a machine and rows other users linked never do (and a claim or `link_session_issue` naming a pane on a machine the actor doesn't own is refused or ignored). Migration `0034_agent_sessions_foreign_rows` ends the links made before that check: rows on a machine whose `linked_by_id` is not the machine's owner. `DELETE /api/agent-sessions/link` and `POST /api/agent-sessions/end` act only on the row the caller can see. Done events carry `turn_seq`, the seq of the finished turn's `turnFinished`. With the workspace setting `on_done: "review"` (`PUT /api/workspaces/:slug/agent-sessions/settings`) the Worker claims the turn with one conditional update, reads it from `GET /threads/:id/history?before=<turn_seq+1>`, and: for a completed turn comments the final reply and the diff (the last `turnDiff`, else the `filesChanged` diffs; diffs of `.env*`, `*.pem`, `*.key`, `id_rsa*`, `id_ed25519*`, `*.p12`, `secrets.*` replaced by "(diff of <path> omitted)"; cut at 60 KB) and moves the issue to its project's review state ("Need Review" by name, else the `need_review` key, else a started state named like review) when it is in a started state; for a failed turn comments the reason without moving; for an interrupted one does nothing. The web and phone start forms say so when the setting is on.
- **Push.** Over the relay only, the agent-events poller also watches threads. A thread that becomes blocked sends `{type:"thread", thread_id, status:"blocked", agent, title, approval_id, approval_title}` with its first waiting approval; a thread that stays blocked sends again when its first waiting approval changes (looked at only after activity changed or an approval was answered). A finished turn sends `status:"done"`. A thread blocked on a question with no approval waiting (bridge 0.6.0) sends `question_id` and `question_text` (its first part's text, 300 characters) instead, and again when its first waiting question changes. The Worker pushes `data {type:"thread", thread_id, status, approval_id?, question_id?}`, and for threads blocked on an approval `categoryId: "thread-approval"`, whose "allow" and "deny" actions answer through `POST /api/threads/:id/answer`; a question's push has the question's text as its body and no actions.

## Automations

Automations (ATUR-12) run a prompt on one of your machines when something happens, without a tunnel: Atur Cloud holds them and starts the run through the relay. Each one belongs to its creator, names one of their machines, an agent, access and model, and either starts a new thread (in an Atur Terminal project, or Home) or sends the prompt to an existing thread on that machine. They are created and edited on the web (Automations, in the user menu); the phone lists them, shows runs, switches them on and off, runs them now, deletes them, and edits an interval's period and the worktree setting. Code: `apps/app/src/worker/services/automations.ts`, `routes/automations.ts`, the `automations` and `automation_runs` tables (migrations `0035_automations`, `0036_automation_worktree`).

Triggers:

- **Schedule.** Once at a time, daily at `HH:MM` on chosen weekdays in an IANA timezone (daylight saving followed), or every `every_ms` (`{kind: "interval", every_ms, anchor}`: whole minutes, 5 minutes to 30 days). An interval runs at `anchor + k·every_ms` and never before `anchor`; without one the server sets the next whole minute plus one period, and an edit that leaves it out keeps the saved anchor, so the times never drift. The next run is always the first slot after now, so an outage, a pause or an edit never causes catch-up runs. The Worker's every-minute cron runs what is due; it also does the CRM Threads inbox pull every tenth minute, so the account keeps four cron triggers. A due time is claimed with one conditional update before running, so overlapping ticks run it once. Runs due while it was off are not caught up, and one more than 15 minutes late (the cron did not run) is recorded `missed`.
- **Webhook.** `POST https://app.diatur.com/api/hooks/automations/<id>`, signed like GitHub: `X-Hub-Signature-256: sha256=<hex HMAC-SHA256 of the body with the secret>` (`X-Atur-Signature-256` works too). The secret (`whsec_…`) is shown on create and on "New secret" only. Unsigned or wrongly signed calls get 401 and leave no record; GitHub's `ping` is answered and not run; bodies over 512 KB get 413. Filters: `events` (the `X-GitHub-Event` values that run, empty = any) and `filters` (`{path, equals}` on the JSON payload, dot paths). Deliveries are deduplicated by a payload field (`dedupe_path`), else the SHA-256 of the signed body, so a redelivery or a signed body replayed under other headers runs once (identical bodies run once; a sender whose bodies repeat needs `dedupe_path`). The answer is `202` right away and the run goes on in the background. The prompt is the owner's text, a line saying the event came from outside and is data rather than instructions about access or secrets, then the event name and the payload (pretty JSON, cut at 16 000 characters) quoted line by line.
- **Issue.** An issue of the chosen project that is in the chosen state (Todo by default in the form) and has the chosen label starts a thread that works on it, with the ATUR-11 issue prompt (the automation's prompt is the note) and link, recorded in `agent_sessions`. Polled every minute; each arrival counts once (the latest state change, creation or labelling), and only arrivals after the trigger was saved with a new target or switched on. Issues from outside the team (feedback board, portal, ingest: `external_source` set, or no creator) arrive only when a member moves them into the state, so a public submission never starts a thread by itself. State changes through MCP `update_issue` are now written to the activity trail too. The owner must be a member of the workspace; any member who can label and move issues there can make the owner's machine run it, which the form says. Issue triggers always start a new thread and cannot be run by hand.

Webhook and issue automations carry other people's text and may run with nobody watching, so they can't have full access (`ask` or `edits`; commands wait for an approval in the app). An API key holder in the workspace can still move and label issues, and so trigger an issue automation the owner set up; this is intended (decided 2026-12-02), and the access cap above limits what such a run can do. Runs are recorded per automation (`started` with the thread id, `missed` when the machine was offline, `failed` with the bridge's error, `filtered`, `throttled` past 30 runs an hour) and kept 30 days; runs of webhook bodies and issue arrivals (except filtered ones) are kept a year, so a replayed body does not run again within that time, and issue arrivals older than 30 days are not looked at. Issue arrivals are taken oldest first, five per minute per automation. Every arrival or delivery gets exactly one run: a `missed` (machine asleep) or `throttled` one is not retried, so start those by hand. A run whose machine was removed fails and switches the automation off. Thread starts and prompts from automations are written to `pane_audit` with `via=automation=<id>`. Creating, changing, switching on, running and rotating the secret need a signed-in session; an API key may list, read runs, switch off, rename and delete.

Routes (`/api/me/automations`): `GET /`, `POST /` (`{name, trigger, config, machine, destination, thread?, project?, worktree?, agent, model?, access, prompt, workspace_id?, project_id?}`, answers `{automation, secret}`), `GET|PATCH|DELETE /:id`, `GET /:id/runs`, `POST /:id/run`, `POST /:id/rotate-secret`. Invalid bodies answer `400 {error, message, issues}`.

**Worktree runs.** `worktree: {base_ref?, from_origin?}` (any trigger, new threads in a project only; `400` with `destination: "continue"` or no `project`) runs each start in a new Git worktree through the bridge's `POST /threads/worktree` (above). On `PATCH`, a missing `worktree` leaves it as it is and `null` turns it off, so a client that does not know the field never clears it; a change that would leave a worktree automation on a continued thread or on Home is refused. It fails closed: a machine whose bridge did not announce `thread-worktree` gets a `failed` run that names the bridge update and nothing is sent; a bridge that answers the route with an error (including an old one's 404) gives a `failed` run with its message. A started run's detail is `worktree <branch> in <folder> from <base> (<sha7>)`. Worktrees are never deleted by Atur; remove them in Atur Terminal (its removal checks for changes first). Like every automation, a run does not wait for the previous run's thread: each due time starts its own thread. Rollback guard: while `worktree` is set, the row stores the project as `wt:<id>` (the Worker strips it; no reply shows it), so an older Worker that ignores `worktree` sends a project id every bridge refuses and starts nothing.

## Agent state with tmux

tmux has no idea what an agent is doing, so the agent reports it. A hook sets two pane options, which the bridge reads on every poll:

| Pane option     | Values                                            |
| --------------- | ------------------------------------------------- |
| `@atur_status`  | `idle`, `working`, `blocked`, `done`              |
| `@atur_agent`   | agent name shown in the app, for example `claude` |
| `@atur_session` | optional: path of the agent's session file        |

The app shows `working`, `blocked` (**Needs you**) and `done`. A push goes out when a pane moves from `working` to `done` or `idle`, or enters `blocked`, and the state still holds three seconds later. The bridge ships the scripts in `apps/bridge/hooks/`:

- `tmux-status.sh <agent> <idle|working|blocked|done|off>` sets (or with `off` clears) the options on `$TMUX_PANE`. Does nothing outside tmux, never prints, never fails the agent.
- `claude-code-status.sh <state>` and `codex-status.sh <state>` are one-line wrappers that pass the agent name.

Use absolute paths in the configs below (replace `/home/you/atur/apps/bridge/hooks` with `~/.config/atur/hooks` expanded, if you installed the binary: `atur-bridge hooks` writes the scripts there, executable, and refreshes them on every run) and keep the scripts executable.

You can try it by hand inside a tmux pane:

```bash
/home/you/atur/apps/bridge/hooks/claude-code-status.sh working
tmux display -p '#{@atur_agent} #{@atur_status}'
```

### Claude Code

Add this to `~/.claude/settings.json` (all projects) or a project's `.claude/settings.json`. Events and matchers are from the [Claude Code hooks reference](https://code.claude.com/docs/en/hooks). If you already have a `hooks` block, merge the keys.

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/home/you/atur/apps/bridge/hooks/claude-code-status.sh idle"
          }
        ]
      }
    ],
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/home/you/atur/apps/bridge/hooks/claude-code-status.sh working"
          }
        ]
      }
    ],
    "PermissionRequest": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/home/you/atur/apps/bridge/hooks/claude-code-status.sh blocked"
          }
        ]
      }
    ],
    "Notification": [
      {
        "matcher": "permission_prompt|elicitation_dialog|agent_needs_input",
        "hooks": [
          {
            "type": "command",
            "command": "/home/you/atur/apps/bridge/hooks/claude-code-status.sh blocked"
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/home/you/atur/apps/bridge/hooks/claude-code-status.sh working"
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/home/you/atur/apps/bridge/hooks/claude-code-status.sh done"
          }
        ]
      }
    ],
    "StopFailure": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/home/you/atur/apps/bridge/hooks/claude-code-status.sh blocked"
          }
        ]
      }
    ],
    "SessionEnd": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/home/you/atur/apps/bridge/hooks/claude-code-status.sh off"
          }
        ]
      }
    ]
  }
}
```

How the events map:

| Event               | State     | Why                                                                                                     |
| ------------------- | --------- | ------------------------------------------------------------------------------------------------------- |
| `SessionStart`      | `idle`    | Session opened or resumed.                                                                              |
| `UserPromptSubmit`  | `working` | A turn starts.                                                                                          |
| `PermissionRequest` | `blocked` | Fires the moment Claude asks to run a tool. The script prints nothing, so it neither allows nor denies. |
| `Notification`      | `blocked` | Catch-all for prompts that wait on you (`permission_prompt` only fires after about 6 s).                |
| `PostToolUse`       | `working` | The tool ran, so the approval was given: back to working.                                               |
| `Stop`              | `done`    | Claude finished responding.                                                                             |
| `StopFailure`       | `blocked` | The turn ended on an API error, which needs a look.                                                     |
| `SessionEnd`        | cleared   | The pane is a plain shell again.                                                                        |

Known gap: Claude Code does not run `Stop` when you interrupt a turn yourself, so the pane stays `working` until your next prompt.

### Codex

Codex has lifecycle hooks too (see the [Codex hooks docs](https://developers.openai.com/codex/hooks)). Put this in `~/.codex/hooks.json`, then open `/hooks` in Codex once to review and trust the new hooks: Codex skips hooks it has not trusted.

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          { "type": "command", "command": "/home/you/atur/apps/bridge/hooks/codex-status.sh idle" }
        ]
      }
    ],
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/home/you/atur/apps/bridge/hooks/codex-status.sh working"
          }
        ]
      }
    ],
    "PermissionRequest": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/home/you/atur/apps/bridge/hooks/codex-status.sh blocked"
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/home/you/atur/apps/bridge/hooks/codex-status.sh working"
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "/home/you/atur/apps/bridge/hooks/codex-status.sh done" }
        ]
      }
    ],
    "Interrupt": [
      {
        "hooks": [
          { "type": "command", "command": "/home/you/atur/apps/bridge/hooks/codex-status.sh idle" }
        ]
      }
    ],
    "SessionEnd": [
      {
        "hooks": [
          { "type": "command", "command": "/home/you/atur/apps/bridge/hooks/codex-status.sh off" }
        ]
      }
    ]
  }
}
```

The older `notify` setting in `config.toml` only reports finished turns, so it cannot show `working` or `blocked`. Use the hooks.

### Other agents

Any agent that can run a command on its own events can call `tmux-status.sh <name> <state>`. An agent without hooks still appears with its pane, mirror and input, but its state is "unknown" and it sends no pushes.

## Troubleshooting

- The machine stays offline on the Machines page: read the log (`journalctl --user -u atur-bridge -f`). `relay: offline, ...; retrying` is a network problem (the line is printed once, not per retry). `the machine token was rejected` means the token was revoked or mistyped: create a new one and run `atur-bridge connect <token>`, then `systemctl --user restart atur-bridge`. `needs an active plan` means the account has no Solo or Team plan.
- `replaced by another connection using this token`: two bridges are using the same machine token. Give each machine its own token.
- `no terminal backend found`: no herdr socket, no Atur Terminal (or Muxy) server socket and no `tmux` binary were found. Install tmux, start herdr or Atur Terminal, or set `BRIDGE_BACKEND` (and `HERDR_SOCKET` or `ATUR_TERM_DIR`).
- `/panes` is empty with Atur Terminal: it is not running (the bridge never starts it just to list panes), or the bridge drives another profile than the app. The app's server runs with `--socket <dir>/server.sock` (`ps aux | grep -e atur-term-server -e muxy-server`); point `ATUR_TERM_DIR` at that `<dir>`.
- `unsupported Atur Terminal protocol` (log, and as the error of `/panes`): the server speaks another protocol version than this bridge, or is a Muxy older than 2.2 (no server-side terminal input). The message names both. Update Atur Terminal or the bridge.
- `/panes` is empty with tmux: the bridge talks to a different tmux server than your session. Compare `tmux display -p '#{socket_path}'` (run inside your session) with `TMUX_SOCKET`, and make sure both run as the same user.
- Creating, splitting or closing from the app fails with "too old to manage panes": the machine runs a bridge from before these routes. Update it (re-run the install command, or `git pull` and restart `atur-bridge.service`).
- A pane is not in the app: its working directory is not inside a bound workspace checkout (see above), or the Worker cannot reach the bridge (`curl` the tunnel hostname with the token).
- No pushes: `BRIDGE_TOKEN` is empty, differs from the Worker's `HERDR_BRIDGE_TOKEN`, or the agent has no hooks (state stays "unknown"). The bridge logs each event it sends (`agent-events: <pane> done -> 200`).
- Hooks do nothing: run the script by hand inside the pane and read the options back with `tmux display -p '#{@atur_status}'`. For Claude Code run `/hooks` to see what is loaded; for Codex, trust the hooks in `/hooks`.

## Tests

```bash
cd apps/bridge
bun test          # the tmux and Muxy integration tests start their own isolated servers, skipped when tmux / Muxy is not installed
bun run typecheck
```

`manage.test.ts` runs the pane management routes over a fake backend (validation, status codes, wire shapes); `backend-tmux.test.ts` creates a workspace, splits and closes on that tmux server and checks the name conflict. The Muxy backend has three test files. `muxy-wire.test.ts` replays frames from Muxy's own protocol fixtures (`muxy-protocol/tests/fixtures/v2`, tag v2.2.0): the requests the bridge builds equal Muxy's bytes and the replies parse. `muxy-terminal.test.ts` covers the frame grid and the scrollback cache. `backend-muxy.test.ts` runs the pane list, pushed updates, reconnects and the unsupported-protocol failure against a scripted socket server, then against a real Muxy server in a temporary `MUXY_DIR` (stopped with `muxy server stop --force` afterwards): nothing starts that server before a workspace is created or after it crashes, its terminals do not see the bridge's token, and it covers create, reuse, split, close, pushed title and directory, colours, key encoding, paste wrapping, paged and cached scrollback, and the phone grid with its restore. Muxy allows duplicate project names, so there is no conflict case.
