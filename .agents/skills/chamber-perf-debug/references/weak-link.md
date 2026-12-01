# 采集弱网交互指标

## 整形实际传输链路

准备两个隔离的 dsh 来源。A 保持正常，B 经过本机 TCP 代理进入实际的 `sshd` 并沿正常 SSH 转发到 dsh。用同一固定监听端口分别跑直通和整形。B 的连接配置使用代理监听端口作为 SSH 端口，dsh 的远端端口沿用原设置。沿原来的 SSH 主机密钥校验接入，确认隔离配置的 `known_hosts` 匹配新的 `host:port`。HTTP 来源可在监听 loopback 的测试入口上做同样整形，保留协议和来源认证。 [隔离 OpenSSH 夹具](../../../../scripts/gui-acceptance/fixtures/ssh-fixture.mjs)

```sh
# 两种模式分别运行。目标端口是隔离 sshd 的真实监听端口
node .agents/skills/chamber-perf-debug/scripts/shape-link.mjs \
  "${chamber_destination_port:?}" "${chamber_proxy_port:?}" 0 0 0
node .agents/skills/chamber-perf-debug/scripts/shape-link.mjs \
  "${chamber_destination_port:?}" "${chamber_proxy_port:?}" 190 48 20
```

代理只监听 loopback，目标与监听端口必须不同。参数随后依次为单向附加延迟 ms、下行和上行 KiB/s。上例为附加往返 380 ms、下行 48 KiB/s、上行 20 KiB/s。带宽作用于经过 socket 的字节，SSH 压缩与加密都会影响应用数据的实际速率。记录参数和观察到的 RTT/吞吐。延迟与限速需要拆开归因时可先跑 `190 0 0`，再跑 `0 48 20`。观察恢复时，可仅停止 B 的代理，记录断开与恢复时间，再用同样的监听端口启动，观察旧连接是否按新代际重连。

用单独的 loopback HTTP 端点校准代理。对同一个请求，直通与整形的 `time_starttransfer` 差值用来估计附加往返时间。用几百 KiB 的响应减少首个 4 KiB 发送粒度对吞吐的影响，下载 KiB/s 可用 `size_download / (time_total - time_starttransfer) / 1024` 估算。`time_connect` 测建立本地代理连接的耗时。

```sh
# 在一个终端启动一个只含测试文件的端点
chamber_calibration_dir=$(mktemp -d /tmp/chamber-link-cal.XXXXXX)
dd if=/dev/urandom of="$chamber_calibration_dir/probe.bin" bs=1024 count=256
python3 -m http.server "${chamber_calibration_http_port:?}" \
  --bind 127.0.0.1 --directory "$chamber_calibration_dir"
# 另用代理连接该 HTTP 端口，之后从单独终端请求代理的端口
curl -fsS -o /dev/null \
  -w 'connect_s=%{time_connect} first_byte_s=%{time_starttransfer} total_s=%{time_total} bytes=%{size_download}\n' \
  "http://127.0.0.1:${chamber_calibration_proxy_port:?}/probe.bin"
```

## 分解等待时间

记录 `sourceId`、`sessionId`、请求或连接代际及终止原因。用页面 `performance.now()` 算本页耗时，用 `performance.timeOrigin + mark` 与 sidecar、夹具和上游日志对齐。跨主机阶段优先用各自时钟在本地算时长，按请求或连接标识拼起来。记录 WebSocket 的开帧和响应载荷，在本地解析或正文挂载前后各留一拍。

| 指标 | 取法与下一步 |
|---|---|
| 页面排队 `queuedMs` | 从入队到取得 slot 或 `unscheduled`。看 `unscheduled` 具体原因、各 lane 在飞数和每来源排队。Web Inspector 用 `globalThis.__dshChamberHttpBudget?.()` 在前后各留快照，它的分位数只统计正等待，同时比 `zeroWaitGrants`。精确对照用每请求时间 |
| 派发到首字节或开帧 | HTTP 按 request start → first byte。journal 用订阅/恢复请求 → 收到第一份可解码的 opening。carrier 建连耗时另记，区分请求是否重试或跨连接 |
| 传输和解析 | HTTP 为首字节 → 完整响应结束，再量解码和解析。单条 journal 开帧整包交付时，记录宿主发帧及客户端拿到完整消息，再量客户端解码。已有样本可在计时窗外用 `TextEncoder().encode(payload).byteLength` 取 UTF-8 字节，`payload.length` 是 UTF-16 code units，链路字节另采 |
| 正文与输入 | 点击 → 正文 DOM 首帧、点击 → 单次真实输入被目标草稿接受。分别记录首键归属、恢复后草稿和历史游标 |
| 恢复 | 从重启代理到 carrier 就绪、首个成功请求、目标会话可读各记一项。记录重试次数、过期请求是否取消、失败期间健康来源的同类操作延迟 |

用正常链路和整形链路对比同一会话，分别跑普通历史与单条大记录。若首字节按 RTT 变化，追 carrier 或服务端等待。若大小和带宽可以解释大部分时间，优先追宿主首包和大记录。若收包后仍迟迟无正文，转查 WebContent 解析、装配、布局。若 A 也变慢，先确认 A 仍走直通，再试只暂停 B 的后台负载。若 A 的 `queuedMs` 随之下降，检查每来源并发预算及旧连接代际释放。 [HTTP 预算读数](../../../../packages/dsh-chamber-client-core/src/http-budget.ts) · [远程事实来源](../../../../packages/renderer/src/source-mux-facts.ts) · [journal 进度链路](../../../../packages/dsh-api-gateway/src/client/journal-stream.ts)

## 验证与交付

历史样本中，真实双 SSH 原生窗口在名义 380 ms RTT、下行 48 KiB/s 下，草稿 301 ms 接受输入，正文 7.353 s 才出现。草稿留存证明冷开期间输入已经可用。独立的上游协议试验测得全量首包 7.079 s、8 KiB 预览 0.927 s，另量固定游标的完整恢复。将预览收益归在首个可读内容，同时单报完整历史到达和一致性。如涉及新的宿主能力，旧宿主的请求次数、重连和分页单独复测。反代的 502 和 `socket hang up` 先按失败日志归档，定位到 SSH、代理还是宿主需要两端观测。 [首开与探测语义](../../../../docs/design/client/09-client-plugin-runtime-loading.md#36-vendor-源码补丁集构建期改写)
