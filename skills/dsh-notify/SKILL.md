---
name: dsh-notify
description: 使用已有 Bash 和 dsh-notify CLI 向当前 DSH profile 的 WebUI 通知中心发送显式、跨会话、持久化通知，适用于用户要求通知或定时任务命中提醒条件。不发送飞书或系统推送。
---

仅在用户要求通知，或已授权的任务达到提醒条件时投递。不要把工具输出、日志、密钥或未经审查的外部正文原样发成通知。通知会出现在此 profile 的 WebUI，而非当前对话；退出码 0 不代表用户已读。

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

`send` 只要求 `--title`（非空、最多 200 个 UTF-16 码元）。可选 `--body`（最多 4096）、`--url`（不含凭据的绝对 HTTPS 链接、最多 2048）、`--dedupe-key`（同一 profile 内的稳定事件键、非空且最多 256）、`--json`（机器可读回执）。动态参数用 Bash 双引号传递，值可能以 `--` 开头时用 `--title="$title"`；不要使用 eval。省略去重键表示每次发送创建一条新通知。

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
