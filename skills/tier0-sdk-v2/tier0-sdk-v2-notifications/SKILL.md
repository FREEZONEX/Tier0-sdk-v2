---
name: tier0-sdk-v2-notifications
description: 使用 @tier0/sdk-v2 发送和查询 Tier0 站内通知、Web/Desktop 和 Mobile 提醒，以及国内站飞书工作空间业务卡片提醒，解析收件人，处理发送者、渠道、外发安全摘要、业务幂等与投递状态。
---

# 通知

服务端使用 `createClient()`：读 TIER0_API_HOST / TIER0_API_KEY（平台里由平台注入 App 的 Key，本地开发自己设），或显式传 apiHost/apiKey。发送必须符合用户已授权的收件人和内容范围，查询状态不自动补发。

| 任务 | 参考 | 方法 |
| --- | --- | --- |
| 发送前飞书就绪预检、三层显隐与旧环境降级 | [飞书预检](references/readiness.md) | notifications.checkFeishuReadiness |
| 收件人选择、完整发送、渠道、模式、错误 | [发送](references/send.md) | notifications.send |
| 查询回执、有界等待投递完成 | [查询](references/get.md) | notifications.get |
| 按姓名或邮箱查收件人 | [成员](../tier0-sdk-v2-members/SKILL.md) | members.listWorkspace |

## 核心约束

- type 固定 inbox；Swagger 的 string 不代表接受任意类型。
- 用人读姓名/邮箱选择收件人，ID 由成员数据解析并保持字符串，不让用户填写 ID。Workspace 成员不等于 App 可访问用户。
- title 最多50字符，content 最多800字符。不传 mode：平台按来源判定，预览和沙箱发出的是 test，只进该 App 的预览铃铛，已发布的 App 发出的是 live；test 也是真实消息，不能当预检。
- App sender 使用 getCurrentAppId()（平台设置的 TIER0_APP_ID，其次旧的 APP_ID），导航和名称展示按目标前端支持核实。
- sender/link/meta 是展示提示，不作为授权。新代码不使用废弃 source 字段。
- 同一业务事件、收件人、内容使用稳定 idempotencyKey；新事件使用新键，不因超时随机换键。

## 渠道

| channels | 提醒范围 |
| --- | --- |
| 省略 | SDK 默认 web + mobile（绝不自动追加 feishu） |
| ['web'] | Web/Desktop |
| ['mobile'] | 手机 |
| ['feishu'] 或组合（如 ['web', 'mobile', 'feishu']） | 国内站有效付费工作空间（Base/Growth/Scale）内的已发布应用显式发送飞书个人业务卡片 |
| [] | 只建站内信 |

Desktop 属于 web，不存在 desktop 渠道；`dingtalk`、`wecom` 暂未开放，海外站请求办公渠道会被拒绝。显式单渠道不补齐，重复项会去重。SDK 默认和裸后端省略参数的行为不同，不混用。

使用 `feishu` 时必须显式传入 `feishu` 对象：`summary`（1–200 字符可外发安全摘要，禁止 HTML、外链和敏感信息，禁止照搬完整站内正文 `content` 兜底）与 `recordPath`（来源应用内相对路径，单 `/` 开头，1–300 字符），可选 `title`（≤50 字符）和 `buttonText`（≤20 字符）。Preview 预览（`test` 模式）消息仅进该 App 的预览铃铛，平台会清空所有外发推送渠道（不推送 `web`、`mobile` 与 `feishu`）；已发布应用（`live` 模式）在 Trial 试用空间、未关联飞书企业或成员未开启提醒时，仅跳过飞书外发，不影响站内信及同单请求的其他渠道。

展示飞书入口或发送前，应先调 `notifications.checkFeishuReadiness({ recipientUserIds })` 完成三层预检（见[飞书预检](references/readiness.md)）：
1. `featureAvailable === false`（海外站 `site_not_supported`、环境未启用 `provider_unavailable`，或旧版 `release` 后端 404 / 403 `hosted_app_key_route_forbidden` 自动降级 `not_supported`）：直接隐藏飞书 UI 入口，且不传 `'feishu'`；
2. `workspaceReady === false`：按脱敏 `reason` 引导（`workspace_not_bound` / `installation_unavailable` 提示管理员到「设置 → 工作空间 → 通知 → 飞书」关联飞书企业；`trial_plan` / `subscription_inactive` / `plan_not_eligible` 提示需有效付费套餐；`preview_mode` 提示发布上线后生效；`source_not_eligible` 提示仅已发布应用可发）；
3. `recipients[].ready === false`：引导成员到工作空间「设置 → 通知 → 飞书」绑定同企业飞书并开启个人提醒（脱敏结果，不猜测未绑定、关开关还是非成员）。

预检仅用于 UI 显隐与引导，最终投递与权限仍以 `notifications.send` 事务复验为准；飞书未就绪时不得阻断站内信与 `web`/`mobile`。

## 返回与失败

send 返回直接对象 {messageId,status,createdAt}，get 返回直接状态对象，没有 data 外层。顶层 accepted 表示受理，顶层 sent 表示站内信已创建，不代表办公渠道处理完成；按 channels 逐项检查 status、errorCode 与 attemptCount。办公渠道 pending 可稍后查询，accepted 是服务商受理，不是用户实收或已读；failed 检查 errorCode/message。

ApiError 提供 status/errorCode/msg。未知结果先对账；已有 messageId 按 ID 查，没有按 idempotencyKey 查询的 SDK 入口。HTTP SDK 不自动重试。

完整示例与参数边界均在操作参考中。Skill 示例不会自动发送消息，也不授予真实发送权限。
