# Sample 实时订阅

在部署了 Sample SSE 的环境中，先确认集合启用了 Sample 实时发布，并取得当前主体有权读取的 collectionId 与 Record ID。创建或更新集合时，可在集合元数据中配置：

```json
{
  "samplePolicy": {
    "realtimeStream": { "enabled": true },
    "persistence": { "mode": "none" }
  }
}
```

`none` 不保存 Sample 历史，实时流按尽力投递；需要保留历史时使用 `existing`。Cloud 中，如果工作区启用了 MetadataEvents，直接写入产生的业务事件可能在数据库 outbox 中暂存 Sample 内容，按业务事件的保留策略处理，因此 `none` 不表示内容完全不经过数据库。服务端也必须启用相应的实时能力。只需读取实时值时可直接订阅，不必先创建临时订阅。

```ts
import { createClient } from '@tier0/sdk-v2';

const client = createClient();
const stop = new AbortController();
const stream = await client.uns.openSampleStream({
  collectionId: 'machines',
  recordIds: ['motor-1', 'motor-2'],
  freshnessMs: 1000,
}, { signal: stop.signal });
try {
  for await (const event of stream.events) {
    if (event.event === 'reset') break;
    console.log(event.event, event.data);
  }
} finally {
  stream.close();
}
```

每次直接连接只允许一个集合、1–200 个不重复的 Record。默认先发送每个点的 snapshot；`includeSnapshot: false` 跳过首帧。`freshnessMs` 是依据服务端接收时间判断新鲜度的窗口，省略或传 `0` 时为 `unknown`；`quality` 保留设备或上游提供的质量码，不能用它代替新鲜度。

流只提供尽力投递，不保证每个采样都送达或重放，不支持 `Last-Event-ID`。收到 reset 后检查 `retryable`：为 true 时应用可以退避后重新连接，为 false 时先处理授权或订阅变更。SDK 不自动重连。结束或不再需要时调用 `stream.close()` 或中止 `signal`。

需要维护可修改的点位列表时，依次调用 `sampleSubscriptionCreate`、`sampleSubscriptionRegister`，然后以 `{ subscriptionId }` 调用 `openSampleStream`。读取、移除点位和删除分别使用 `sampleSubscriptionGet`、`sampleSubscriptionUnregister`、`sampleSubscriptionDelete`；修改时传最新 `expectedVersion`。版本冲突先重新读取。点位更新时流保持连接；启用快照时只为新增点位发送快照。删除订阅后流会发送不可重试的 reset 并关闭。订阅属于当前凭证身份，不可跨身份复用。

```ts
import { createClient } from '@tier0/sdk-v2';

const client = createClient();
const created = await client.uns.sampleSubscriptionCreate({});
const registered = await client.uns.sampleSubscriptionRegister({
  subscriptionId: created.data.subscriptionId,
  collectionId: 'machines',
  recordIds: ['motor-1'],
  expectedVersion: created.data.version,
});
await client.uns.sampleSubscriptionUnregister({
  subscriptionId: registered.data.subscriptionId,
  collectionId: 'machines',
  recordIds: ['motor-1'],
  expectedVersion: registered.data.version,
});
await client.uns.sampleSubscriptionDelete({ subscriptionId: created.data.subscriptionId });
```

API Key 只用于服务端。浏览器需要数据时由应用服务端按访问者权限过滤后再转发；不要把平台 Key 或未经筛选的上游流交给浏览器。`data.subscribe` 仍用于可续传的 Record 变更，与 Sample 实时值流是不同接口。
