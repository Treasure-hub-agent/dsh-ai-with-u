# v0.6.0 · 角色卡 schema 2：外貌入栏 + 粗颗粒编辑层

> 2026-12-17 · 方案定稿（已交子代理 design-reviewer 复审，P0 意见已并入；开始实施）
> 关联：`client/card-schema.ts`（编辑器字段）、`src/tavern.ts`（存储 / 投影 / L1）、`src/store.ts`、`src/distill.ts`、`distill/flow*.md`

## 1. 问题与目标

### 1.1 已核实的问题

- 现行 `extensions.aiwu` schema 1 与编辑器是 **10 组 34 栏**；没有任何 `appearance` / 外貌字段。
- 三张预置卡（丰川祥子 / 昔涟 / 阿米娅）的静态 L1 分别 1728 / 1552 / 1304 字，均不含「外貌 / 发型 / 瞳 / 身高 / 体型」：
  - 阿米娅的「外貌是少女；……身高 142cm」塞在 `basic.age`，而 `basic.age` **不参与 L1**；身高只在世界书命中时出现；
  - 昔涟的「外观是少女（女青年体型）」也塞在 `basic.age`；
  - 丰川祥子只有 `world.nowadays` 里「校服洗到发白照样熨平」一句。
- 三张卡的 `mes_example` 都是空，且现行编辑器没有 `mes_example` 栏位（只能导入时保留、由 L1 注入）。
- 字段过细、重复：
  - `voice.callsUser` 与 `relationship.charCallsUser`；`voice.pace` 与 `interactionPref.length`；
  - `voice.catchphrases` 与 `voice.emotes`；`voice.forbidden` 与 `interactionPref.taboo`；
  - `basic.identity / basic.background / world.*` 与 `data.scenario` 语义交叠；
  - `personality` 被切成 keywords / contradiction / towardClose 三栏。

### 1.2 目标

1. 增加**独立的外貌栏**（自由文本，优先级高、默认展开），并且它确实进入 L1 与 CCv3 `description`。
2. 把编辑面从 34 个微字段收拢为 **9 组 18 字段**（其中主编辑面 11 字段，其余固定折叠为高级项）：
   8 个 `profile` 散文块 + 3 个开场/示例字段 + 7 个保留的机器语义字段。
3. 把 `data.mes_example`「示例对话」接回编辑器。
4. 保持 CCv3 外壳、原生位与导入/导出互操作；旧卡**无损、幂等迁移**，可回滚。
5. 蒸馏（`awu_card_save` + `distill/flow*.md`）改按 v2 写卡，增加外貌覆盖度与警告。

### 1.3 不做

- 不新增 CCv3 规范外的顶级字段（`appearance` 只住在 `extensions.aiwu`）。
- 不做立绘 / 头像位 / 换装系统 / 图片资源。
- 不引入酒馆运行期（EJS / MVU / TavernHelper / regex_scripts）；已有屏蔽口径不变。
- 不做 `description` 的自动 NLP 拆分（不猜哪句是外貌）；导入卡原文始终保真，外貌留给用户补。

## 2. 三层职责

| 层 | 位置 | 职责 |
|---|---|---|
| 互通层 | CCv3 `data.*` | 对外仍是 `chara_card_v3`；原生位是投影，不另立真相 |
| 作者层 | `data.extensions.aiwu.profile`（schema 2） | **粗颗粒、自由文本**的 8 个整块；无 raw 的内部卡以它为唯一作者真相 |
| 机器层 | `aiwu.memoryAnchors` / `dynamicState` / `userPersona` / `prompt` / `evidence` / `conflicts` / `imported` / `legacy` | 只保留有代码语义或审计用途的结构化字段 |

原则：

- **外部导入卡（有 `imported.raw`）**：raw 优先，用户改某个 profile 块后才清对应 raw key；raw.system_prompt / raw.post_history_instructions 是独立的「角色自带指令 / 收尾提醒」作者层，**不与 speech / boundaries 同键清**（见 §4.1、§5）。
- **无 raw 的内部卡**：`profile` 是唯一作者真相；`normalizeCard` 返回前原生投影必须与 profile 一致。若两者并存且不一致（模型手写/手改 ccv3），归一阶段先把原生全文无损吸收进对应 profile 块（`description→background`、`personality→personality`、`scenario→scenario`、`system_prompt→speech`、`post_history_instructions→boundaries`），再投影；**不得把并存的原文留到 UI 首次保存时才覆盖**。对刚由 v1 升级来的卡（旧结构 + 旧投影），旧投影可由新 profile 重现，直接 `overwrite` 投影即可，不追加吸收。
- 空值不落盘：清理空串 / 空数组；整块为空就删 key。
- 未知键、别人的 `extensions.*`、顶层未知键一律保留。

## 3. schema 2 数据形状

```ts
interface AiwuProfile {
  brief?: string         // 一句话身份（列表 / 搜索 / 概述用）
  appearance?: string    // 外貌（新增）
  personality?: string   // 性格
  background?: string    // 身份与经历（年龄、来处、现状、与用户的旧事）
  scenario?: string      // 世界与处境（世界观底色、当下场景）
  speech?: string        // 说话与举止（节奏、口癖、自称、称呼、动作、回复长度、表情习惯）
  boundaries?: string    // 禁区与雷区
  relationship?: string  // 关系与称呼（关系起点 + 双方称呼；也用于 relationBaseline 判档）
}

interface AiwuExtension {
  schema: 2
  profile?: AiwuProfile
  memoryAnchors?: string[]                 // 保留
  dynamicState?: AiwuDynamicState          // 保留
  userPersona?: AiwuUserPersona            // 保留（displayName 供 {{user}}）
  prompt?: AiwuPromptConfig                // 保留
  evidence?: Record<string, unknown>       // 归档，原样保留
  conflicts?: Array<Record<string, unknown>>
  legacy?: AiwuLegacy                      // 新增 v1Snapshot / realName
  imported?: AiwuImported
  updated_at?: string
  [key: string]: unknown
}
```

`AWU_SCHEMA` 从 1 升到 2。v1 的 `basic / voice / personality(object) / relationship(object) / world / interactionPref` 不再出现在 v2 活动层；迁移时整包快照到 `aiwu.legacy.v1Snapshot`（+ 首次写盘前磁盘备份）。

### 3.1 编辑面（中文键的 `CardView`，`/character` 的 `card`）

```jsonc
{
  "name": "角色名",
  "profile": {
    "一句话身份": "",
    "外貌": "",
    "性格": "",
    "身份与经历": "",
    "世界与处境": "",
    "说话与举止": "",
    "禁区与雷区": "",
    "关系与称呼": ""
  },
  "memory_anchor": { "要点": [] },
  "dynamic_state": { "当前情绪": "", "近况": "", "此刻在做什么": "" },
  "user_persona": { "你是谁": "", "与 TA 的关系": "", "共同经历": "" },
  "opening": "",
  "openings": [],
  "mes_example": "",
  "source": "custom"
}
```

- 中文键名 → `profile` 英文字段映射固定为：一句话身份→brief、外貌→appearance、性格→personality、身份与经历→background、世界与处境→scenario、说话与举止→speech、禁区与雷区→boundaries、关系与称呼→relationship。
- `card` 只做编辑视图；`ccv3` 仍是完整对象的权威（世界书 / 未知键）。
- 客户端 `card-schema.ts` 的 `GROUPS` 顺序：
  1. `brief`「基本信息」：一句话身份（默认展开）
  2. `appearance`「外貌」：外貌（默认展开，长文本，独立成区）
  3. `persona`「性格与经历」：性格、身份与经历、世界与处境（默认展开）
  4. `speech`「说话与举止」：说话与举止、禁区与雷区（标 soul，默认展开）
  5. `relationship`「关系与称呼」：关系与称呼（折叠；关系起点 + 双方怎么称呼）
  6. `opening`「开场与示例」：开场白、备选开场、示例对话（默认展开）
  7. `memory_anchor`「记忆锚点」（折叠）
  8. `dynamic_state`「动态状态」（折叠）
  9. `user_persona`「用户身份」（选填，折叠）
- `姓名` 不再做成假的可编辑字段（旧 `basic.姓名` 的草稿值本来就被 `mergeCard` 丢掉；改名要动目录，继续不做）。
- 字段总数 18（旧 34）。完整度 / `filledCount` / 导出自检 / `fieldMeta` 全部按新 GROUPS 重算。
- 提示占位：外貌写稳定可见特征（体型身高 / 发型发色 / 瞳色 / 五官 / 肤质标记 / 常服 / 气质）；临时换装、受伤、此刻姿势归「动态状态」或开场白。
- `mes_example` 变成真正可编辑的顶层视图字段，走 `data.mes_example`（不进 `aiwu`）。

## 4. v1 → v2 无损迁移（纯函数、确定性、幂等）

在 `normalizeCard` 的 V3 分支（clone → fillDataDefaults 后、deriveFromNative 前）调用 `upgradeAiwuToV2(data)`；`migrateLegacyCard` 与新版 `deriveFromNative` 复用同一套 profile 合成器。

| v2 profile 字段 | 旧来源（只取非空） | 拼接规则 |
|---|---|---|
| `brief` | `basic.identity` | 原样 trim |
| `appearance` | **无** | 留空（不从 age/其他字段猜） |
| `personality` | `personality.keywords` / `contradiction` / `towardClose` | 逐项成 `关键词：…`、`内在矛盾：…`、`对待亲近之人：…`，`\n` 连接 |
| `background` | `basic.age` / `basic.background` | `基本信息：…` + 背景，`\n\n` 连接（旧 age 混写外貌时不装成年龄） |
| `scenario` | `world.origin` / `gap` / `nowadays` / `sharedPast` | `来处：…`、`落差：…`、`如今的日子：…`、`你与他的旧：…`，`\n` 连接；全空时 fallback 到 `data.scenario` |
| `speech` | `voice.pace/catchphrases/selfRef/emotes/gestures` + `interactionPref.length/emoji/comfortZone` | 沿用旧投影标签逐行拼接；数组按 `／` 连接；**按原始字符串 trim 后完全相等去重，取先出现的标签**；不相等就都保留（不语义猜测） |
| `boundaries` | `voice.forbidden` + `interactionPref.taboo` | `禁忌词：…`、`雷区：…`，`\n` 连接；完全相同的值去重 |
| `relationship` | `relationship.startPoint` / `charCallsUser` / `userCallsChar` + `voice.callsUser` | `关系起点：…`、`角色怎么称呼用户：…`、`用户怎么称呼角色：…`；`voice.callsUser` 若与 `charCallsUser` 完全相同则去重，不同则另起一行 `对用户的称呼（声线）：…`。**称呼留在关系块**（不并进 speech），让 `relationBaseline` 对旧卡保持原档（丰川祥子旧卡原为「熟悉」；只留 startPoint 会掉成「认识」） |

保留：`memoryAnchors`、`dynamicState`、`userPersona`、`prompt`、`evidence`、`conflicts`、`legacy`、`imported`、`updated_at`、`schema` 改为 2。

旧 v1 分组对象（含未知子键）**深拷贝**整包存入 `aiwu.legacy.v1Snapshot`；`basic.realName` 另行存 `aiwu.legacy.realName`。`legacy.extra` 的既有语义不变。迁移不写时间戳（`normalizeCard` 的纯函数约定），只在 `stampCardTimes` 落盘的路径更新时间。

**唯一迁移入口**：`upgradeAiwuToV2(data)` 是 `normalizeCard` 的 **V3 与 V2 两条分支**以及 `migrateLegacyCard` 的共同前置（V3 顺序：clone → fillDataDefaults → upgradeAiwuToV2 → deriveFromNative → projectNative；V2 同理）；`deriveFromNative` 也会先确保升级。判据不是只看 `schema` 数值：

- 有 `profile` 且没有 v1 分组 → v2，不动；
- `schema` 缺失且没有 v1 分组 → 按 v1 / 未知半成品处理，升级后才写 2（**`ensureAiwu` 不得在升级前写 schema=2**）；
- `schema===1` 却已有 `profile`、或 `schema===2` 却仍有 v1 分组 → 以已有 `profile` 为优先，缺失字段从 v1 分组补齐，再删旧根并收进 v1Snapshot；重复调用字节稳定；
- 已是 v2 的字段只补缺，绝不覆盖已有 profile 值。
- `deriveFromNative` 对 `aiwu.legacy` 只做字段级合并，禁止整体重赋对象（旧代码在 legacy.from 缺失时会覆盖 v1Snapshot）。

磁盘备份：`store.writeCardUnlocked` 在把 schema 1 的 CCv3 写回为 schema 2 之前，如果 `card.aiwu-v1.bak.json` 不存在，先原子写旧文件；失败则整个保存失败（与 `card.v1.bak.json` 同纪律）。旧无 spec 的 34 字段卡仍走既有 `card.v1.bak.json`。

幂等：`upgradeAiwuToV2` 发现已是 schema 2 且没有 v1 分组时原样返回；来回 `toCardView → fromCardView` 对非空字段得到同一 profile；再次 `normalizeCard` 字节稳定（时间戳除外）。

### 4.1 外部酒馆卡（无 aiwu 结构）

- `deriveFromNative` 只补缺：
  - `description` → 若带我们自己的 `身份：` / `背景：` 标签则拆出 `brief` / `background`；否则整段作为 `background`（不猜外貌）；
  - `personality` → `profile.personality`；`scenario` → `profile.scenario`；
  - `mes_example` 直接读原生（视图字段）。
- 原文仍存 `imported.raw`（description/personality/scenario/mes_example/system_prompt/post_history_instructions）；L1 优先原文。
- `clearImportedForChangedSections` 改为按 `profile` 的块比较：改 `brief/appearance/background` 清 raw.description（进入此路径前 `deriveFromNative` 已保证整段原描述在 profile 内）；改 personality 清 raw.personality；改 scenario 清 raw.scenario；改 `mes_example` **清 raw.mes_example**（修正旧代码空数组导致改示例对话不生效的坑）。
- **raw.system_prompt / raw.post_history_instructions 不与 speech / boundaries 同键清**：它们是独立作者指令层。导入卡上用户补 speech 不会抹掉原 system_prompt；L1 两段都渲染（各自标注来源）；补 boundaries 时 L1 收尾提醒同时包含 raw post_history 与 profile.boundaries。改 `description` 后 raw 被清 → 投影变结构权威。`clear` 必须在 `projectNative` 之前，且 `mes_example` 先写回 `data.mes_example`。
- 用户只补了 `外貌` 时，raw.description 清掉 → 投影 `身份 + 外貌 + 原 description 作为 background`，不再丢原描述。

## 5. 投影（`projectNative`）与 L1

`projectNative`（schema 2）：

| 原生位 | v2 来源 |
|---|---|
| `description` | `身份：{brief}` / `外貌：{appearance}` / `{background}` 三段按序以 `\n\n` 连接 |
| `personality` | `profile.personality` |
| `scenario` | `profile.scenario` |
| `system_prompt` | 有 `speech` 时 `【声线基因（最高优先级，决定每一句的措辞）】\n{speech}` |
| `post_history_instructions` | 有 `boundaries` 时 `【收尾提醒】\n{boundaries}` |
| `first_mes` / `alternate_greetings` / `mes_example` | 视图的 opening/openings/mes_example，直接写原生（不走 aiwu） |

写入优先级：`imported.raw` 有原文 → 该原生位不写（外部卡保真）；否则无 raw 的内部卡在归一阶段先吸收手写原生，再以 `overwrite/clearEmpty` 对齐投影。面板保存 / 忘却同传这两个开关。

L1 渲染（`renderL1Static`）保持 1–12 段顺序与标题：

- `角色定义`：`description`（原文优先），v2 卡即「身份 + 外貌 + 经历」三合一——**外貌真正进常驻提示词**。
- `性格核心`：personality 原文 / 投影（不再是一堆关键词标签）。
- `声线基因（最高优先级…）`：`profile.speech`（**不再渲染 interactionPref 段**，已并进 speech；重复标签消失）。
- `关系定位`：`profile.relationship` 全文 + `relationBaseline(profile.relationship)` 起点档（与旧口径「relationship 整组 text」保持同档）。
- `故事背景（底色，不是任务）`：scenario 原文 / 投影。
- `角色自带指令`：仅 `imported.raw.system_prompt` 或「无 speech 时的旧原生 system_prompt」；自己有 speech 时不再回读投影造成重复。**两者同时存在时都渲染**（speech 作声线块，raw 作角色自带指令块）。
- `用户在这个故事里的身份` / `记忆锚点` / `动态状态` / `示例对话` 原样保留。
- `收尾提醒`：raw post_history、`profile.boundaries`、旧 data.post_history_instructions 三者按「raw + boundaries（同一块里依次）→ 无 raw 时才回退 data 投影」规则输出；有 raw 时两者都保留，不二选一。
- 机器依赖改读新路径：
  - `prompt.baselineOfCard`、`store.startBand()`、`store.relationState().startText`：读 `profile.relationship`（单字符串；整块含称呼，与旧组语义一致）；
  - `awu_whoami.relationship` 返回该字符串；
  - `{{user}}` 宏仍读 `userPersona.displayName`；
  - `awu_forget` 仍走整棵 `aiwu` 的字符串叶子（`profile` 自动被扫；`legacy` 仍在跳过集）。
- 长度阈值：`LENGTH_LIMITS.description`（宿主 1200 警告）与客户端 `descriptionChars` 提高到 **1600**（因为 appearance 并入 description；软警告不阻断）。硬上限 `CARD_HARD_LIMITS.description` 仍 2000。`l1Static` 阈值保持 **3000**（不改）。

## 6. 编辑器 / 客户端改动

- `client/card-schema.ts`：GROUPS 9 组 18 字段（见 §3.1），`FIELD_META` 按新键重建（`projectsTo` 的 `ProjectionPath` 增 `'mes_example'`）；`toDraft/mergeCard/filledCount/isDirty/exportIssues` 适配 `profile` 根与 `mes_example`；`LEGACY_GROUP_TITLES` 更名/保留别名为新标题映射（若无人用则直接删除）。
- `client/card-editor.tsx` 继续按声明式 schema 渲染，不需要逐字段特殊分支；默认展开组由 `group.open` 控制。
- `client/index.tsx` 详情页：把 basic/personality/voice/relationship 的旧四段换成按新 GROUPS 主字段渲染（可复用 `entriesOf` / `Section`/`Field` 组件；`profile` 是 object；opening/mes_example 直接读取）；避免展示 `undefined`。
- `client/text.ts`：`roleOf` 读 `profile.一句话身份 → profile.身份与经历 → profile.关系与称呼`；`blurbOf` 读 `profile.身份与经历 → 一句话身份 → 性格`；中英文 detail 标题 key 更新；搜索/列表文案不崩。
- `client/api.ts`：`draftCard(name, role, blurb)` 产 v2 形状 `{ name, profile: { 一句话身份, 身份与经历 }, opening:'', openings:[], mes_example:'', source:'custom' }`；`saveCharacter` 文档更新。
- 兼容：若后端返回旧 v1 视图（未归一 / 旧宿主），客户端 `card-source` 仍可读；但我们升级同一插件前后端同版本，优先保证 v2；`card-source` 只判形态、不改形状，不做无谓大改。

## 7. 蒸馏 / 工具 / 文档

- `distill/flow-create.md` 与 `distill/flow.md` 的键名表、优先级、示例 JSON 全部改为 `extensions.aiwu.profile`（schema 2）。字段：`brief / appearance / personality / background / scenario / speech / boundaries / relationship`。不再让模型写 `voice.* / basic.* / world.* / interactionPref.*`。**`saveCardFromModel` 的 substantive 校验必须接受「只有 `extensions.aiwu.profile` 有内容、原生位全空」的卡**（`awu_card_save` 描述 / flow 中「只写 first_mes 就够」的旧口径同步改）；归一后自动投影出五个原生位。
- 优先级：first_mes → 外貌与声线 → 性格 → 背景与处境 → 关系与称呼 → 示例对话。把 `appearance` 加入 coverage 评估（有证据必须独立成栏；拿不到就 `[待补]`，不编）。世界观事实仍进世界书；不要把所有细节塞常驻。
- `awu_card_save` 接口说明保持「data 是 CCv3 data」；补充 `extensions.aiwu.profile` 形状提示（工具 description 已有，主要靠 flow 文档）。
- `saveCardFromModel`：重名摘要与警告读 **客户端 `CardView.profile` 中文键**（由 `toCardView` 产出）：`CardView.profile.一句话身份 / 身份与经历 / 外貌 / 说话与举止 / 关系与称呼`；**不混用 `aiwu.profile.*` 英文键**。警告：外貌空 → 建议补；speech 空 → 声线警告；`memoryAnchors` 不变。`mes_example` 空不新增警告噪音。
- `README.md`：最近更新加 v0.6.0；「兼容旧卡」段落改说旧 34 字段 / v1 aiwu 读时自动迁移到 schema 2，首次写盘留备份；酒馆兼容矩阵中 `description` 行说明外貌在 description。
- `docs/DEVELOPMENT.md`：追加 v0.6.0 章节（历史章节不改写，只标注旧 34 字段描述为 v0.5.x 历史）。
- `package.json` version → `0.6.0`；`lib/` 已 `.gitignore`（不提交），用 `npm run build` 本地重建；`package.json` 的 `files` 仍包含 `lib` 供 npm 发布，DSH 本地 link 也实际加载它。
- 预置卡（`presets/*/card.json`）转为 schema 2；三张卡补真实出处支持的外貌（查不到出处就留空并标注，不编造）。预置卡是种子源，另有 `store` 的 seed 装填逻辑要确认；本机已有用户卡不主动改写（只在保存时迁移），避免碰真实角色数据。
- `evidence` / `conflicts` 保持冻结归档；旧 evidence.items[].field 里的 v1 指针是历史审计，**不可执行**，不据此显示或读写。新蒸馏证据指向 `profile.*`。

## 8. 验收 / 测试计划

新增（verify-tavern / verify-distill / verify-session / verify-ui）：

1. V2 schema：`AWU_SCHEMA===2`；新卡可写 `profile.appearance`，`normalizeCard` 幂等，`toCardView` 往返一致。
2. v1 → v2：用三张旧 pre-v2 样例 / v1 aiwu 卡归一后，全部旧内容（按字段逐个）出现在对应新 profile 文本里；`legacy.v1Snapshot` 保留原件；无字段丢。
3. `description` 投影包含 `外貌：…`，`renderL1Static` 含外貌文字；`description`、L1 中不出现 v1 的重复段（interactionPref 段消失）。
4. `mes_example` 可编辑：`fromCardView` 写入 natives；`clearImportedForChangedSections` 会使 raw 让路；L1 立刻反映。
5. `imported.raw` 原文保真：未编辑的 imported 卡 `projectNative` 不覆盖 raw；编辑单个 profile 块只清该块对应 raw key。
6. machine fields：`baselineOfCard`、`relationState.startText`、`whoami.relationship` 使用 profile.relationship；`awu_forget` 能清 profile 文本；`userPersona.displayName` 宏不变。
7. 迁移备份：保存 schema1 CCv3 后 `card.aiwu-v1.bak.json` 存在且等于旧文件；再次保存不覆盖备份。
8. 客户端 schema 镜像：GROUPS 解析出的 `(root, field)` 与宿主 `VIEW_FIELD_SPEC` 逐字一致、总数 18、9 组。
9. `presets/*/card.json` normalize 后 schema 2，`appearance` 非空（或明确 `[待补]`），`mes_example` 非空；`lib/tavern.js` 加载生效。
10. 既有 10 套自检更新后全绿；`npm run build` 通过。
11. 只有 `extensions.aiwu.profile`（无任何原生位）的 `awu_card_save` 能成功落卡并投影出非空原生位；`tools.ts` 描述 / flow 不再说「只写 first_mes 就够」。
12. 内部卡「profile + 手写原生 description/system_prompt」归一后两者一致（原生全文被无损吸收进 profile）；首次保存后原文仍在 L1 / 不会消失；v1 刚升级卡不追加旧投影（不双份）。
13. 外部卡 raw.system_prompt / raw.post_history_instructions 在只改 speech / boundaries 后仍完整出现在 L1；raw.mes_example 在改示例对话后让路。
14. 半成品三态（schema 缺失 / schema1+profile / schema2+v1组）normalize 两次字节稳定、v1Snapshot 不被覆盖；V3/V2/旧中文 34 字段/直接 derive 四条入口都升级到 schema2。
15. 旧三张卡与 fixtures 的 `relationBaseline` 前后同档（丰川祥子 熟悉），`startText`/`whoami.relationship` 是整块字符串；`userPersona.displayName` / memoryAnchors / dynamicState 不变。
16. `verify-tavern` V18 增加 v2 golden（读本设计稿的 JSON 样例或内联）；V25 改 18 key / 9 组、按 `profile` 根核对；HTTP `GET /character`、`POST /character/save` 回传的 card 与新视图一致且不再有 basic/voice/interaction_pref。
17. 迁移备份：旧 schema1 CCv3 保存后 `card.aiwu-v1.bak.json` 存在且解析后等于旧文件；再次保存不覆盖；旧无 spec 34 字段卡仍写 `card.v1.bak.json`，不写 aiwu 备份。
18. 三张新预置 normalize→schema2、`profile.appearance` 有出处或 `[待补]`、`mes_example` 非空；`readCcV3` 结果正确。旧 fixtures 仍可迁移（不手改它们）。
19. 忘却：`profile` 文字被扫；被删词留在 `legacy.v1Snapshot` / 备份文件里是**有意**（不进 L1），写入验收说明；旧测试若断言全卡 JSON 不含关键词需限定到活动层。

## 9. 风险与回滚

- 最大风险：**迁移丢文本 / 双真相**。对策：确定性拼接、保留 v1Snapshot + 磁盘备份、round-trip 断言、`clearImportedForChangedSections` 重写、`projectNative` 只有一条路径。
- 机器字段依赖（relationBaseline / displayName / memoryAnchors / dynamicState）不能并入散文；保留并改读取点。
- `basic.age` 原本不注入是一个 bug 级现象；v2 把它并入 `background` → description → L1，年龄也恢复可见（只对 v2 自制卡；外部 raw 卡保持原文）。
- 回滚：**本次不保留 v0.5 读 v2 的能力**。`git revert` 后旧代码能读尚未迁移的旧卡，但读 v2 卡会空白，必须同时用 `card.aiwu-v1.bak.json`（v3 旧 schema1）/ `card.v1.bak.json`（旧无 spec 34 字段）手工还原；备份不替代 `legacy.v1Snapshot`。
- 已按复审拍定的决策：① `profile.scenario` 保留独立「世界与处境」；② `AWU_SCHEMA=2`，旧根清出活动层并快照进 legacy；③ 预置卡外貌必须有出处，查不到标 `[待补]` 不编；④ `toCardView/fromCardView` 为新名，`toLegacyView/fromLegacyView` 只做指向**新形状**的弃用别名；⑤ 称呼留关系块，speech 不含称呼；⑥ raw.system_prompt / post_history_instructions 为独立作者层不清；⑦ `description` 软阈值 1600 / `l1Static` 保持 3000。

## 10. 建议提交拆分

1. `docs+test spec`: 本设计稿、新的字段映射与测试计划（可先落）。
2. `feat(core): schema 2 + appearance + projection + migration`（tavern.ts / store.ts）。
3. `feat(ui): coarse card editor + mes_example`（card-schema.ts / editor / detail / text / api）。
4. `feat(distill): flow docs + awu_card_save warnings`；`chore(release): v0.6.0`（presets + README + package.json + lib 构建）。
5. `test: 全量 verify + v0.6.0 验收`。

## 11. 子代理复审清单

- 这个 schema 2 是否保持 CCv3 导出兼容？还有哪些写死旧字段的代码点？`grep` 词表：`voice\.|interactionPref|basic\.identity|world\.origin|memory_anchor|relationBaseline|toLegacyView|fromLegacyView|LEGACY_FIELD_SPEC` 等。
- 迁移映射是否有内容丢失 / 注水 / 语义错位；去重是否会误删不同语义的两条；`basic.age`、`realName`、`legacy.extra`、未知键是否保住。
- `imported.raw` 与 `profile` 的优先级在「用户编辑某个块」后是否一致，修改 `mes_example` 是否真的生效。
- `projectNative` 与 `renderL1Static` 是否仍会双份渲染（description 里的背景 vs scenario、speech vs system_prompt、boundaries vs post_history）。
- `baselineOfCard`、`store.startBand/relationState`、`awu_whoami`、`awu_forget`、`userPersona.displayName` 的读取点是否全部改到新路径。
- 迁移时 schema 1 → 2 对 V3 卡、旧中文 34 字段卡、无结构原生卡、已导入卡、只读 `normalizeCard` 的幂等性；能否重复调用。
- 备份文件与回滚路径；`lib` 构建与测试脚本更新；文档口径是否和新 schema 一致。
