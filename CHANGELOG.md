# 更新记录

## 0.4.0 · 2026-12-07

- 已读通知的默认保留时间从 30 天调整为 7 天，并支持配置：插件配置新增 `readRetentionDays`（1–365，整数，默认 7），设置页「通知与手机推送」新增「已读通知保留天数」输入框，保存后重启插件生效；通知中心底部显示当前保留天数。
- 通知中心（铃铛弹层）新增「全部 / 仅未读」切换：仅未读时列表和翻页由宿主按 `read_at IS NULL` 过滤（`notifications/list` 查询新增可选布尔字段 `unread`），铃铛未读数、横幅、「全部标为已读」和「清除已读」仍针对整个收件箱。
- 兼容性：`list` 响应新增 `unreadOnly` 字段，`phoneConfig` / `savePhone` 的 `readDays` 字段为新增项，旧调用方不受影响。
- 设置页「通知与手机推送」的字体与官方设置页统一：正文 14/22、标题 16/24、字段标签 13/500、说明 12/18，全部取自主题的 `--dsw-font-*` token，跟随用户在「通用」里选择的正文字体；不再写死 `sans-serif` 回退，触屏设备输入框保持 16px 以避免聚焦放大。

## 0.3.1 · 2026-12-07

- 修复：凭据存储在本插件之后注册时，手机通道会一直显示"未配置"、设置页保存 topic 失败（报"没有凭据存储"）。现在凭据服务按需解析，并在它注册后自动加载 topic；`credentials/record-updated` 监听不再依赖启动时是否已有凭据服务。

## 0.3.0 · 2026-12-05

- 通知分三个级别：`info`（默认）只进 WebUI 收件箱；`notify` 同时推送到手机；`alarm` 以闹钟方式推送到手机（ntfy urgent 优先级，铃声和振动由 ntfy App 的 Max 渠道决定）。
- 新增手机推送通道：宿主把 `notify`/`alarm` 级别的通知以 ntfy JSON 格式发布到 `https://ntfy.sh`（或设置页填写的自建服务器，可带访问令牌）；手机点「知道了」会调用 DSH 的 `/notifications/ack/<token>` 把该通知标为已读并停止重复。
- `dsh-notify send` 新增 `--level info|notify|alarm`、`--at ISO8601`（由 ntfy 服务端定时，DSH 关机也会响）、`--repeat 秒x次数`（仅 alarm，响到确认为止）；只给 `--at` 默认 `notify`，只给 `--repeat` 默认 `alarm`。`dsh-notify` Skill 同步说明按用户措辞选择级别的规则。
- 设置页新增「通知与手机推送」：启用开关、ntfy 服务器、topic（即密码，掩码显示）、访问令牌、免打扰时段与时区、「知道了」回调地址，以及 notify / alarm 两个测试按钮。免打扰时段内 `notify` 只进收件箱，`alarm` 照常响。
- 收件箱每条通知显示级别标签和手机投递状态：已推送、等待推送、定时推送、推送失败（含错误原因）、免打扰未推送、未配置手机推送。发送失败按 5s / 15s / 60s / 5min / 15min 退避重试，4xx 视为永久失败。
- 数据库原地升级到 v3：`notices` 增加 `level` 列，新增 `deliveries` 表；原有通知、已读状态、去重键和收件箱标识保留。

升级要求：topic 和访问令牌保存在 profile 凭据记录 `dsh-plugin-notifications/phone`；新增 peer 依赖 `@deepseek-ai/schemastery` 与 `@deepseek-ai/dsh-credentials`，以本地目录链接安装时需在插件目录的 `node_modules/@deepseek-ai/` 下提供（可软链到 DSH 安装目录）。

## 0.2.0 · 2026-12-01

- 自动清理：已读通知保留 30 天后删除，收件箱最多 1000 条，超出时先删最早的已读；通知中心可一键清除已读；去重键在通知删除后仍保留 180 天墓碑。

## 0.1.0 · 2026-11-25

- 首个版本：profile 通知中心（铃铛、横幅、跨浏览器已读同步）、`dsh-notify` CLI 与 Skill。
