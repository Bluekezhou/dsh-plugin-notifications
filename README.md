# DSH 通知中心

将跨会话通知保存在当前 DSH profile。打开 Web 界面后，从会话右上角工具栏的铃铛查看未读和历史记录，通知中心默认显示未读和已进入预览窗口的定时提醒，可切换「全部 / 未读和待提醒」，选择会在当前浏览器记住。横幅仅提示在线时的新通知；点 × 或等待 7 秒即可收起，不影响未读状态。刷新页面或重连不会重弹历史未读。关闭网页不会丢掉新通知；投递时 DSH 宿主必须运行。

`notify` 和 `alarm` 级别的通知会同时推送到手机（ntfy），`alarm` 可以定时、重复响铃，直到你点「知道了」。插件不发送飞书消息、浏览器系统推送或聊天回复。

## 发送一条通知

在当前 profile 的 Bash 中执行：

```bash
dsh-notify send --title '构建完成'
```

如果 PATH 没有命令，用已安装包调用（仍须在同一 profile 下运行）：

```bash
"${DSH_NODE_EXECUTABLE:-node}" "${DSH_PROFILE_DIR:?}/node_modules/dsh-plugin-notifications/bin/dsh-notify.js" send \
  --title '构建完成' --body '点击查看构建记录。' \
  --url 'https://example.org/builds/42' --dedupe-key 'build:42' --json
```

`--title` 是唯一必填项。链接仅允许无凭据的 HTTPS URL。`--json` 输出 `{"status":"created","id":1}` 或 `{"status":"already_exists","id":1}`（ID 为示例）。去重键在当前 profile 内生效：同一键不覆盖原记录，也不再次提醒。退出码 0 表示记录已提交，而非用户已读；1 表示操作失败或无法确认，2 表示输入无效。需要重试时请复用相同去重键。Agent 可加载 `dsh-notify` Skill；插件不增加 Agent 工具。

创建仅在 WebUI 提醒的定时消息时，可以只为这一条指定提前量。例如，14:30 起列表可见，15:00 才提醒：

```bash
dsh-notify send --title '开会' --level info --at '2027-01-15T15:00:00+08:00' --preview-minutes 30
```

## 级别：WebUI 还是手机

| `--level` | WebUI | 手机 |
|---|---|---|
| `info`（默认） | 铃铛 + 横幅 | 不推送 |
| `notify` | 同上 | 提示音 + 短振动 |
| `alarm` | 同上 | urgent 横幅 + 长振动 + 你在 ntfy App 里设置的闹钟铃声 |

收件箱每条通知都显示级别和手机投递状态（已推送 / 等待推送 / 定时推送 / 推送失败 / 免打扰未推送）。通知中心顶部的「全部 / 未读和待提醒」开关默认停在「未读和待提醒」，只过滤列表和翻页；选择保存在当前浏览器的 `localStorage` 里，刷新后沿用，同一浏览器的其他标签页同步跟随。铃铛未读数、横幅和「全部标为已读」始终针对整个收件箱。

## 手机推送

1. 手机装 ntfy App（Android 用 [ntfy-android Releases](https://github.com/binwiederhier/ntfy-android/releases) 的 `fdroid-release.apk` 或 F-Droid；iOS 用 App Store），订阅一个难猜的 topic。topic 就是密码，不要用有意义的词。
2. Android 开 ntfy 的 Instant delivery（前台服务），系统里允许自启动、省电无限制、锁定后台；在 ntfy 的 Channel settings 里把 **Max** 渠道的铃声改成闹钟音、振动选长 pattern，需要穿透勿扰时开 Override Do Not Disturb。
3. DSH 网页 **设置 → 通知与手机推送**：打开「启用手机推送」，填 topic（自建服务器再填地址和令牌），点「发送 alarm 测试」。

推送经由 `https://ntfy.sh`（或你填的服务器）中转，消息明文经第三方，不要在通知里放密钥；要内容不经过第三方就自建 ntfy。

- `--at '2026-12-06T07:00:00+08:00'`：手机推送配置好且 ntfy 已接收预约后，DSH 关机也不影响该次手机提醒（ntfy.sh 最长 3 天，自建可调）；尚未交给 ntfy、仍在本机等待的提醒则需要宿主在线。只给 `--at` 时按 `notify` 发。WebUI 默认在到点前 15 分钟才允许在列表中预览，不弹横幅、不计未读。创建时加 `--preview-minutes 30` 表示仅这条消息提前 30 分钟可见。取值为 0–10080 的整数，须与 `--at` 同用；设为 0 则不提前展示。到了指定时间才计为未读，并在在线页面提示。这个设置不改变手机推送时间。
- `--repeat 60x10`（仅 `--level alarm`）：首次响后每 60 秒再推一次，最多 10 次，直到你在手机上点「知道了」或在 WebUI 标为已读。重复由 DSH 宿主执行，宿主须在线。
- 「知道了」按钮访问 DSH 的 `/notifications/ack/<token>` 地址，手机必须能连到该地址（同一内网或 VPN）；「知道了回调地址」留空用 DSH 原生地址，远程 HTTPS 网关有登录墙，按钮回调用原生地址。
- 免打扰时段（设置页填 HH:mm 和时区）内 `notify` 只进 WebUI，`alarm` 照常响。
- 每次推送前重新读取队列，等待其他请求期间已读、取消或删除的通知不再发送。已发出的 HTTP 请求以及已交给 ntfy 的定时推送无法撤回；请求期间标为已读，返回后不会重新安排重试或重复响铃。
- 发送失败按 5s / 15s / 60s / 5min / 15min 退避重试；4xx 为永久失败并显示在收件箱里。

## 自动清理

宿主在启动时、每次投递后以及每小时检查一次通知：

- 已读通知在标为已读后默认保留 7 天，到期删除；未读通知不按时间删除。保留天数可在 **设置 → 通知与手机推送 → 已读通知保留天数** 调整（1–365，对应插件配置 `readRetentionDays`），通知中心底部显示当前值。
- 每个 profile 最多保留 1000 条通知。超出上限时先删除最早的已读通知，仍超出时再删除最早的未读通知。
- 通知中心的「清除已读」按钮会在确认后立即删除全部已读通知。

删除不可撤销。已删除通知的去重键会再保留 180 天（最多 10000 个），期间用同一键重试仍返回原 ID 和 `already_exists`，不会再次提醒。通知 ID 只增不减，删除后不会被复用。从 0.1.x / 0.2.x 升级时，宿主会原地迁移数据库，保留原有通知、已读状态、去重键和收件箱标识。

## 安装与验证

在 DSH 的插件管理界面添加此项目的本地目录。需要支持 `node:sqlite` 的 Node 运行时、Unix 域套接字和当前用户拥有的 profile 目录。宿主将数据库和 socket 放在 `$DSH_PROFILE_DIR/notifications/`；发送方必须能访问该目录。不提供匿名 HTTP 写入口，也不要通过更改目录权限来绕过隔离。topic 和令牌保存在 profile 的凭据记录 `dsh-plugin-notifications/phone`，不写入插件配置。

运行 `npm test` 检查实现，运行 `npm pack --dry-run` 检查分发内容。实际部署后以同一去重键投递两次，确认回执 ID 一致；关闭页面后再投递一条，重开后核对未读数，在一个标签页标为已读并在另一个标签页核对。独立定时任务必须在它自己的 Bash 中取得成功回执，不能以交互会话的结果代替。
