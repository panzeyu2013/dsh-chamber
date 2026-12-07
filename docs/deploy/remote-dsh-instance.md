# 远程 dsh 实例（systemd）持久化

用 systemd 的系统单元或用户单元持久运行远程 dsh。dsh 以普通用户运行，数据保存在该账号的家目录。 [文档地图](../INDEX.md) · [English](./remote-dsh-instance.en-US.md)

切换到 Gateway 时，先按部署指引安装，再停机迁移旧会话与工作区数据。 [Gateway 部署](./deploy-gateway.md) · [迁移步骤](./deploy-gateway.md#3-从直连-dsh-迁移到-gateway无缝延续旧数据)

## 远程 dsh 实例（systemd）

在远端 loopback 上启动 dsh web profile。Chamber 由本地前端提供界面，经 SSH 与 `/api/i/dsh-<id>/*` 同源反代访问远端 API。

> **BrowserAuth 兼容性**：官方 dsh web profile 的宿主启用 browser-auth 门——每个 `/api` 请求与 `/api/remote.mux` 升级都必须携带启动期签发的签名 cookie，换取它的 launch token 只出现在宿主进程的启动输出里，桌面只在同机 spawn 时捕获、SSH 附着没有取得面。桌面经 SSH 的身份探测（首臂 `POST /api/desktopFiles/canOpen`；上一代宿主为 `session/canOpenWorkspacePath`）因此会得到 HTTP 401 并终态失败：裸 dsh 的 SSH 接入只适用于不带该门的远端部署（旧版本或其它不带该门的部署形态）。远端带门时请按 [deploy-gateway.md](./deploy-gateway.md) 部署 Gateway，并以 `gateway` 目标接入。另一条独立的支持面收缩：本机 chamber 只接受当前代次的 host wire——远端 dsh 仍是上一代（身份探测命中 `session/canOpenWorkspacePath` 的 previous 臂）时连接会以「上一代宿主代次」终态失败并给出升级提示，按滚动升级窗口自动重探；升级远端 dsh 后无需改 SSH 配置即可自动恢复。部署顺序 = **先升级远端 dsh，再升级桌面壳**。自定义 web profile 必须挂 `workspace-files` 域；缺少它时 `desktopFiles/canOpen` 与 `session/canOpenWorkspacePath` 都会 404，chamber 会判为待升级/非 dsh——这是能力边界，不是版本 floor 能修复的。

1. 环境要求 — systemd Linux、Node.js 满足 pin 的 dsh 运行期 `engines`（单源 = 仓库 `package.json` / `.nvmrc`；安装器与 CI 同判）、chamber桌面机器对该服务器的SSH访问
（密钥认证；桌面经SSH驱动 `systemctl`）。
2. 安装dsh（官方发行）：

   ```bash
   npm install -g @deepseek-ai/dsh
   dsh --version
   which dsh   # 记下安装路径（npm 全局，不在 /usr/bin）供下方 ExecStart 使用
   which node  # 记下 node bin 目录（nvm 托管，systemd 的 PATH 里没有）供下方 PATH 行使用
   ```

3. 用systemd持久化 — 两种形态任选，dsh均以非root运行、文件落在其家目录（默认 `$HOME/.dsh`，无需DSH_HOME）。

   形态A —— 系统单元（推荐）。 创建 `/etc/systemd/system/dsh.service`（root仅在装单元时用一次）：

   ```ini
   [Unit]
   Description=dsh web profile (remote instance)
   After=network.target

   [Service]
   Type=simple
   # 以你 SSH 登录的用户身份运行 dsh（把 <你的用户名> 换成实际账号）。
   # dsh 会把所有文件写到该用户自己的家目录（默认 ~/.dsh）——不需要
   # mkdir/chown，也不会有 root 属主文件。web profile 仅在 loopback 提供
   # dsh API + 前端。--port 与 --trusted-host 恒一致（127.0.0.1:<P>）：
   # 浏览器信任栅栏只认 chamber 隧道转发来的 Host 头（`dsh web` 是
   # `--profile web` 的硬别名，两者等价）。将 <DSH_PATH> 换成上面
   # `which dsh` 的路径 —— npm 全局安装位于用户的 npm prefix 下
   # （如 /usr/local/bin/dsh），不是 /usr/bin。
   User=<你的用户名>
   ExecStart=<DSH_PATH> --profile web --host 127.0.0.1 --port 30800 --trusted-host 127.0.0.1:30800
   Restart=on-failure
   RestartSec=3
   # dsh 是 node 脚本（shebang 为 `#!/usr/bin/env node`），而 systemd 默认
   # PATH 不含 nvm 的 node → 服务会以 status=127 崩溃重启（日志：
   # "/usr/bin/env: 'node': No such file or directory"）。将 <NODE_BIN> 换成
   # 上面 `which node` 的目录（如 /home/<你的用户名>/.nvm/versions/node/v22.22.3/bin）。
   # 注意：Environment= 是整行字面赋值、完全覆盖旧值，没有"追加到已有 PATH"
   # 的语法，ExecStart 内也不做变量展开——必须写全绝对路径。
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

   形态B —— 用户单元（完全无需root）。 无root时用用户单元：创建 `~/.config/systemd/user/dsh.service`——形状相同，没有 `User=` 行（以你自己身份运行）， `WantedBy=default.target`：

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
   # 为当前登录账号开启 linger。此步骤需 root 或 polkit 授权
   sudo loginctl enable-linger "$(id -un)"
   ```

   创建/管理 `--user` 单元不需root；无linger时用户管理器（连同服务）登出即停。 `loginctl enable-linger` 让它在开机时启动、登出后继续运行。

   归属规则。 运行用户只需有真实家目录：无需mkdir/chown，不会出现"root写的文件我的用户读不了"。账号三选一：

   - 你的登录用户（形态A）：`User=<你的用户名>`，家目录本就是你的。
   - 专用服务账号（更安全）：`sudo useradd --system --create-home dsh` 建号（`useradd --system` 默认不创建家目录，必须加 `--create-home`），再设 `User=dsh` / `Group=dsh`，dsh用其 `~/.dsh`。
   - root：可行但不推荐——dsh写到 `/root/.dsh`，归root，你的用户不可读。

   形态B的注意点：chamber桌面的systemd起停按钮驱动系统管理器（`systemctl ...` 不带 `--user`，设计02 §3.9），看不到用户单元——请在服务器上用 `systemctl --user` 管理。 隧道/连接不受影响；要用桌面按钮请用形态A。

   服务崩溃重启先看日志（`journalctl -u dsh`；用户单元 `journalctl --user -u dsh`）： `status=127` + `/usr/bin/env: 'node': No such file or directory` 说明PATH行未含实际node bin目录。

   `--host 127.0.0.1`（loopback绑定）是刻意为之：chamber桌面经自身SSH隧道访问，不额外 暴露攻击面。要从其他机器直连30800（绕过隧道）才改为 `--host 0.0.0.0`——且必须配套真实鉴权 （v1实例匿名）或反向代理前置。

4. 从chamber桌面接入 — 连接设置页支持三种可达组合：`gateway × ssh`、`gateway × http`、`dsh × ssh`；`dsh × http` 被禁用（browser-auth 门，见上），添加表单默认 `gateway × ssh`（端口 30801）。填端点；SSH可配user/SSH端口/systemd服务与可选密码，Gateway可独立配置token和/或Unicode登录密码，HTTPS可选SPKI pin。SSH由桌面接管 `ssh -N -L` 与按需systemd；HTTP由 主进程直连，renderer只见同源反代。`dsh × ssh` 仅适用于不带 browser-auth 门的远端 dsh——带门远端请改用 Gateway 目标。单元形态遵循设计02 §3.9，契约见03 §2.2 / 17 §9。若设置页提示远端仍是上一代宿主代次，按上条先升级远端 dsh，连接会自动恢复；这不是 SSH 凭据/端口问题。

---
