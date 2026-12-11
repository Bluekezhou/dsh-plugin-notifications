---
name: dsh-notify
description: 使用已有 Bash 和 dsh-notify CLI 向当前 DSH profile 的 WebUI 通知中心发送显式、跨会话、持久化通知；notify/alarm 级别会同时推送到用户手机（ntfy），alarm 支持定时与重复响铃。仅在用户要求通知、提醒或闹钟，或已授权任务达到提醒条件时投递。
---

仅在用户要求通知，或已授权的任务达到提醒条件时投递。不要把工具输出、日志、密钥或未经审查的外部正文原样发成通知。通知会出现在此 profile 的 WebUI 通知中心，而非当前对话；`notify` 和 `alarm` 级别还会推送到用户的手机。退出码 0 不代表用户已读。插件不增加 Agent 工具。

## 调用

DSH 每次 Bash 调用是独立 shell。把以下命令选择段与实际发送命令放在**同一次** Bash 调用中；若 `PATH` 没有安装命令，使用当前 profile 的已安装包。不要猜测其他 profile，也不要以写数据库、curl TCP 端点或扩大 Bash 权限代替失败的投递。

```bash
if command -v dsh-notify >/dev/null 2>&1; then
  notify=(dsh-notify)
else
  : "${DSH_PROFILE_DIR:?需要当前 DSH profile}"
  notify=("${DSH_NODE_EXECUTABLE:-node}" "$DSH_PROFILE_DIR/node_modules/dsh-plugin-notifications/bin/dsh-notify.js")
fi
"${notify[@]}" send --title '构建完成'
```

`send` 只要求 `--title`（非空、最多 200 个 UTF-16 码元）。可选 `--body`（最多 4096）、`--url`（不含凭据的绝对 HTTPS 链接、最多 2048，手机上点通知会打开它）、`--dedupe-key`（同一 profile 内的稳定事件键、非空且最多 256）、`--level`、`--at`、`--preview-minutes`、`--repeat`（见下）、`--json`（机器可读回执）。动态参数用 Bash 双引号传递，值可能以 `--` 开头时用 `--title="$title"`；不要使用 eval。省略去重键表示每次发送创建一条新通知。

## 级别：决定响不响手机

| `--level` | WebUI | 手机 | 用户的措辞 |
|---|---|---|---|
| `info`（默认） | 铃铛 + 横幅 | 不推送 | 没特别说；周期性检查；监控未命中；日志汇总 |
| `notify` | 同上 | 提示音 + 短振动 | 「通知我」「完成后告诉我」「有结果告诉我」 |
| `alarm` | 同上 | 闹钟：urgent 横幅 + 长振动 + 用户设置的闹钟铃声 | 「提醒我」「叫我」「闹钟」「到点响」 |

- 拿不准就降一级；升一级要用户明说。监控、轮询、进度类一律 `info`，否则用户会把手机静音，真正的闹钟也跟着失效。
- 免打扰时段内 `notify` 只进 WebUI，`alarm` 照常响。
- 手机通道未配置时，`notify`/`alarm` 仍进入 WebUI，收件箱显示「未配置手机推送」或「手机推送失败」；这不是投递失败，不要反复重发。

## 定时与重复

- `--at ISO8601`：带时区的绝对时间，如 `--at '2026-12-06T07:00:00+08:00'`。手机端由 ntfy 定时，ntfy 接收预约后 DSH 可关机（ntfy.sh 最长 3 天）；若还在本机等待投递则需要宿主在线。只给 `--at` 不给 `--level` 时按 `notify` 发。WebUI 默认在到点前 15 分钟才在列表中静默展示，创建时可用 `--preview-minutes N` 单独设置这条消息的提前量（仅配合 `--at`，整数 0–10080），无需修改全局设置。用户未指定时省略；设为 0 则不提前展示。到点才计未读并在在线页面提示。
- `--repeat 秒数x次数`：只能配合 `--level alarm`，如 `--repeat 60x10`：首次响后每 60 秒再推一次，最多 10 次；用户点「知道了」或在 WebUI 标为已读即停止。DSH 宿主须在线。只给 `--repeat` 时按 `alarm` 发。

```bash
"${notify[@]}" send --title '起床' --body '该起床了' \
  --level alarm --at '2026-12-06T07:00:00+08:00' --preview-minutes 5 --repeat 60x3 \
  --dedupe-key="alarm:2026-12-06:getup" --json
```

## 周期检查

例如发布监控：只有当实际 npm 查询确认了符合任务条件的 RC 时，才把上例发送命令换成下列命令；`version` 是已验证的版本。不要把检查时间、随机数或会话 ID 放进键值。

```bash
"${notify[@]}" send \
  --title="DSH 新 RC：${version}" \
  --body 'npm 已发布新版本，点击查看详情。' \
  --url="https://www.npmjs.com/package/@deepseek-ai/dsh/v/${version}" \
  --dedupe-key="npm:@deepseek-ai/dsh:rc:${version}" --json
```

- 退出码 `0`：标准输出含 `created` 或 `already_exists` 与原通知 ID。二者均表示已持久化；如果本来是一回性提醒，这时才能暂停监控。
- 退出码 `1`：当前 profile 或 socket 不可用、超时、存储错误或回执不确定。不要声称已送达，不暂停任务，下轮用同一个去重键重试。
- 退出码 `2`：参数无效。修正参数；不要对错误参数循环重试，不暂停任务。错误信息在 stderr。
