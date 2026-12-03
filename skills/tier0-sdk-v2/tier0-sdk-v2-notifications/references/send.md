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
| channels | array | 否 | SDK 默认 web + mobile；[] 仅站内信 |
| sender | object | 否 | app/other；system 仅平台内部服务 Key |
| link | string | 否 | https:// 或单斜杠开头，最多 500 字符 |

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
| 省略 | SDK 显式发送 web + mobile；办公渠道需另外指定 |
| ['web'] | Web/Desktop |
| ['mobile'] | 手机 |
| ['feishu']、['dingtalk']、['wecom'] | 飞书、钉钉、企业微信个人通知，仅国内站；按用户意图显式选择，可组合 |
| [] | 只建站内信 |
| 重复项 | SDK 去重 |

没有 desktop 渠道。直接调 OpenAPI 时，省略和 `[]` 都只建站内信；通过 SDK 要求静默时请传 `[]`（不要将 SDK 默认值与裸后端省略渠道的静默语义混淆）。mode 由平台判定：预览和沙箱发出的是 test，只进该 App 的预览铃铛；已发布的 App 发出的是 live。test 也是真实消息，不是 dryRun。

例如只发飞书和企微时传 `channels: ['feishu', 'wecom']`，不会补发 Web、手机或钉钉。来源空间订阅、企业应用安装必须有效，收件人必须仍是该空间成员并已在 SaaS 中绑定对应账号；SDK 不代为安装或绑定。海外站只要请求含办公渠道就整单拒绝，不自动降级。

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
