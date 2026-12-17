# Copilot Session Watchdog

GitHub Copilot 桌面端的本地会话扩展。使用宿主提供的 `@microsoft/copilot-sdk`，无需在插件目录执行 `npm install`。不包含个人会话配置，默认不监控任何会话、不自动发送消息。

## Windows 安装（预览）

1. 解压 ZIP，进入含 `extension.mjs` 的文件夹，在该目录打开 PowerShell。若已有同名安装，先备份其本机配置，不要覆盖正在使用的版本。
2. 在全新安装时执行：

```powershell
$dest = Join-Path $HOME '.copilot\extensions\copilot-session-watchdog'
if (Test-Path -LiteralPath $dest) { throw '目标已存在，请先备份并移走旧版本' }
New-Item -ItemType Directory -Path $dest -Force | Out-Null
Copy-Item -Path .\*.mjs, .\*.py, .\settings.example.json, .\README.md -Destination $dest -ErrorAction Stop
Copy-Item "$dest\settings.example.json" "$dest\settings.local.json"
notepad "$dest\settings.local.json"
```

3. 按下一节配置本机会话，保存为 UTF-8。重启应用并恢复有关会话，或在各会话中重新加载扩展。可请 Copilot 查看 `copilot-session-watchdog` 的加载状态与日志。若使用自定义 Copilot 配置目录，请相应修改安装路径。

Windows 尚未实机验证。会话与工具静默检测、错误分类、重试和直属上报依赖桌面端 SDK。桌面提醒尝试使用 Windows PowerShell 与系统托盘气泡，可能受通知设置影响。**时间戳浮层和独立进程心跳观察器仅支持 Linux**，Windows 不会启动它们。不同电脑独立运行，不能跨设备路由告警。

## 本机配置

仅修改安装目录的 `settings.local.json`，不要发布它。缺少该文件时使用 `settings.example.json`。将 `sessions` 替换为以下结构，用各机器真实的 SDK 会话 ID 替换示例键和上级 ID。可在相应会话中请 Copilot 只读确认 `session.start` 的 `data.sessionId`。不需要分享会话记录。

```json
{
  "WORKER_ID": { "name": "Worker", "parentSessionId": "MANAGER_ID" },
  "MANAGER_ID": { "name": "Manager", "parentSessionId": "ROOT_ID" },
  "ROOT_ID": { "name": "Root", "parentSessionId": null }
}
```

- `watchdog`：运行中的会话、工具默认分别在 15 分钟无进展时提醒，仅提醒不重启。等待人工输入、审批时暂停，停止或空闲时解除计时。时间参数为 `silenceMinutes` 和 `toolSilenceMinutes`，最小 1 分钟。
- `alerts`：默认关闭，仅桌面通知。开启前确认允许本机 SDK 跨会话通信。SDK 在同一配置目录下的已加入会话之间开放发现和通信，并非仅限于配置中的上下级。扩展只向指定直属上级投递告警，不主动启用创建或关闭权限。上级用 `reply_alert` 选择 `take`、`resolved` 或 `escalate`。离线或 5 分钟未接管时通知桌面。上级须已在同一机器运行。告警状态保存在 `~/.copilot/reply-alerts`，不随包发布。
- `retry`：默认关闭。开启后，部分临时模型故障在满足空闲、无工具副作用等条件时以 2/5/10 分钟退避，并遵守更长的服务端等待提示。可能产生模型费用。遇到策略拒绝、额度或认证问题不自动重试。
- `timestamps`：默认关闭。Linux/X11 可选开启；支持英文辅助功能标签及有足够左侧留白的聊天界面。该浮层不受 `sessions` 白名单限制。

## Linux 安装

将整个目录复制到 `~/.copilot/extensions/copilot-session-watchdog/`，复制 `settings.example.json` 为 `settings.local.json` 再配置。使用系统 Python 3、用户级 systemd、`notify-send`；时间戳另需 `flock`、GTK 3、PyGObject、AT-SPI 和 X11 合成器。监控启用时共享一个临时用户服务；每分钟刷新一次心跳，每 30 秒检查一次。最后一个登记会话退出后自动停止。

## 测试与发布

在安装了 Node.js 22 或更新版本的环境中运行 `node --test supervisor.test.mjs`。测试使用模拟会话，不发送真实消息。发布时将本目录内容置于仓库根目录，确保 `extension.mjs` 位于根目录；只发布模板，不提交本机设置、日志或告警记录。卸载时退出应用，移走本扩展目录，再启动应用。
