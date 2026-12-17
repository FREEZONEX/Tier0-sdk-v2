---
name: tier0-sdk-v2-data
description: 使用 @tier0/sdk-v2/data 在 App 服务端声明 App 关联的数据表（读写或只读），读写业务记录，开发统计报表和数据大屏，处理分页、索引、事务、订阅、Schema 演进和失败恢复。
---

# App Collection 数据层

Collection（数据表）持久化业务记录。App 服务端使用 `@tier0/sdk-v2/data`；需要外部采集时另用 Source 和 Stream。

每张数据表有草稿面和发布面：预览只读写草稿数据，已发布的 App 读写发布数据，两边互不影响。用哪一面由平台按 App Key 决定，SDK 不选面，代码里也不要区分。

## 选择集合入口

- App 用到的每张数据表都用 `defineCollection({alias,access,name,directoryPath,schema,...})` 声明，全部放进 `createDataClient({collections})`。首次访问自动 ensure 全部声明；无需手工初始化标记。
  - `access: 'readwrite'`（缺省）：alias 还没关联表时新建一张（同时关联给本 App 读写）；已关联时只做安全加宽。
  - `access: 'read'`：只读关联已有的表。ensure 只校验声明的字段被表结构满足，永不改表；不能写 `seed`、`indexes`（类型和运行时都拒绝），句柄的写方法在本地抛 `COLLECTION_READ_ONLY`（403），不发请求。只声明代码真正读的字段。
- 声明不等于授权：App 能用哪张表、读还是读写，由 App 数据策略（`appDataPolicy`）里的关联决定，alias 取关联里的 alias，严禁硬编码 `collectionId`。Builder 关联已有表见 [已有数据表关联给 App](../tier0-sdk-v2-uns/references/update.md#已有集合授权给-app)。时序采样接口用 `await data.resolveCollectionId(devices)` 取当前面的物理 ID。
- 只读声明还没关联到表（`unbound`）时，对它的调用抛 `COLLECTION_UNBOUND`（503），客户端最多每 30 s 重新检查一次；请用户在 App 设置 → 数据里关联已有表（导入时也可以选新建独立副本）。预览与草稿态在任何授权下都只读写草稿数据，不能读或写发布数据（分别返回 `PREVIEW_PUBLISHED_READ_DENIED`、`PREVIEW_PUBLISHED_WRITE_DENIED`）；查看发布数据可在 Builder 数据面板切换至发布数据只读查看或在 Data 中查看。
- 只有本 App 读写关联的表（独占）自动安全加宽；还有别的 App 读写关联的表（共享）要加宽时，ensure 返回 `needsConfirmation`：预览里对这个 alias 的调用抛 `SCHEMA_CONFIRMATION_REQUIRED`（409，`details` 带受影响 App 和 `requestId`），等用户在 Builder 确认卡片或 UNS 控制台确认后重试；已发布的 App 记日志，按原结构继续服务。其他 alias 不受影响。
- 旧写法照常可用：没有 `access` 的声明就是读写；未声明的 `{alias}` 引用按 `/uns/app/context` 解析，未关联时抛 `EXTERNAL_COLLECTION_UNBOUND`（判断「未关联」时它和 `COLLECTION_UNBOUND` 都要认）；`{alias}` 与已声明的 alias 相同时直接得到那条声明；`{collectionId}` 只兼容存量代码。新代码一律声明。
- 管理工作区目录、Schema 或一次性数据修复：使用 [原始 UNS 接口](../tier0-sdk-v2-uns/SKILL.md)。

需要发现关联的表和有效权限时调用 `client.uns.dataAppContext({})`：每项带当前面的 `collectionId`，以及 `logicalId`（表的身份）、`face`、`permissionLevel`（`previewReadsPublished` 字段已废弃，仅向后兼容保留且恒为 `false`）；暂时用不了的关联列在 `unavailable`。`dataState:"uninitialized"` 是新 App 正常空态，不必等到 ready 才开发。明确停用策略或撤权不能当初始化失败自动恢复。

## 运行方式

平台注入 `TIER0_API_HOST/TIER0_API_KEY`，SDK 以 App 身份调用。浏览器访问 App 自己的业务接口，服务端按可信访问者角色处理记录权限，见 [身份集成](../references/integration.md)。Builder 的管理身份与运行时 App 身份不同。

数据运行时依赖 Node，只在服务端导入 `/data`。声明和类型可从 `/data/define` 导入浏览器；需要 Zod 4。每个进程、每组固定 Host/Key 使用一个 client；切换主体或轮换 Key 后新建实例。

SDK 返回扁平文档 `{_id,...业务字段,_meta}`，原始 UNS 返回 `{id,data,revision,...}`。两者查询路径都直接使用业务字段，不加 data.。

列表、搜索、报表和普通详情在服务端完成鉴权与范围过滤后直接返回。多项读取需要同一请求快照时用 `queryBatch`。普通查询省略读后的 `data.transact` 版本复核。

列表优先按业务字段排序，用 `findCursorPage` 逐页读取。需要关联展示字段时，在数据库中先限定当前页再用 `$lookup`。已有 App 先核对锁定 SDK 的可用方法，见[分页后关联展示字段](references/read-write.md#分页后关联展示字段)。

| 任务 | 参考 |
| --- | --- |
| 声明数据表（读写 / 只读）、Schema、业务目录、唯一键、TTL、种子（查询索引由平台自动建） | [建模](references/modeling.md) |
| 查询与写入、批量、分页、订阅和浏览器转发 | [读写](references/read-write.md) |
| 统计报表、大屏、首屏查询和分页字节预算 | [统计报表与大屏](references/read-write.md#统计报表与大屏) |
| 状态流转、revision、跨集合事务、取消与初始化 | [一致性](references/consistency.md) |
| 加字段、改类型、收窄结构 | [Schema 演进](references/schema-evolution.md) |
| 错误与未知写入结果 | [错误处理](references/errors.md) |
| 请求 ID、排队/尝试耗时与重试观察 | [请求诊断](references/diagnostics.md) |

普通写入由数据层生成幂等键并执行有依据的安全重试；同一业务意图需跨调用恢复时显式传稳定 idempotencyKey。不再外套无条件重试循环。
