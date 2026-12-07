# Remote dsh instance (systemd) persistence

Use a systemd system unit or user unit to keep the remote dsh instance running. Run dsh as a regular user and store data in that account's home directory. [Documentation map](../INDEX.md) · [中文](./remote-dsh-instance.md)

To switch to the Gateway, install it using the deployment guide, then migrate session and workspace data with the services stopped. [Gateway deployment](./deploy-gateway.md) · [Migration steps](./deploy-gateway.md#3-从直连-dsh-迁移到-gateway无缝延续旧数据)

## Remote dsh instance (systemd)

Run the dsh web profile on the remote host's loopback interface. Chamber provides the UI from its local frontend and reaches the remote API over SSH through the `/api/i/dsh-<id>/*` same-origin proxy.

> **BrowserAuth compatibility**: the official dsh web profile's Host enforces a browser-auth gate — every `/api` request and `/api/remote.mux` upgrade must carry a signed cookie minted from a launch token that appears only in the Host process's startup output, and the desktop captures that token only from a same-machine spawn — an SSH attach has no retrieval surface. The desktop's SSH identity probe (first arm `POST /api/desktopFiles/canOpen`; older hosts `session/canOpenWorkspacePath`) therefore ends with HTTP 401 and a terminal failure: bare-dsh SSH attach works only for an ungated remote deployment (an older version or another deployment shape without the gate). For a gated remote, deploy the Gateway per [deploy-gateway.md](./deploy-gateway.md) and attach it as a `gateway` target. A separate support-surface narrowing: this chamber accepts only the current host-wire generation — when the remote dsh is still on the previous generation (the identity probe hits the `previous` arm of `session/canOpenWorkspacePath`), the connection ends in a terminal 'previous host generation' failure with an upgrade hint and re-probes on the rolling-upgrade window; upgrading the remote dsh restores the connection without touching the SSH config. Deployment order = upgrade the remote dsh first, then the desktop shell. A custom web profile must mount the `workspace-files` domain; without it both `desktopFiles/canOpen` and `session/canOpenWorkspacePath` answer 404, and chamber classifies the host as needing an upgrade or as not-dsh — an ability boundary, not something the version floor can repair.

1. Requirements — a systemd Linux host, a Node.js version satisfying the pinned dsh runtime `engines` (single source = repo `package.json` / `.nvmrc`; the installer and CI enforce the same range), and SSH access from the chamber-desktop
machine (key auth; the desktop drives `systemctl` over SSH).
2. Install dsh (official release):

   ```bash
   npm install -g @deepseek-ai/dsh
   dsh --version
   which dsh   # note the install path (npm global, not /usr/bin) for ExecStart below
   which node  # note the node bin dir (nvm-managed, absent from systemd's PATH) for the PATH line below
   ```

3. Persist with systemd — either form runs dsh as a non-root user, files landing in its home
(default `$HOME/.dsh`; no DSH_HOME needed).

   Form A — system unit (recommended). Create `/etc/systemd/system/dsh.service` (root needed once, to install):

   ```ini
   [Unit]
   Description=dsh web profile (remote instance)
   After=network.target

   [Service]
   Type=simple
   # Run dsh as your SSH login user (replace <YOUR_USERNAME> with the real account).
   # dsh writes everything to that user's own home (default ~/.dsh) — no
   # mkdir/chown needed, no root-owned files. The web profile serves the dsh
   # API + frontend on loopback only. --port and --trusted-host always match
   # (127.0.0.1:<P>): the browser trust fence only accepts the Host header
   # forwarded by the chamber tunnel (`dsh web` is a hard alias of
   # `--profile web`; the two are equivalent). Replace <DSH_PATH> with the
   # `which dsh` path above — npm global installs live under the user's npm
   # prefix (e.g. /usr/local/bin/dsh), not /usr/bin.
   User=<YOUR_USERNAME>
   ExecStart=<DSH_PATH> --profile web --host 127.0.0.1 --port 30800 --trusted-host 127.0.0.1:30800
   Restart=on-failure
   RestartSec=3
   # dsh is a node script (shebang `#!/usr/bin/env node`), and systemd's default
   # PATH has no nvm node → the service crash-loops with status=127 (log:
   # "/usr/bin/env: 'node': No such file or directory"). Replace <NODE_BIN> with
   # the `which node` dir above (e.g. /home/<YOUR_USERNAME>/.nvm/versions/node/v22.22.3/bin).
   # Note: Environment= is a whole-line literal assignment that fully replaces
   # the old value — there is no "append to existing PATH" syntax, and no
   # variable expansion inside ExecStart — write full absolute paths.
   Environment=PATH=<NODE_BIN>:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
   Environment=DSH_TELEMETRY_DISABLED=1
   Environment=DSH_PERMISSION_MODE=workspace-write
   NoNewPrivileges=true
   PrivateTmp=true

   [Install]
   WantedBy=multi-user.target
   ```

   ```bash
   sudo systemctl daemon-reload
   sudo systemctl enable --now dsh
   sudo systemctl status dsh
   ```

   Form B — user unit (no root at all). With no root, create `~/.config/systemd/user/dsh.service` — same shape, no `User=` line (runs as yourself), `WantedBy=default.target`:

   ```ini
   [Unit]
   Description=dsh web profile (remote instance)
   After=network.target

   [Service]
   Type=simple
   ExecStart=<DSH_PATH> --profile web --host 127.0.0.1 --port 30800 --trusted-host 127.0.0.1:30800
   Restart=on-failure
   RestartSec=3
   Environment=PATH=<NODE_BIN>:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
   Environment=DSH_TELEMETRY_DISABLED=1
   Environment=DSH_PERMISSION_MODE=workspace-write
   NoNewPrivileges=true
   PrivateTmp=true

   [Install]
   WantedBy=default.target
   ```

   ```bash
   systemctl --user daemon-reload
   systemctl --user enable --now dsh
   systemctl --user status dsh
   # Enable lingering for the current login account. Requires root or polkit.
   sudo loginctl enable-linger "$(id -un)"
   ```

   Creating/managing `--user` units needs no root; but without linger the user manager (and your service) stops at logout. `loginctl enable-linger` starts it at boot and keeps it past logout.

   Ownership rules. The running user needs only a real home directory: no mkdir, no chown, no "root wrote files my user can't read". Three accounts:

   - Your login user (Form A): `User=<YOUR_USERNAME>`, the home is already yours.
   - A dedicated service account (more secure): `sudo useradd --system --create-home dsh` (`useradd --system` does not create a home by default; `--create-home` is required), then set `User=dsh` / `Group=dsh`; dsh uses that account's own `~/.dsh`.
   - root: possible but not recommended — dsh writes to `/root/.dsh`, root-owned and unreadable by your user.

   Form B caveat: the desktop's start/stop buttons drive the system manager (`systemctl ...` without `--user`, design 02 §3.9) and cannot see user units — manage them with `systemctl --user` on the server. Tunnels are unaffected (linger keeps the instance resident); use Form A for desktop buttons.

   If the service crash-restarts, check the logs (`journalctl -u dsh`; user units `journalctl --user -u dsh`): `status=127` + `/usr/bin/env: 'node': No such file or directory` means the PATH line lacks the node bin dir.

   `--host 127.0.0.1` (loopback) is deliberate: the chamber desktop reaches the instance through its own SSH tunnel, adding no attack surface. Only change it to `--host 0.0.0.0` to reach port 30800 from other machines directly (bypassing the tunnel) — and pair it with real auth (v1 instances are anonymous) or a reverse proxy.

4. Attach from the chamber desktop — the connections page ships three reachable combinations: `gateway × ssh`, `gateway × http`, `dsh × ssh`; `dsh × http` is disabled (browser-auth gate, above) and the add form defaults to `gateway × ssh` (port 30801). Enter the endpoint. SSH may carry user/port/systemd metadata and an optional password; Gateway independently accepts a token and/or Unicode login password, with optional SPKI pinning. Desktop owns SSH tunnels and on-demand systemd; main connects HTTP directly while the renderer sees only same-origin proxying. `dsh × ssh` works only for an ungated remote dsh — a gated remote must be attached as a `gateway` target. If the settings page reports that the remote is still on the previous host generation, upgrade the remote dsh as above; the connection recovers automatically — this is not an SSH credential or port problem. Designs 03 §2.2, 17 §9.
