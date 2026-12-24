# 发送通知

方法：`notifications.send(body)`；POST /openapi/v2/notifications/send。需要 notifications:send；收件人为当前 Workspace 内可用的成员，按[成员查询](../../tier0-sdk-v2-members/references/platform-members.md)解析。

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| recipientUserId | string | 是 | 已解析的用户 ID，保持字符串 |
| type | inbox | 是 | 后端只接受 inbox；不是 business |
| title | string | 是 | 1–50 字符 |
| content | string | 是 | 1–800 字符 |
| idempotencyKey | string | 是 | 最多 128 字符；同一次业务事件固定 |
| mode | test/live | 否 | 已废弃，不传；平台按来源判定 |
| channels | array | 否 | SDK 省略补 web+mobile（不追加 feishu）；[] 仅站内信；国内站可显式选 feishu |
| sender | object | 否 | app/other；system 仅平台内部服务 Key |
| link | string | 否 | https:// 或单斜杠开头，最多 500 字符 |
| feishu | object | 否 | 选 feishu 时提供：`{ summary, recordPath, title?, buttonText? }` |

## 完整 App 示例

下面函数供应用在已授权的业务事件中调用；写示例不意味着发送真实消息。intentKey 应包含收件人、业务对象和事件版本，不因网络重试换键。

```ts
import { createClient, getCurrentAppId, type Tier0Client } from '@tier0/sdk-v2';

export async function sendCompletedOrder(
  recipientUserId: string, orderId: string, intentKey: string,
  client: Tier0Client = createClient(),
) {
  return client.notifications.send({
    recipientUserId, type: 'inbox', title: '工单已完成',
    content: '工单 ' + orderId + ' 已完成，请查看处理结果。',
    idempotencyKey: intentKey, channels: ['web', 'mobile'],
    sender: { type: 'app', id: getCurrentAppId() },
  });
}
```

sender.id 来自 getCurrentAppId()（平台设置的 TIER0_APP_ID）。需带链接时传已验证可访问的业务 https 地址，或确认目标前端支持的相对路由。

other 发送者应给人读名称，如 `{type:'other',name:'库存同步服务'}`。app 不重复硬编码名称。sender/meta/link 都是展示导航提示，不是授权证明。meta 值为字符串，序列化最多 500 字节；sender.name 最多100字符。source 是废弃别名，不用于新代码。

## 渠道、模式与幂等

| channels | 提醒范围 |
| --- | --- |
| 省略 | SDK 显式发送 web+mobile（不追加办公渠道） |
| ['web'] | Web/Desktop |
| ['mobile'] | 手机 |
| ['feishu'] 或与 web/mobile 组合 | 国内站有效 Base/Growth/Scale 空间已发布应用显式发送飞书个人业务卡片 |
| [] | 只建站内信 |
| 重复项 | SDK 去重 |

没有 desktop 渠道；`dingtalk`、`wecom` 暂未开放，海外站请求办公渠道会整单拒绝（400）。不要将 SDK 默认值与裸后端省略渠道的静默语义混淆。mode 由平台判定：预览和沙箱发出的是 test，只进该 App 的预览铃铛，平台会清空所有外发推送渠道（不推送 `web`、`mobile` 与 `feishu`）；已发布的 App 发出的是 live（在 Trial 试用空间、未关联飞书企业或成员未开启提醒时仅跳过飞书，不影响站内信及同单其他渠道）。test 也是真实消息，不是 dryRun。

## 国内站飞书业务卡片示例

仅国内站有效付费空间（Base/Growth/Scale）内已发布应用可外发飞书业务卡片。在展示飞书开关或发送前，应先调用 `notifications.checkFeishuReadiness({ recipientUserIds })`（见[飞书预检](readiness.md)）按三层顺序判断：`featureAvailable` 为 `false`（含旧后端自动降级 `not_supported`）时直接隐藏飞书入口且不传 `'feishu'`；`workspaceReady` 为 `false` 时按脱敏 `reason` 引导管理员关联企业或升级套餐；`recipients[].ready` 为 `false` 时引导成员去工作空间「设置 → 通知 → 飞书」绑定同企业并开启个人提醒。预检仅用于 UI 显隐与引导，最终投递与权限以 `notifications.send` 事务复验为准，且飞书未就绪绝不阻断站内信与 `web`/`mobile`。

`feishu.summary` 必须提供脱敏后的可外发摘要（1–200 字符纯文本，禁止 HTML、外部 URL 和手机号/邮箱/身份证/密钥等敏感字段，不能直接拷贝完整站内 `content` 兜底）；`feishu.recordPath` 必须是当前应用内相对路径（单 `/` 开头，1–300 字符，不含 `//`、`..`、`\` 或敏感 query/fragment）。

```ts
import { createClient, getCurrentAppId, type Tier0Client } from '@tier0/sdk-v2';

export async function sendFeishuWorkOrder(
  recipientUserId: string, orderNo: string, intentKey: string,
  client: Tier0Client = createClient(),
) {
  return client.notifications.send({
    recipientUserId,
    type: 'inbox',
    title: '包装机待维修',
    content: '产线巡检上报包装机 03 异常，请在操作台查看详细报修单 ' + orderNo + '。',
    idempotencyKey: intentKey,
    channels: ['web', 'mobile', 'feishu'],
    sender: { type: 'app', id: getCurrentAppId() },
    feishu: {
      title: '待维修',
      summary: '包装机 03 报修单 ' + orderNo + ' 已分派给你，请及时处理。',
      buttonText: '查看工单',
      recordPath: '/orders/' + encodeURIComponent(orderNo),
    },
  });
}
```

同键同内容用于重放原意图；同键改内容产生冲突。新事件/不同收件人使用不同键。SDK 不自动重试，结果未知先对账；已有 messageId 用 get，没有按意图键查询的 SDK 方法。

## 回执与错误

成功为直接 {messageId,status,createdAt}，没有 data。accepted 是异步受理，sent 不是已读，详见[查询](get.md)。

错误通过 ApiError 的 status/errorCode/msg 判断。

| HTTP / errorCode | 处理 |
| --- | --- |
| 400 INVALID_NOTIFICATION_TYPE | type 必须 inbox |
| 400 INVALID_REQUEST | 检查字段、枚举和长度 |
| 401 INVALID_CREDENTIAL | 核对注入身份 |
| 403 NOTIFICATION_NOT_ALLOWED | 核对 send 权限 |
| 404 RECIPIENT_NOT_AVAILABLE | 刷新成员并重新选择 |
| 409 IDEMPOTENCY_KEY_CONFLICT | 区分原事件与新事件，不静默换键重发 |
| 422 CONTENT_LIMIT_EXCEEDED | 缩短内容 |
| 429 NOTIFICATION_RATE_LIMITED | 有界退避；保留原键，不自动广播重发 |

link 拒绝 //host、反斜杠、Unicode 空白/控制/不可见格式字符。省略 link 时点开消息不跳转；是否另有打开发送 App 的按钮取决于发送者与目标前端。
