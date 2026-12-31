# Collection 建模

每种需要独立持久化和查询的业务实体一个集合。随实体一起修改的有界明细可嵌入文档；共享对象按 ID 引用并按需要保存展示快照。列表统计尽量在服务端聚合，避免逐条读取关联数据。

## 声明数据表

```ts
import { z } from 'zod';
import { defineCollection, type Doc } from '@tier0/sdk-v2/data/define';

export const orders = defineCollection({
  alias: 'orders', name: '销售订单', directoryPath: ['销售管理'],
  schema: z.object({
    code: z.string(), status: z.enum(['DRAFT', 'CONFIRMED', 'CANCELLED']),
    customer: z.object({ id: z.string(), name: z.string() }),
    lines: z.array(z.object({ sku: z.string(), qty: z.number().int().min(1).meta({ format: 'int32' }) })),
    notes: z.string().optional(),
  }),
  // 只声明业务约束（唯一键、TTL）；按 status、lines 查询用的索引由平台自动建。
  indexes: [{ path: 'code', unique: true }],
});
export type Order = Doc<typeof orders>;
```

name 是展示的业务名称（1–63 字符，无首尾空白、斜杠或 NUL），alias 是稳定程序标识，匹配 `^[A-Za-z][A-Za-z0-9_-]{0,62}$`、App 内不区分大小写唯一。ensure 保留已有 alias 的名称、ID 和目录，改名使用元数据更新。

只读关联已有的表同样用 `defineCollection` 声明，带 `access: 'read'`：

```ts
import { z } from 'zod';
import { createDataClient } from '@tier0/sdk-v2/data';
import { defineCollection } from '@tier0/sdk-v2/data/define';

// 只校验声明的字段被表结构满足，永不改表；不能带 seed 或 indexes。
export const inventory = defineCollection({
  alias: 'inventory_master', access: 'read', name: '库存台账', directoryPath: ['仓储管理'],
  schema: z.object({ sku: z.string(), available: z.number().int() }),
});

const data = createDataClient({ collections: [inventory] });
export const inventoryRows = data.collection(inventory);

// 时序采样接口用 resolveCollectionId 取当前面（预览为草稿面，已发布 App 为发布面）的物理 ID
export async function resolveInventoryId() {
  return data.resolveCollectionId(inventory);
}
```

声明不等于授权。表通过 App 数据策略关联给 App（读或读写），alias 取关联里的 alias。ensure 按 alias 找关联，按结果处理：

| ensure 状态 | 含义 | SDK |
| --- | --- | --- |
| created / activated / widened / unchanged | 读写声明：新建表、发布时激活发布面、安全加宽或无变化 | 正常解析；只有 created 写 seed |
| verified | 只读声明：表结构满足声明 | 正常解析 |
| incompatible | 只读声明：表缺字段或类型不同（`missingPaths`、`typeConflicts`） | 预览抛 `COLLECTION_SCHEMA_INCOMPATIBLE`（409）；已发布 App 记日志继续服务 |
| unbound | 只读声明：还没有关联的表 | 抛 `COLLECTION_UNBOUND`（503），最多每 30 s 重新 ensure |
| needsConfirmation | 共享表要加宽，需要用户确认 | 预览抛 `SCHEMA_CONFIRMATION_REQUIRED`（409）；已发布 App 记日志按原结构服务 |

以上都只影响对应 alias，其他 alias 照常可用。读写声明遇到只读关联时 ensure 带 `GRANT_LEVEL_READ` 警告：SDK 只记日志，写入会被服务端拒绝，改成 `access: 'read'` 或请用户改成读写关联。新建表的名字与同目录已有表重复时整个 ensure 返回 `SCHEMA_CONFLICT`（`NAME_IN_USE`），不会自动绑定已有表：换个名字，或请用户把已有表关联给 App。SDK 永不带 `expectedRevision` 或 `face`，共享表的结构变更只能由用户确认后由平台提交。

旧写法 `data.collection({ alias })`（不声明，按 `/uns/app/context` 解析，未关联抛 `EXTERNAL_COLLECTION_UNBOUND`）和 `{ collectionId }` 仍然可用，只为兼容存量代码；与已声明 alias 相同的 `{ alias }` 直接得到那条声明。

## 按实际业务范围声明目录

新集合 directoryPath 从 Workspace 根开始，1–16 个名称，每段 1–63 字符，不含 `/`、NUL 或首尾空白。工业场景复用已知 ISA-95 企业/工厂/车间/工作中心/工作单元，只声明实际需要的已知层级；允许在实际范围下放 MES 业务模块。共享数据放在共同祖先，非工业业务用自己的目录。

读写声明新建表时，ensure 同事务复用或创建目录、表（发布面和草稿面）和本 App 的读写关联，不需要先 metadataInsertOne。路径被归档目录或非目录对象占用返回 DIRECTORY_PATH_CONFLICT；已有 alias 的路径变化返回 DIRECTORY_PATH_NOT_APPLIED，不自动移动。目录不决定哪些 App 能用这张表。

## 存储 Schema

使用 Zod 4 的闭合对象、string、number/integer（可带 min/max）、boolean、enum、array、嵌套对象和 optional。nullable、union、default、transform、pattern、字符串长度等不属于可存储子集，放在 API 入参验证里。嵌套最多 8 层，每对象最多 128 属性，每枚举最多 100 值；枚举值需符合该字段数值范围。

| 类型 | Zod | 原始 Schema |
| --- | --- | --- |
| 整数 | z.number().int().meta({format:'int32'}) | integer + int32 |
| 普通小数 | z.number().meta({format:'double'}) | number + double |
| 单精度注解 | z.number().meta({format:'float'}) | number + float |
| 时间字符串注解 | z.string().meta({format:'date-time'}) | string + date-time |

格式仅为注解，不转换或舍入、不保证位宽或日期字符串合法。SDK 对未标注整数/小数补 int32/double；原始 MCP 请求自行提供格式。真实日期验证可放在输入 schema 的 z.iso.datetime()，不要把带 pattern 的输入 Schema 直接当集合 Schema。

写入按声明严格校验，读取可能含其他版本新增字段、枚举或缺少后来加入的字段，不做严格解析；页面须兼容这些情况。

## 索引

`indexes` 只声明两类业务约束：唯一键（`{path}` 或最多 3 字段的 `{paths}`，加 unique:true）和 TTL（见下文）。路径沿对象属性，不能落在数组元素里的属性上。

过滤、排序和 `$lookup` 用的查询索引由平台根据发布数据上的实际查询自动新建、删除和重建，不需要也不应该为它们写声明。`$lookup` 不需要先建索引：被关联集合较小时照常执行；较大且平台还在准备索引时返回可重试的 `INDEX_PREPARING`，按 retry 提示稍后重试即可，不要为此补声明。慢查询先缩小条件或结果规模。

老代码里的普通（非唯一、非 TTL）声明，包括 kind:'gin'，类型仍接受、服务端也不报错，但只作提示：平台不保证按它建物理索引，`assertIndexesReady` 不检查它，`defineCollection` 的类型提示会标为已弃用。新代码删掉这类声明。物理索引配额按工作区计（唯一 + TTL + 平台自动索引），以服务端为准。

索引声明仅支持 path/paths、unique（布尔值）、kind、expireAfterSeconds。未支持的选项必须报错，不能忽略后继续创建索引；例如 where/partialFilterExpression 不表示已支持部分唯一索引。迁移依赖此类约束时，先确认 SDK 与平台的等价能力，不能删除条件来通过编译。

唯一索引异步创建，ready 后才可依赖唯一约束或 upsert。upsert 要求 _id 等值或一个 ready 唯一索引全部字段等值。软删除记录释放唯一键，恢复可能与活动记录冲突。

`await data.assertIndexesReady([orders])` 先 ensure，再用 App Key 的当前 context 核对所选声明的唯一索引和 TTL（不传参数则检查全部声明；普通声明跳过，不论服务端报什么状态）。检查字段顺序、unique、kind、target、TTL 和集合 ID；未就绪抛 `INDEX_NOT_READY`，失败抛 `INDEX_BUILD_FAILED`，不得继续依赖约束写入。每次读取新状态，不缓存 ready、不轮询、不修复、不改用个人 Key。它只证明检查时的状态，不锁定索引、不改变 seed 时机，也不自动保护后续写入或 SDK 自愈后重建的集合；业务切换还必须验证这些生命周期路径。

事务可用 `data.transact(steps, { requireIndexesReady: true })`：发送前检查步骤涉及的声明及实际集合 ID，草稿数据重置导致集合自愈后重新检查再提交；索引未就绪时不会向重建集合重发业务事务。只接受本客户端声明，不接受已有 ID 引用。它仍是发送前检查，不锁元数据、不更改 bootstrap/seed，也不重新检查底层 HTTP 安全重试之间的状态；索引存续和约束执行由服务端保证。

### 过期自动删除（TTL）

索引 `{path:'issuedAt',expireAfterSeconds:300}` 配合 integer 字段存 Unix 毫秒。每集合最多一个、单字段、非唯一 btree；60–31536000 秒，缺字段的记录不清理，Source 管理集合不支持 TTL。

TTL 物理删除记录及关联 Sample，不能恢复，清理有延迟，业务读取仍判断过期时间。ensure 可新增/延长，缩短/移除需显式结构替换。集合回收后停止 TTL；保留索引仍占配额。

## 种子数据

seed 是新表的基线记录，使用固定 _id，最多 1000 条，只能写在读写声明上。只在 ensure 报告 created 时按原子分块写入（预览里写进草稿面）；修改 seed 或列表为空不会重新播种。构建时可用 validateDocument 检查种子。要重来时由用户在 Builder 里重置草稿数据，不通过删表“重置”种子；发布数据不受影响。
