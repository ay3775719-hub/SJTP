# Muse AI 找图 · Phase 1 接入与验收

## 工作台接口

调用入口是 `museApi.hunt`。界面只传共享类型定义的普通数据。事件处理器使用闭包，例如 `onClick={() => void museApi.hunt.resumeTask(task.id)}`。

| 场景 | 调用 | 预期 |
| --- | --- | --- |
| 一句话启动 | `createAndStart({ prompt: '找户外山景，排除拼图' })` | 立即返回任务，异步规划、发现、筛选、发布 |
| 先看草案 | `planPrompt({ prompt, savePolicy: 'stage_all' })` | 返回带计划的 draft，失败或暂停时检查 state |
| 调整草案并确认 | `updateTaskConfig(taskId, patch)`，再 `createAndStart({ taskId })` | 复用已有计划 |
| 多链接 | `createAndStart({ links, folderId, createGroupSubfolders: true })` | 直接读取作品，省去搜索。可同时传 prompt 添加主题约束 |
| 接收当前页 | `createAndStart({ mode: 'current_page' })` | 创建等待扩展提交的草案。也可省略 taskId，由扩展提交时创建 |
| 列表、详情 | `listTasks()`、`getTaskDetail(taskId)` | 返回汇总及组、条目。封面只用于判断主题，正式素材计数只含 media |
| 暂停与结束 | `pauseTask`、`resumeTask`、`stopTask`、`archiveTask`、`deleteTask` | 传 taskId。删除任务不删除已入库素材 |
| 人工复核 | `approveGroup(groupId)`、`rescueItems(itemIds)`、`rejectItems(itemIds)` | 回收站同哈希留待审，用户恢复原素材后可重试 |
| 状态与维护 | `getCapabilities()`、`cleanupExpiredCache()` | 获取浏览器、账号、额度和排队情况，或清理过期暂存 |

`onEvent(listener)` 返回取消订阅函数。按 taskId 合并刷新请求，收到 deleted 时移除选中项。状态以 SQLite 为准。预览只读取 `muse://local/hunt-preview/${encodeURIComponent(item.id)}`，视频只显示抽取的静帧。原件和预览默认暂存 72 小时。

## 协议与额度

原生桥 status 返回可用协议版本。v1 单图保持 collect_image。v2 整组一次发送以下消息，requestId 为 UUID，payload 的完整约束见 `src/shared/schemas/hunt.ts`。

```json
{
  "protocolVersion": 2,
  "type": "submit_group",
  "requestId": "39e2d1bd-8d72-41b0-8df3-3ac694cdb59c",
  "payload": {
    "provider": "instagram",
    "postKey": "example",
    "pageUrl": "https://www.instagram.com/p/example/",
    "title": "山景",
    "coverage": "complete",
    "items": [
      { "position": 0, "mediaUrl": "https://cdn.example.org/a.jpg", "mediaType": "image" },
      { "position": 1, "mediaUrl": "https://cdn.example.org/b.mp4", "mediaType": "video" }
    ]
  }
}
```

回执 `{ accepted, taskId, groupId, itemCount }` 只确认 SQLite 已持久化。重发时复用原 requestId。多组追加传上次的 taskId 和新的 requestId。单次最多 30 项，超任务余量会拒绝整次提交。旧主进程只能逐张接收图片，视频需要 v2。收不到回执时先检查任务列表，避免重复入队。

默认 8 图一批、并发 2、10 组、每组 12 项、合计 120 项、40 轮。规划、封面和精筛都在 turn/start 前原子预留轮次。已保存的精筛结果随素材关联提交，跳过导入后的重复云分析，保留本地索引。抢占优先级只作用于等待中的请求。调整批量和并发对下一批生效。

## 验收边界

- 出现登录墙、验证码或风控提示时检查 paused 和 auth_or_captcha。在原 TaskSpace 手动完成验证后显式继续。重启后 running 和 planning 会暂停至 restart_checkpoint。额度用完时可提高 turnCap 后继续。
- 仅处理页面公开提供、无需复制凭据即可下载的 HTTP(S) 地址。blob、加密流和需要登录 Cookie 才能下载的媒体不做转换或绕过。coverage 为 partial 或 unknown 时请核对原帖。
- 自动测试使用本地 HTTP、模拟视频抽帧与 Codex、三平台 DOM 夹具。真实站点的登录态、选择器、动态轮播、可用编解码器和真实账号额度需在 Phase 2 联调确认。E2E 模式禁用外部 ego-browser。
