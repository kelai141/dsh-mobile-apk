# 附件交付、通知和离线编辑恢复

下文的 `files/` 与 `cache/` 都是应用私有目录。日志和恢复文件可能带有文件名、会话信息或用户作答，排查时只记录状态、计数和脱敏后的标识。

## 附件与拍照

| 边界 | 成功条件 | 中断后处理 |
|---|---|---|
| 工作区复制 | `FileIncoming.stageIncoming` 在同一目录内完成有界写入和同步，用硬链接原子发布完整文件。同名的外部来件会另取名字 | 失败只移除自己的临时副本。复制、入队和实际投递期间清理任务让路 |
| 普通来件 | `workspaces/incoming/.pending-notify.ndjson` 完成原子替换 | 清单不可读或有畸形行时停止改写。未能入队的文件移入同目录 `.undelivered/` 并提示用户重选。文件系统连改名都不允许时，保留原路径，进程内清扫会跳过它 |
| 待投递附件 | 读取快照、投递和提交分开执行。只有拿到有效回执的条目才能从最新清单中删除 | 一个调度器合并启动和来件唤醒，短时重试预算 20 秒、间隔 4 秒，退避期间由清单保护文件。超时不删清单，下一次冷启动再次投递 |
| 等待相机返回 | `files/.photo-pending-v2.json` 保存发起请求的身份和目标会话 | 未确认拍摄成功时绝不主动发送。取消清理本次内容，超时的非空原图进入已有的有限保留区 |
| 相机确认成功 | 等待记录原子改名为 `files/.photo-captured-v2-<requestId>.json`，独立于下一次拍摄 | `PhotoCaptureController` 在恢复时核对请求、目录和文件名，再从已经发布的工作区副本、转码成品或原图继续。系统可能回收尚未移入工作区的缓存 |
| 拍照入队 | `files/.camera-incoming-v2.ndjson` 持久记录原来的请求和会话。完成后才删除移交记录和原图 | 重放始终使用相同请求、相同目标和 `workspaces/incoming/.camera-v2/photo-<requestId>.jpg`。引擎只确认与原请求匹配的 `queued` 或 `draft-ready`。普通分享的旧协议没有同等的远端去重保证 |

工作区根目录是 `files/home/.dsh/workspaces/incoming`。外部分享沿用强制新草稿语义，悬浮窗按既有目标会话及请求号查询接收结果。启动页面和划走任务不等待附件 HTTP。导出到系统下载目录时，只有 MediaStore 恰好发布一行才报告成功，失败仅尝试清理本次创建的行。

## 通知

- 动作广播在后台向 `files/notify-decisions.ndjson` 追加并同步，再登记去重。入账失败保留原交互并提示重试。清单缺失、损坏和暂时不可读分别处理，后两者禁止压缩。
- 领取时核对完整的当前记录并写入 `posting`。同一记录在广播、流就绪、定时器三路并发下只有一次网络投递。中途丢失进程时，下次启动把遗留的 `posting` 标为 `unconfirmed`，提示用户回到会话核对。没有匹配回执时不自动重发。明确尚未送出的失败保留退避和手动重试。
- 通知偏移和文件身份一起提交。消费包含 256 KiB 的普通读取块和至多 1 MiB 的跨块拼接。半行等待续写。超长通知整行流式保存到 `files/.notify-oversize/` 后才能推进偏移，保存失败时重试原偏移。该目录用于异常内容的私有留存，未经核对不要自动重放。
- 实时进度按换行消费，异常超长行会记日志并跳过。悬浮窗后台解析，主线程每轮最多处理 32 条，约 4 毫秒后让出，后续事件按序进入下一帧。通知决策日志单独管理。
- 插件按 UTF-8 字节计量。每个写入通道最多保留 512 KiB 或 2048 条记录，优先保留终态。写失败时独立退避 0.5 至 30 秒。达到上限可能丢弃消息并告警，进程退出只能尽力写入内存余量。

## 目录与清单

目录请求绑定创建它的 WebView 文档。系统授权、选择、取消、结果回调和五分钟超时都在主线程结算，实际写探测在后台完成。重载后旧探测和旧启动器不能完成新请求。

离线插件管理只允许修改可唯一定位的第三方条目。`OfflinePatchCommit` 串行读取和发布，对齐直接字段的缩进与行号，校验临时文件及其他条目不变，再复读原文件确认没有变化。该互斥只覆盖本进程的离线编辑，不替代外部进程的写入协调。

## 回归入口

- `FileIncomingCleanupTest`、`PhotoPendingRecoveryTest`、`ForegroundEngineBootTest` 和 `IncomingDeliveryAndExportPreflightTest` 覆盖复制冲突、慢投递、恢复和导出发布。
- `NotifyDecisionQueueRetryTest`、`NotifyTailWithoutNewlineTest`、`OverlayV2IntegrationTest` 和插件的 `notification-batching.test.mjs` 检查恢复、字节边界和调度。
- `DirectoryPickStateTest` 和 `PluginPatchOfflineTest` 检查迟到回调及并发改写。
- 平台集成仍需在 Android 上验证真实提供者、权限设置返回、相机进程回收、通知交互、引擎回执及清理时序。
