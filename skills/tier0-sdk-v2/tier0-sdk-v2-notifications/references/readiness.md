# 飞书通知就绪预检

方法：`notifications.checkFeishuReadiness(input?, options?)`；底层调用只读接口 `POST /openapi/v2/notifications/feishu/readiness`（需要 `notifications:send`，已纳入托管 App Key 与宽限期只读白名单）。

SDK 自动将后端 `1=是 / 2=否` 转为布尔值并保证 `recipients` 恒为数组；对尚未上线该接口的旧版 `release` 后端（HTTP `404`，或 HTTP `403` 且错误包含 `hosted_app_key_route_forbidden`）自动降级返回 `{ featureAvailable: false, workspaceReady: false, reason: 'not_supported', recipients: [] }`，其余真实错误（`400`/`401`/普通 `403`/`5xx`/网络与取消异常）照常抛出。

## 参数与返回

| 入参字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| recipientUserIds | string[] | 否 | 目标工作空间成员 ID（大整数字符串，最多 50 个，自动去重）；省略时只检站点与工作空间就绪态 |

| 返回字段 | 类型 | 说明 |
| --- | --- | --- |
| featureAvailable | boolean | 当前站点/集群是否启用飞书提醒；`false` 时直接隐藏飞书 UI 入口，且绝不在 `channels` 中传 `'feishu'` |
| workspaceReady | boolean | 当前调用方与工作空间是否满足飞书业务卡片前置条件（已发布应用、有效付费套餐、管理员已关联飞书企业） |
| reason | string | 脱敏稳定状态码，见下表 |
| recipients | `Array<{ userId: string; ready: boolean }>` | 逐人就绪态；省略 `recipientUserIds` 或 `workspaceReady === false` 时为空数组 |

## 必做三层预检顺序

1. **先判 `featureAvailable`**：为 `false`（`site_not_supported` 海外站、`provider_unavailable` 当前环境未启用、或旧后端降级 `not_supported`）时，**直接隐藏飞书相关开关/按钮，且不要在 `channels` 中传 `'feishu'`**。
2. **再判 `workspaceReady` 与 `reason`**：为 `false` 时，禁止发起飞书业务推送，并按脱敏 `reason` 引导：
   - `workspace_not_bound` / `installation_unavailable`：提示工作空间管理员先到「设置 → 工作空间 → 通知 → 飞书」关联飞书企业；
   - `trial_plan` / `subscription_inactive` / `plan_not_eligible`（及 `workspace_unavailable` / `entitlement_unavailable`）：提示当前处于试用期、只读宽限期或套餐未生效，需有效付费套餐（Base / Growth / Scale）；
   - `preview_mode`：提示预览模式消息仅进预览铃铛，发布上线后生效；
   - `source_not_eligible`：提示飞书业务卡片仅限已发布应用，UNS Agent 与普通 Key 不可发。
3. **最后核对 `recipients[].ready`**：当 `workspaceReady === true` 时，逐一检查目标收件人是否就绪；对 `ready === false` 的收件人，引导其本人到工作空间「设置 → 通知 → 飞书」绑定同企业飞书并开启个人提醒。结果已脱敏，不得猜测对方是未绑定、关闭开关还是非成员。

## 三层预检与发送编排示例

```ts
import { createClient, type FeishuReadinessResult, type Tier0Client } from '@tier0/sdk-v2';

export interface FeishuUiState {
  showFeishuOption: boolean;
  canSendFeishu: boolean;
  reason: string;
  recipientReady: boolean;
  channels: Array<'web' | 'mobile' | 'feishu'>;
}

export async function evaluateFeishuForAssignee(
  assigneeUserId: string,
  client: Tier0Client = createClient(),
): Promise<FeishuUiState> {
  const readiness: FeishuReadinessResult = await client.notifications.checkFeishuReadiness({
    recipientUserIds: [assigneeUserId],
  });

  if (!readiness.featureAvailable) {
    return {
      showFeishuOption: false,
      canSendFeishu: false,
      reason: readiness.reason,
      recipientReady: false,
      channels: ['web', 'mobile'],
    };
  }

  if (!readiness.workspaceReady) {
    return {
      showFeishuOption: true,
      canSendFeishu: false,
      reason: readiness.reason,
      recipientReady: false,
      channels: ['web', 'mobile'],
    };
  }

  const recipientReady = readiness.recipients.some(
    item => item.userId === assigneeUserId && item.ready,
  );
  return {
    showFeishuOption: true,
    canSendFeishu: recipientReady,
    reason: readiness.reason,
    recipientReady,
    channels: recipientReady ? ['web', 'mobile', 'feishu'] : ['web', 'mobile'],
  };
}
```

预检仅用于 UI 显隐与交互引导，最终权限、套餐资格与投递仍以 [notifications.send](send.md) 事务内复验为准；无论预检返回何种 `false`，都不要阻断站内信或 `web`/`mobile` 正常发送。
