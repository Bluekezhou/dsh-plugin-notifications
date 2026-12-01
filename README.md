# DSH 通知中心

将跨会话通知保存在当前 DSH profile。打开 Web 界面后，从会话右上角工具栏的铃铛查看未读和历史记录。横幅仅提示在线时的新通知；点 × 或等待 7 秒即可收起，不影响未读状态。刷新页面或重连不会重弹历史未读。关闭网页不会丢掉新通知；投递时 DSH 宿主必须运行。插件不会发送飞书消息、浏览器系统推送或聊天回复。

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

## 自动清理

宿主在启动时、每次投递后以及每小时检查一次通知：

- 已读通知在标为已读 30 天后删除；未读通知不按时间删除。
- 每个 profile 最多保留 1000 条通知。超出上限时先删除最早的已读通知，仍超出时再删除最早的未读通知。
- 通知中心的「清除已读」按钮会在确认后立即删除全部已读通知。

删除不可撤销。已删除通知的去重键会再保留 180 天（最多 10000 个），期间用同一键重试仍返回原 ID 和 `already_exists`，不会再次提醒。通知 ID 只增不减，删除后不会被复用。从 0.1.x 升级时，宿主会原地迁移数据库，保留原有通知、已读状态、去重键和收件箱标识。

## 安装与验证

在 DSH 的插件管理界面添加此项目的本地目录。需要支持 `node:sqlite` 的 Node 运行时、Unix 域套接字和当前用户拥有的 profile 目录。宿主将数据库和 socket 放在 `$DSH_PROFILE_DIR/notifications/`；发送方必须能访问该目录。不提供匿名 HTTP 写入口，也不要通过更改目录权限来绕过隔离。

运行 `npm test` 检查实现，运行 `npm pack --dry-run` 检查分发内容。实际部署后以同一去重键投递两次，确认回执 ID 一致；关闭页面后再投递一条，重开后核对未读数，在一个标签页标为已读并在另一个标签页核对。独立定时任务必须在它自己的 Bash 中取得成功回执，不能以交互会话的结果代替。
