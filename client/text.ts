/**
 * AI WITH U · 文案与角色卡解析
 *
 * 文案走宿主 locale 服务（`ctx.locale.register` + 槽位注入的 `t`），所以这里
 * 只提供两种语言的字典和一份「找不到就用中文」的兜底翻译器。
 * 角色卡解析单独放一处：卡是七字段的自由 JSON，UI 需要的只是几种稳定读法。
 */
import type { Card, CharacterSummary, DiaryEntry } from './api'

// ---------------------------------------------------------------- 语言字典

/** 字典键集合（中文是 source of truth；英文漏项在开发期一眼可见）。 */
const zh = {
  'badge.label': '角色管理',
  'badge.none': '未启用角色',
  'badge.busy': '切换中…',
  'badge.title': '角色扮演 · AI WITH U',
  'badge.open': '打开角色管理器',

  'panel.kicker': 'AI WITH U',
  'panel.title': '角色管理器',
  'panel.close': '收起面板',
  'panel.refresh': '刷新数据',
  // ---- 渲染异常兜底（entry.tsx 的 PanelBoundary 降级按钮）----
  'panel.crash': '角色管理器发生错误',
  'panel.crashRetry': '重试',
  // ---- 注入预览（GET /preview，只读快照）----
  'preview.entryShort': '预览',
  'preview.title': '本轮注入内容',
  'preview.hint': '只读快照：当前会话下一次请求使用的提示词内容。',
  'preview.loading': '正在读取注入内容…',
  'preview.failed': '无法读取注入预览：{reason}',
  'preview.unavailable': '宿主未提供注入预览接口（GET /preview）。',
  'preview.inactive': '启用角色卡后才会注入。',
  'preview.total': '总字符',
  'preview.l1': 'L1 角色设定',
  'preview.discipline': '纪律包',
  'preview.discipline.off': '关闭',
  'preview.discipline.lite': '精简',
  'preview.discipline.full': '完整',
  // ---- 纪律包胶囊（左栏工具栏；档位名复用上面的 preview.discipline.*）----
  'discipline.hint': '纪律包档位：关闭＝不注入；精简＝基础写作约束；完整＝增加语态锚点与日记自检。全局生效，不随角色切换。',
  'discipline.done': '纪律包已切换为「{level}」，下一轮回复生效。',
  'discipline.unavailable': '宿主未提供纪律包接口（需要重启宿主）。当前无法修改档位。',
  'preview.chars': '{n} 字',
  'preview.order': '顺序 {n}',
  'preview.emptySegment': '本轮为空',
  'preview.noSegments': '宿主未返回任何注入段。',
  'preview.refresh': '刷新',
  'preview.activeLabel': '启用中',
  'panel.dropCard': '角色卡文件请通过「导入角色卡」导入。',
  'panel.tab.roster': '角色簿',
  'panel.tab.diary': '日记',
  'panel.tab.stats': '统计',

  'stats.characters': '角色',
  'stats.memory': '记忆',
  'stats.turns': '对话',

  'active.none.title': '当前未启用角色',
  'active.none.hint': '启用角色卡后将注入角色设定；停用后移除相关提示词。',
  'active.mode.text': '纯文本',
  'active.mode.action': '文本 + 动作',
  'active.mode.switch': '切换模式',
  'active.session': '当前会话',
  'active.global': '全局',
  'active.sessionBound': '已绑定',
  'active.sessionInherit': '沿用全局',
  'active.globalNone': '未启用',
  'active.both': '本会话 / 全局',

  'roster.empty.title': '暂无角色卡',
  'roster.empty.hint': '可新建角色卡，或将原 ai-with-u 的 characters 目录移入插件目录。',
  'roster.count': '共 {n} 个',
  'roster.memory': '{n} 条记忆',
  'roster.never': '无互动记录',
  'roster.pick': '请从左侧选择角色卡',
  'roster.pickHint': '选择角色卡可查看详情、编辑设定与日记。',
  'roster.enabled': '全局',
  'roster.open': '打开 {name} 的角色页',
  'roster.boundHere': '本会话',
  'roster.searchPlaceholder': '搜索名称 / 身份 / 来源',
  'roster.searchEmpty': '未找到匹配「{keyword}」的角色。',
  'rail.now': '当前查看',

  // ---- 详情页溢出菜单 / 危险确认 / 列表搜索（第 1 批·W1-JSX）----
  'detail.more': '更多操作',
  'detail.export': '导出角色卡（JSON）',
  'detail.exportDone': '角色卡已导出',
  'detail.exportFailed': '导出失败：{reason}',
  'detail.deleteHint': '删除该角色卡文件。日记默认保留，可在确认对话框中勾选一并删除。',
  'detail.diaryMore': '查看全部日记（{n}）',
  'panel.backToList': '返回列表',
  'common.armedHint': '再次点击以确认；此操作无法撤销。',
  'common.armedOk': '确认执行',

  // ---- 导入酒馆卡（PNG / CHARX / JSON）----
  // ---- 两张卡的入口（同级并排：蒸馏 / 自创）----
  'cta.distill': '蒸馏角色卡',
  'cta.distillHint': '从作品或设定创建新角色卡',
  'cta.selfCreate': '自创角色卡',
  'cta.selfCreateHint': '从空白角色卡开始，可使用 AI 补全',
  'import.entryShort': '导入',
  'import.title': '导入角色卡',
  'import.hint': '支持 SillyTavern PNG 卡（tEXt / iTXt）、CHARX 压缩包与 JSON 文件。解析阶段不写入磁盘，确认后保存。',
  'import.pick': '选择文件',
  'import.pickHint': '可将 .png / .charx / .json 文件拖入此区域',
  'import.dropHint': '将文件拖入此区域，或点击「选择文件」。',
  'import.limit': '单文件上限 {max}。',
  'import.parsing': '正在解析卡片…',
  'import.tooLarge': '文件大小 {size}，超过上限 {max}。',
  'import.empty': '文件为空。',
  'import.badType': '仅支持 .png / .charx / .json 格式的角色卡文件（CHARX 也可能使用 .zip 扩展名）。',
  'import.format': '格式',
  'import.format.png': '酒馆 PNG',
  'import.format.charx': 'CHARX 压缩包',
  'import.format.json': 'JSON 卡',
  'import.name': '角色名',
  'import.warnings': '解析提示（{n} 条）',
  'import.noWarnings': '解析完成，无提示。',
  'import.warnGroup.parse': '解析提示',
  'import.warnGroup.lore': '世界书提示',
  'import.warnGroup.unsupported': '不支持的酒馆特性',
  'import.warnGroup.more': '还有 {n} 条',
  'import.conflictTitle': '已存在同名角色「{name}」',
  'import.conflictBody': '继续将覆盖该角色卡内容；日记与会话记录保留。',
  'import.overwrite': '覆盖并导入',
  'import.overwriteConfirm': '确认覆盖「{name}」的角色卡内容？此操作无法撤销。',
  'import.overwriteYes': '确认覆盖',
  'import.confirm': '保存到角色簿',
  'import.done': '已导入「{name}」',
  'import.readFailed': '无法读取文件（{name}）。请更换文件或确认文件未被占用。',
  'import.fileName': '文件',
  'import.retry': '重新选择文件',
  'import.mismatch': '保存后名称校验失败：预期「{expect}」，实际「{actual}」。请重试。',

  'diary.pick': '请先启用或选择角色，再查看日记。',
  'diary.empty': '暂无日记。对话内容将自动记录。',
  'diary.marker.timeline': '时',
  'diary.marker.notes': '记',
  'diary.search': '搜索日记',
  'diary.searchPlaceholder': '搜索时间线与心情札记',
  'diary.searchClear': '清除',
  'diary.hitCount': '{n} 条',
  'diary.noMatch': '未找到包含「{keyword}」的日记。',
  'diary.monthTitle': '{year} 年 {month} 月',
  'diary.export': '导出',
  'diary.exportHint': '导出为 markdown（{name}-日记-YYYYMMDD.md）',
  'diary.emptyFor': '{name} 暂无日记',
  'diary.emptyForHint': '对话开始后，日记会按日期显示在此处。',
  'diary.loadFailed': '无法加载日记。',


  'stats.title': '统计概览',
  'stats.source': '角色来源',
  'stats.source.custom': '自建',
  'stats.source.distill': '蒸馏',
  'stats.source.import': '导入',
  'stats.source.count': '{n} 张',
  'stats.recent': '最近活跃',
  'stats.root': '存放位置',
  'stats.none': '暂无数据',

  'detail.back': '返回',
  'detail.card': '角色卡',
  'detail.personality': '性格',
  'detail.voice': '声音',
  'detail.relationship': '关系',
  'detail.bindSession': '绑定到本会话',
  'detail.bindSessionOff': '解除绑定',
  'detail.globalOn': '全局启用',
  'detail.globalOff': '退出全局',
  'detail.delete': '删除',
  'detail.diary': '最近日记',
  'detail.diaryEmpty': '该角色暂无日记。',
  'detail.loadFailed': '无法加载角色卡。',

  'new.title': '自创角色卡',
  'new.name': '角色名',
  'new.namePlaceholder': '例如：虞照',
  'new.role': '一句话身份',
  'new.rolePlaceholder': '可选，例如：合租室友',
  'new.blurb': '身份与经历',
  'new.blurbPlaceholder': '可选，填写身份、来历与现状。',
  'new.preview': '将创建：',
  'new.confirm': '创建',
  'new.confirmAi': '保存并发送给 AI',
  'new.cancel': '取消',
  'new.nameRequired': '请输入角色名。',
  'new.nameTaken': '该名称已被使用。',
  'new.aiFill': '使用 AI 补全设定',
  'new.aiFillHint': '先保存骨架卡，再将补全指令发送到当前会话。AI 会询问若干问题后补全角色卡。',
  'new.aiFillSent': '骨架卡已保存，补全指令已发送到当前会话。AI 将先询问若干问题。',
  'new.aiFillFilled': '骨架卡已保存，补全指令已填入输入框。按回车发送。',
  'new.aiFillFilledBusy': '骨架卡已保存。当前会话正在生成回复，补全指令已填入输入框，请在本轮结束后按回车发送。',
  'new.aiArmFailed': '骨架卡已保存，但无法开启补全流程：{reason}',
  'new.saveFailed': '骨架卡保存失败：{reason}',
  'new.done': '已创建「{name}」',
  'new.createdTag': '角色卡：',
  'new.saveWarnHead': '「{name}」已保存，包含以下提示：',

  'delete.title': '删除角色',
  'delete.body': '确认删除「{name}」？此操作不会自动备份。',
  'delete.withMemory': '连同日记与记忆一起删除（不可恢复）',
  'delete.keepMemory': '角色卡删除后，日记文件会保留在磁盘上。',
  'delete.confirm': '确认删除',
  'delete.cancel': '取消',
  'delete.done': '已删除角色卡',
  'delete.doneWithMemory': '已删除角色卡及相关记忆',
  'forget.none': '没有找到包含该关键词的记忆。',

  'mode.title': '切换交互模式',
  'mode.text': '纯文本',
  'mode.textHint': '只输出语言内容，不输出动作或神态描写。',
  'mode.action': '文本 + 动作',
  'mode.actionHint': '动作与神态置于括号内，与台词区分。',
  'mode.pending': '已保存为默认值：启用角色后应用此模式。',
  'mode.picked': '已切换为「{mode}」。',

  'common.loading': '载入中…',
  'time.today': '今天',
  'time.yesterday': '昨天',
  'time.daysAgo': '{n} 天前',
  'common.retry': '重试',
  'common.cancel': '取消',
  'common.save': '保存',
  'common.unknown': '未知',
  'common.busy': '处理中…',
  'common.close': '关闭',
  'notice.close': '关闭提示',
  'notice.warnHead': '还有 {n} 条提示：',

  // ---- 记忆与剧情维护 ----
  'relation.title': '关系',
  'relation.turns': '{n} 轮',
  'relation.note': '关系档位由模型根据对话更新；此处显示起点档位。',
  'relation.baselineShort': '关系起点',
  'detail.lastActive': '最近互动',
  // ---- 会话绑定 / 全局启用的边界说明（可见文案，不塞 tooltip）----
  'bind.hint.session': '当前会话的提示词、日记与关系均使用此角色；其他会话不受影响。',
  'bind.hint.global': '未绑定角色卡的会话将使用此角色；已绑定的会话保持不变。',
  'bind.hint.globalOff': '当前为全局启用。退出后，未绑定角色卡的会话不再注入此角色（已绑定会话不受影响）。',
  'bind.hint.subagent': '子代理不扮演任何角色，也不继承会话绑定或全局角色。',
  'bind.noSession': '无法识别当前会话，仅能使用全局启用。',
  'bind.done.session': '已将会话绑定至「{name}」。',
  'bind.done.unbind': '已解除当前会话绑定，恢复使用全局角色。',
  'bind.done.global': '已全局启用「{name}」，未绑定角色卡的会话将使用该角色。',
  'bind.done.exitGlobal': '已退出全局启用。',
  // ---- 预设（只说「怎么说」，与角色卡正交）----
  'preset.entry': '预设',
  'preset.title': '预设',
  'preset.hint': '预设由一组可复用的提示词模块组成（文风、语气、越狱、回复规则），只描述表达方式，不包含角色事实。预设与角色卡相互独立：同一预设可用于任意角色，同一角色也可切换不同预设。',
  'preset.loading': '正在读取预设…',
  'preset.unavailable': '宿主未提供预设接口（/presets）。',
  'preset.issueUnnamed': '第 {n} 个模块',
  'preset.loadFailed': '无法读取预设：{reason}',
  'preset.refresh': '刷新',
  'preset.empty': '暂无预设。可导入 SillyTavern 提示词预设，或新建预设。',
  'preset.new': '新建预设',
  'preset.import': '导入预设',
  'preset.source.st': 'ST 导入',
  'preset.source.custom': '自建',
  'preset.badge.session': '本会话',
  'preset.badge.global': '全局',
  'preset.modules': '{n} 个模块',
  'preset.moduleRatio': '启用 {on}/{total}',
  'preset.editor.name': '预设名',
  'preset.editor.nameRequired': '请输入预设名称。',
  'preset.editor.namePlaceholder': '如：克制文风',
  'preset.editor.stats': '{modules} 个模块 · 共 {chars} 字',
  'preset.editor.addModule': '添加模块',
  'preset.editor.moduleName': '模块名',
  'preset.editor.moduleNamePlaceholder': '如：主线规则',
  'preset.editor.bodyPlaceholder': '填写表达方式相关的规则：文风、语气、禁用项、回复格式等。请勿填写角色事实。',
  'preset.editor.editBody': '全屏编辑',
  'preset.editor.deleteModule': '删除模块',
  'preset.editor.moveUp': '上移',
  'preset.editor.moveDown': '下移',
  'preset.editor.enabled': '启用',
  'preset.editor.empty': '这个预设还没有模块。',
  'preset.editor.limitModule': '模块「{name}」为 {chars} 字，超过单模块上限 {max}。请精简后保存。',
  'preset.editor.limitCount': '模块数为 {n}，超过上限 {max}。请合并后保存。',
  'preset.editor.save': '保存',
  'preset.editor.saved': '已保存（{modules} 个模块）',
  'preset.editor.saveFailed': '保存失败：{reason}',
  'preset.editor.mismatch': '保存后校验失败：预期 {expect} 个模块，实际 {actual} 个。',
  'preset.editor.discardBody': '当前预设的修改尚未保存，关闭后将丢失。',
  'preset.import.discardBody': '导入框内容尚未提交，离开后将清空。',
  'preset.editor.delete': '删除预设',
  'preset.editor.deleteConfirm': '确认删除「{name}」？此操作无法撤销。',
  'preset.editor.deleteConfirmYes': '确认删除',
  'preset.editor.deleted': '已删除预设。',
  'preset.use.session': '当前会话使用',
  'preset.use.global': '全局使用',
  'preset.use.none': '不使用',
  'preset.hint.session': '仅作用于当前会话；其他会话继续使用全局预设。',
  'preset.hint.global': '所有未设置预设的会话将使用此预设；已有会话设置保持不变。',
  'preset.hint.subagent': '子代理不扮演角色，也不注入预设。',
  'preset.noSession': '无法识别当前会话，仅能使用全局设置。',
  'preset.done.session': '已将「{name}」设为当前会话的预设。',
  'preset.done.global': '已将「{name}」设为全局预设；未设置预设的会话将使用此预设。',
  'preset.done.none': '已停用该作用域的预设。',
  'preset.import.title': '导入预设',
  'preset.import.paste': '粘贴 SillyTavern 预设 JSON',
  'preset.import.placeholder': '{ "prompts": [...], "prompt_order": [...] }',
  'preset.import.pick': '选择文件',
  'preset.import.fileHint': '或把 .json 拖进这个框',
  'preset.import.previewTitle': '预览',
  'preset.import.modules': '模块（{n} 个，启用 {on} 个）',
  'preset.import.dropped': '被丢弃（{n} 条）',
  'preset.import.warnings': '提示（{n} 条）',
  'preset.import.confirm': '确认导入',
  'preset.import.done': '已导入「{name}」',
  'preset.import.failed': '解析失败：{reason}',
  'preset.import.nothing': '这份 JSON 里没有可用模块。',
  'preset.import.noOrder': '这份 JSON 没有 prompt_order，已按 prompts 原顺序读取（启用状态取自条目自身）。',
  'preset.import.allDisabled': '该预设的条目主要为 SillyTavern 结构占位（角色描述、聊天历史等，由运行时填充）。本插件使用内置的底线与纪律包承担对应功能；如需文风规则，请手动添加模块。',
  'preset.import.readFailed': '无法读取该文件，请更换文件后重试。',
  'preset.import.drop.placeholder': '结构占位：由运行时填充，导入后为空标签。',
  'preset.import.drop.divider': '章节分隔线',
  'preset.import.drop.draft': '废稿',
  'preset.import.drop.spreset': 'SPreset 配置块（十万字符级 JS，不是提示词）',
  'preset.import.drop.empty': '内容为空',
  'preset.import.drop.comment': '只有注释',
  'preset.import.warn.inject': '{n} 条标记为「注入位置 1」。本插件无对应通道，已并入系统提示。',
  'preset.import.drop.titleOnly': '只有标题',
  'preset.import.drop.noname': '没有名字',
  'preset.import.drop.notFound': '找不到对应条目',
  'preset.import.drop.jsblock': 'JS 配置块（不是提示词）',
  'preset.import.drop.duplicate': '重复条目',
  'preset.import.warn.role': '{n} 条原为 user / assistant 角色。本插件仅提供系统提示段，语义会发生变化。',
  'preset.import.warn.cap': '模块数达到上限 {max}：后面的条目没有导入，请分批处理。',
  'preset.focusTitle': '编辑模块「{name}」',
  'preset.charsApprox': '约 {n} 字符',
  'preset.charsPerTurn': '启用后约 {n} 字符/轮',
  'preset.heavy': '重',
  'preset.heavy.confirm': '启用该预设后每轮约占用 {n} 字符，将明显增加 token 消耗。是否继续？',
  'preset.heavy.confirmYes': '仍要启用',
  'preset.macros.preview': '有 {n} 处 SillyTavern 变量无法展开（{list}），将按原文进入提示词。',
  'preset.macros.more': '等 {n} 种',
  'relation.none': '暂无关系记录',

  'opening.next': '换一句开场',
  'opening.history': '已有历史会话：对话进行中不会重发开场白，将由模型按既有语境续接。',
  'opening.needGenerate': '角色卡中没有备选开场白，需要模型生成候选。',
  'opening.rotated': '开场白已切换。',

  'diary.actions': '维护',
  'diary.edit': '改写',
  'diary.editTitle': '改写这条日记',
  'diary.editHint': '填写改写后的完整条目；保存后会同步更新会话摘要。',
  'diary.editDone': '已保存修改。',
  'diary.editRequired': '内容不能为空。',

  'forget.title': '忘记某事',
  'forget.hint': '输入关键词后，相关日记、会话记录与角色卡内容将一并清除。',
  'forget.keyword': '关键词',
  'forget.keywordPlaceholder': '例如：医院的约定',
  'forget.do': '忘记',
  'forget.done': '已忘记：{diary} 条日记、{session} 条会话记录、{card} 处角色卡。',
  'forget.keywordRequired': '请输入要遗忘的关键词。',

  'reset.title': '重新开始',
  'reset.session': '全新开始',
  'reset.sessionHint': '清空最近记录、心情、话题与轮数，保留日记。',
  'reset.all': '彻底重置',
  'reset.allHint': '删除全部日记并重置会话，恢复初始状态。此操作无法撤销。',
  'reset.sessionDone': '已全新开始，保留 {n} 条日记。',
  'reset.allDone': '已彻底重置，清除 {n} 条日记。',
  'reset.confirmTitle': '彻底重置「{name}」？',
  'reset.confirmBody': '将删除全部日记与会话记忆，角色卡保留。此操作无法撤销。',
  'reset.confirmWord': '彻底重置',
  'reset.sessionTitle': '全新开始「{name}」？',
  'reset.sessionBody': '清空最近记录、心情、话题与轮数，保留日记。此操作无法撤销。',
  'reset.sessionWord': '全新开始',

  // ---- 角色卡编辑器 ----
  'detail.edit': '编辑',
  'edit.title': '编辑角色卡',
  'edit.kicker': '角色卡编辑',
  'edit.progressHint': '已填写字段 / 总字段',
  'edit.readonlyHint': '角色名与来源为只读字段；重命名涉及目录变更，当前不支持在面板中修改。',
  'edit.versionMismatch': '宿主返回的角色卡视图与前端版本不一致。请完全退出并重启 DSH 后再编辑，避免以空字段覆盖原设定。',
  'edit.saved': '角色卡已保存',
  'edit.soulBadge': '核心字段',
  'edit.soulHint': '语言风格与行为习惯决定角色的表达一致性。',
  'edit.optional': '选填',
  'edit.listKind': '列表',
  'edit.listEmpty': '暂无条目',
  'edit.addItem': '添加条目',
  'edit.removeItem': '删除条目',
  'edit.save': '保存',
  'edit.dirty': '存在未保存的修改',
  'edit.clean': '暂无修改',
  'edit.discardTitle': '放弃未保存的更改？',
  'edit.discardBody': '当前修改尚未保存，关闭后将丢失。',
  'edit.keepEditing': '继续编辑',
  'edit.discard': '放弃更改',
  'edit.chars': '{n} 字',

  // ---- 世界书（角色卡编辑器第 11 个分区）----
  'lore.title': '世界书（设定条目）',
  'lore.hint': '关键词命中时才载入上下文；常驻条目每轮载入。改动在点击保存后写入。',
  'regex.blocked': '此角色卡包含 {n} 条酒馆正则脚本，已屏蔽：不会执行、不会注入提示词，也不影响对话。',
  'lore.unsupported': '该角色卡缺少完整 CCv3 对象，暂不支持编辑世界书。',
  'lore.entryCount': '{n} 条',
  'lore.chars': '{n} 字',
  'lore.empty': '还没有设定条目。',
  'lore.emptyHint': '仅当关键词命中时填入上下文。适用于地点、人物小传与专有名词等按需资料。',
  'lore.addFirst': '添加第一条设定',
  'lore.add': '添加条目',
  'lore.delete': '删除条目',
  'lore.moveUp': '上移',
  'lore.moveDown': '下移',
  'lore.expand': '展开编辑',
  'lore.collapse': '收起',
  'lore.name': '条目名',
  'lore.namePlaceholder': '如：雾港',
  'lore.keys': '关键词',
  'lore.keysPlaceholder': '以逗号分隔；命中任意一个即触发。',
  'lore.secondaryKeys': '次级关键词',
  'lore.secondaryKeysPlaceholder': '仅在启用「同时命中次级词」时参与判断。',
  'lore.content': '内容',
  'lore.contentPlaceholder': '命中后注入上下文的设定内容。',
  'lore.constant': '常驻（不依赖关键词，每轮载入）',
  'lore.constantShort': '常驻',
  'lore.noKeysShort': '无关键词',
  'lore.enabled': '启用',
  'lore.priority': '优先级',
  'lore.order': '插入顺序',
  'lore.advanced': '高级',
  'lore.position': '插入位置',
  'lore.position.before': '角色设定之前',
  'lore.position.after': '角色设定之后',
  'lore.caseSensitive': '区分大小写',
  'lore.selective': '需同时命中次级词',
  'lore.useRegex': '关键词按正则匹配',
  'lore.book': '书级设置',
  'lore.bookName': '世界书名',
  'lore.bookNamePlaceholder': '选填，只用于展示',
  'lore.bookDescription': '描述',
  'lore.bookDescriptionPlaceholder': '选填',
  'lore.scanDepth': '扫描深度',
  'lore.tokenBudget': 'token 预算',
  'lore.tokenBudgetOptional': '留空则使用宿主默认预算（6000 字）。',
  'lore.recursiveScanning': '递归扫描',
  'lore.healthPass': '检查通过，无待处理条目。',
  'lore.level.error': '错误',
  'lore.level.warn': '提醒',
  'lore.level.info': '提示',
  'lore.levelBadge': '{level} · {n} 条',
  'lore.summary': '{count} 条 · {chars} · 常驻 {constant} 条 · 本轮预算 {budgetEntries} 条 / {budgetChars} 字',
  'lore.issues.showInfo': '提示 {n} 条',
  'lore.issues.hideInfo': '收起提示',
  'lore.dropped.title': '本轮有 {n} 条设定超出预算未注入',
  'lore.dropped.budget': '预算 {entries} 条 / {chars} 字',
  'lore.dropped.budgetBoth': '最多 {entries} 条 · 关键词 {chars} 字 / 常驻 {constant} 字',
  'lore.dropped.constant': '常驻',
  'lore.dropped.keyword': '关键词命中',
  'lore.dropped.unknown': '超预算',
  // 宿主 diag.scope = 'constant-only' 时的一行中性说明（不是警告）：非生效卡只算常驻部分
  'lore.dropped.constantOnly': '该角色卡未启用时只统计常驻条目；以下为常驻条目的预算情况。',
  // 同样是 constant-only，但原因是「这张卡生效了、世界书缓存还没热」——不能套上一句
  'lore.dropped.cacheCold': '世界书缓存尚未生成（本会话尚无对话）；关键词部分暂无数据，以下为常驻条目的预算情况。',
  'lore.issue.no-keys': '该条目无关键词且未设为常驻，不会被触发。',
  'lore.issue.empty-content': '内容为空。',
  'lore.issue.long-entries': '{count} 条较长（最长 {detail} 字）。条目按需注入，通常无需修改。',
  'lore.issue.shared-keys': '{count} 个关键词被多条共用（最多 {detail} 条）。命中时这些条目会同时注入。',
  'lore.issue.content-too-long': '该条为 {detail}，单次命中将占用较大部分关键词预算，建议拆分。',
  'lore.issue.too-many-entries': '{detail} 条，超过建议上限 {max}。不会报错；超出预算的条目不会注入，可在本页「被裁条目」中查看。',
  'lore.issueFor': '「{name}」',
  'lore.issueUnnamed': '第 {n} 条',
  'lore.saveMismatch': '世界书保存失败：预期 {expect} 条，实际 {actual} 条。请重试。',
  'lore.saved': '世界书已保存',
  'lore.fullscreen': '全屏编辑',
  'lore.focusTitle': '编辑「{name}」的内容',

  // ---- 使用指南（第 4 个 tab）----
  'panel.tab.guide': '指南',
  'guide.notice.title': '会话与角色的对应关系',
  'guide.notice.body': '切换或启用、停用角色卡都会修改系统提示词，并使提示词缓存前缀失效。下一次请求将按未命中缓存处理之前的全部对话，会话越长，额外开销越大。频繁切换会重复产生该开销。建议更换角色时新建会话；同一会话持续对话不会因此增加开销。',
  'guide.quickstart.title': '快速开始',
  'guide.quickstart.step1': '在角色簿中选择角色卡，点击「启用」。',
  'guide.quickstart.step2': '返回任意会话即可直接发送消息，无需重新介绍背景。',
  'guide.quickstart.step3': '不再使用时点击「退出」，将同时卸载角色设定与相关工具。',
  'guide.help.title': '主要功能',
  'guide.help.1': '角色卡定义称呼、语气与表达节奏。',
  'guide.help.2': '对话内容自动记入日记，可在后续对话中检索。',
  'guide.help.3': '可通过面板编辑角色卡、查看日记、清除记忆，无需手动编辑文件。',
  'guide.help.4': '未启用角色时不影响开发、检索与命令执行。',
  'guide.sections.title': '面板分区',
  'guide.sections.rosterName': '角色簿',
  'guide.sections.roster': '选择角色卡、启用、查看详情及编辑角色卡。',
  'guide.sections.diaryName': '日记',
  'guide.sections.diary': '按天看记录，可改写、可忘记、可重置。',
  'guide.sections.statsName': '统计',
  'guide.sections.stats': '角色数、记忆数、对话轮数及数据存储位置。',
  'guide.tools.title': '模型可调用的 8 项工具',
  'guide.tools.diaryName': '日记',
  'guide.tools.diary': '写入新记录；按关键词检索旧记录。',
  'guide.tools.fixesName': '更正',
  'guide.tools.fixes': '改写指定条目；遗忘指定事件并同步清理三处内容。',
  'guide.tools.identityName': '身份',
  'guide.tools.identity': '查询当前角色；根据对话更新关系档位。',
  'guide.tools.openingName': '开场',
  'guide.tools.opening': '切换开场白；重新开始或完整重置。',
  'guide.tools.note': '共 8 项，仅在启用角色时注册，停用后卸载。',
  'guide.data.title': '数据存储位置',
  'guide.data.root': '~/.dsh/ai-with-u/',
  'guide.data.rootWindows': 'Windows: C:\\Users\\<你>\\.dsh\\ai-with-u\\',
  'guide.data.rootHint': '可通过环境变量 AIWU_STORAGE_ROOT 修改路径。',
  'guide.data.layout': '每个角色对应一个目录：card.json、diary.md、session.json。',
  'guide.data.backup': '备份：复制整个目录。恢复：复制回原位置并刷新。',
  'guide.data.import': '导入：将原 skill 的 characters/ 中各角色目录复制到 characters/ 后刷新面板。',
  'guide.data.note': '预置卡仅在 characters/ 中不存在时写入一次，不会覆盖已有角色卡。',
  'guide.faq.title': '常见问题',
  'guide.faq.q1': '切换会话后是否仍然生效？',
  'guide.faq.a1': '生效。启用状态存储在磁盘上，新会话与旧会话均适用，重启 DSH 后也会恢复。',
  'guide.faq.q2': '停用后是否还有残留？',
  'guide.faq.a2': '无。角色设定、8 项工具及相关声明会全部移除，系统提示词中不保留内容。',
  'guide.faq.q3': 'L0 底线是什么？',
  'guide.faq.a3': '启用期间注入的一段简短声明（约 370 字）：仅限定角色身份与表达方式，代码规范与安全约束保持不变。停用后同时移除。',

  // ---- 蒸馏角色卡（发送通道部分；粘贴校验的键等 CCv3 定稿再加）----
  'distill.entryTitle': '从作品蒸馏一张角色卡',
  'distill.title': '蒸馏角色卡',
  'distill.why': '该流程交由子代理执行：子代理负责检索资料、构建并保存角色卡；当前会话只需回答其问题。',
  'distill.step1': '点击「开始蒸馏」，指令将发送到当前对话',
  'distill.step2': 'AI 将按流程询问若干问题（语言风格、性格、关系等）',
  'distill.step3': '确认后，AI 将把角色卡保存到插件，角色簿中立即可见',
  'distill.noDockShort': '输入框未就绪',
  'distill.noDock': '当前没有可用的会话输入框：请先打开一个对话，或复制指令后手动粘贴',
  'distill.sent': '已发送，请在对话中继续',
  'distill.filled': '已填入输入框，按回车发送',
  'distill.busyFilled': '当前会话正在生成，指令未发送；已填入输入框，请在本轮结束后按回车发送',
  'distill.flowFailed': '无法读取蒸馏流程文件 distill/flow.md（插件安装不完整）',
  'distill.insertFailed': '无法将指令写入输入框（会话可能正在生成，或输入框已变更）；可先复制指令后再发送',
  'distill.submitFailed': '已填入输入框，但自动发送失败；按回车发送',
  'distill.copy': '复制指令',
  'distill.copied': '已复制',
  'distill.copyFailed': '复制失败，请手动选中下方内容复制',
  'distill.noProgress': '面板无法获取对话中的执行进度，仅显示已粘贴回来的结果；在点击保存前，磁盘内容不会改变。',
  'distill.entryHint': '从作品或设定创建角色卡',
  'distill.start': '开始蒸馏',
  'distill.done': '好',
  'distill.savedHint': '子代理完成后，新角色卡会自动出现在角色簿中。',
  'distill.armFailed': '无法开启蒸馏流程：{reason}',
  'distill.lastSaved': '新角色卡已保存：{name}',
}

type Dict = { [K in keyof typeof zh]: string }

const en: Dict = {
  'badge.label': 'Characters',
  'badge.none': 'No character',
  'badge.busy': 'Switching…',
  'badge.title': 'Roleplay · AI WITH U',
  'badge.open': 'Open character manager',

  'panel.kicker': 'AI WITH U',
  'panel.title': 'Character Manager',
  'panel.close': 'Close panel',
  'panel.refresh': 'Refresh',
  // ---- Render-crash fallback (PanelBoundary retry button in entry.tsx) ----
  'panel.crash': 'The character manager hit an error',
  'panel.crashRetry': 'Retry',
  // ---- Injection preview (GET /preview, read-only snapshot) ----
  'preview.entryShort': 'Preview',
  'preview.title': 'What goes into this turn',
  'preview.hint': 'Read-only snapshot of what the next request in this chat will inject into the prompt.',
  'preview.loading': 'Reading the injected content…',
  'preview.failed': 'Could not load the preview: {reason}',
  'preview.unavailable': 'The host preview endpoint is not ready yet (GET /preview).',
  'preview.inactive': 'Enable a card first — nothing is injected while idle.',
  'preview.total': 'Total chars',
  'preview.l1': 'L1 character',
  'preview.discipline': 'Discipline',
  'preview.discipline.off': 'Off',
  'preview.discipline.lite': 'Lite',
  'preview.discipline.full': 'Full',
  // ---- 纪律包胶囊（左栏工具栏；档位名复用上面的 preview.discipline.*）----
  'discipline.hint': 'Discipline: Off = inject nothing; Lite = core writing rules; Full = plus voice anchors and diary self-check. A global preference that survives character switches.',
  'discipline.done': 'Discipline set to {level}; it applies from the next reply.',
  'discipline.unavailable': 'This host version does not expose the discipline endpoint yet, so the level cannot be changed without a restart.',
  'preview.chars': '{n} chars',
  'preview.order': 'order {n}',
  'preview.emptySegment': 'Empty this turn',
  'preview.noSegments': 'The host returned no segments.',
  'preview.refresh': 'Refresh',
  'preview.activeLabel': 'Active',
  'panel.dropCard': 'Drop card files into “Import card”.',
  'panel.tab.roster': 'Roster',
  'panel.tab.diary': 'Diary',
  'panel.tab.stats': 'Stats',

  'stats.characters': 'Characters',
  'stats.memory': 'Memories',
  'stats.turns': 'Turns',

  'active.none.title': 'No character active',
  'active.none.hint': 'Pick a card and enable it — the persona plugs in instantly and unplugs cleanly.',
  'active.mode.text': 'Text only',
  'active.mode.action': 'Text + action',
  'active.mode.switch': 'Switch mode',
  'active.session': 'This chat',
  'active.global': 'Global',
  'active.sessionBound': 'bound',
  'active.sessionInherit': 'inherits global',
  'active.globalNone': 'not enabled',
  'active.both': 'this chat / global',

  'roster.empty.title': 'Your roster is empty',
  'roster.empty.hint': 'Create a card to begin, or move an existing characters folder into the plugin directory.',
  'roster.count': '{n} total',
  'roster.memory': '{n} memories',
  'roster.never': 'Never used',
  'roster.pick': 'Pick a card on the left',
  'roster.pickHint': 'Open one to see details, edit the persona, or read its diary',
  'roster.enabled': 'Global',
  'roster.open': 'Open {name}',
  'roster.boundHere': 'This chat',
  'roster.searchPlaceholder': 'Search name, role or source',
  'roster.searchEmpty': 'No character matched “{keyword}”.',
  'rail.now': 'Viewing',

  // ---- Detail overflow menu / destructive confirm / list search (batch 1, W1-JSX) ----
  'detail.more': 'More actions',
  'detail.export': 'Export card (JSON)',
  'detail.exportDone': 'Card exported',
  'detail.exportFailed': 'Export failed: {reason}',
  'detail.deleteHint': 'Removes this card file; the diary stays unless you tick it in the dialog.',
  'detail.diaryMore': 'See all in diary ({n})',
  'panel.backToList': 'Back to list',
  'common.armedHint': 'Click again to confirm — this cannot be undone.',
  'common.armedOk': 'Confirm',

  // ---- Importing a tavern card (PNG / CHARX / JSON) ----
  // ---- Card entries (peers in one row: distill / self-create) ----
  'cta.distill': 'Distill card',
  'cta.distillHint': 'Make a new card from a story or a setup',
  'cta.selfCreate': 'Create card',
  'cta.selfCreateHint': 'Write one from scratch, optionally AI-filled',
  'import.entryShort': 'Import',
  'import.title': 'Import character card',
  'import.hint': 'Tavern PNG cards (tEXt / iTXt), CHARX archives and plain JSON are supported. Parsing writes nothing — the card lands only after you confirm.',
  'import.pick': 'Choose a file',
  'import.pickHint': 'Or drag a .png / .charx / .json into this box',
  'import.dropHint': 'Drop the card into the dashed box, or choose a file.',
  'import.limit': 'One file up to {max} (base64 inflates by 4/3 — that is how the 16 MB request cap translates).',
  'import.parsing': 'Parsing the card…',
  'import.tooLarge': 'This file is {size}, over the {max} limit: the host import route carries base64 (×4/3), so a 16 MB request body works out to that.',
  'import.empty': 'That file is empty — try another card.',
  'import.badType': 'Only .png / .charx / .json card files are recognized (a CHARX may also be .zip).',
  'import.format': 'Format',
  'import.format.png': 'Tavern PNG',
  'import.format.charx': 'CHARX archive',
  'import.format.json': 'JSON card',
  'import.name': 'Name',
  'import.warnings': 'Parse notes ({n})',
  'import.noWarnings': 'Parsed cleanly — nothing to flag.',
  'import.warnGroup.parse': 'Parse notes',
  'import.warnGroup.lore': 'World-book notes',
  'import.warnGroup.unsupported': 'Unsupported Tavern features',
  'import.warnGroup.more': '{n} more',
  'import.conflictTitle': 'A character named “{name}” already exists',
  'import.conflictBody': 'Continuing overwrites this card’s content; its diary and session stay.',
  'import.overwrite': 'Overwrite and import',
  'import.overwriteConfirm': 'Overwrite the card content of “{name}”? This cannot be undone.',
  'import.overwriteYes': 'Overwrite',
  'import.confirm': 'Save to roster',
  'import.done': 'Imported “{name}”',
  'import.readFailed': 'Could not read {name}: try another card, or make sure no other program holds it open.',
  'import.fileName': 'File',
  'import.retry': 'Pick another file',
  'import.mismatch': 'Read-back name does not match: expected “{expect}”, got “{actual}”. The write may not have landed — please retry.',

  'diary.pick': 'Enable or pick a character to read its diary.',
  'diary.empty': 'No days written yet. Conversations are recorded here automatically.',
  'diary.marker.timeline': 'T',
  'diary.marker.notes': 'N',
  'diary.search': 'Search diary',
  'diary.searchPlaceholder': 'Keyword — searches timeline and notes',
  'diary.searchClear': 'Clear',
  'diary.hitCount': '{n} lines',
  'diary.noMatch': 'No diary lines matched “{keyword}”.',
  'diary.monthTitle': '{month}/{year}',
  'diary.export': 'Export',
  'diary.exportHint': 'Export as markdown ({name}-diary-YYYYMMDD.md)',
  'diary.emptyFor': '{name} has no diary yet',
  'diary.emptyForHint': 'Chat a little and TA will start keeping notes; days are recorded here.',
  'diary.loadFailed': 'This diary could not be loaded',


  'stats.title': 'How thick this volume is',
  'stats.source': 'By source',
  'stats.source.custom': 'Created here',
  'stats.source.distill': 'Distilled',
  'stats.source.import': 'Imported',
  'stats.source.count': '{n} cards',
  'stats.recent': 'Recently active',
  'stats.root': 'Storage location',
  'stats.none': 'No data yet',

  'detail.back': 'Back',
  'detail.card': 'Character card',
  'detail.personality': 'Personality',
  'detail.voice': 'Voice',
  'detail.relationship': 'Relationship',
  'detail.bindSession': 'Bind to this chat',
  'detail.bindSessionOff': 'Unbind',
  'detail.globalOn': 'Enable globally',
  'detail.globalOff': 'Exit global',
  'detail.delete': 'Delete',
  'detail.diary': 'Recent diary',
  'detail.diaryEmpty': 'This character has no diary yet.',
  'detail.loadFailed': 'This character could not be loaded',

  'new.title': 'Create a card',
  'new.name': 'Name',
  'new.namePlaceholder': 'e.g. Yuzhao',
  'new.role': 'One-line identity',
  'new.rolePlaceholder': 'Optional, e.g. roommate',
  'new.blurb': 'Identity & history',
  'new.blurbPlaceholder': 'Optional, one line about who they are to you',
  'new.preview': 'Will create: ',
  'new.confirm': 'Create',
  'new.confirmAi': 'Save and send to AI',
  'new.cancel': 'Cancel',
  'new.nameRequired': 'Give the character a name first.',
  'new.nameTaken': 'That name is already taken.',
  'new.aiFill': 'Let the AI fill in the persona',
  'new.aiFillHint': 'The skeleton card is saved first, then the fill-in prompt goes into the current chat: the AI asks a few questions and completes the card itself.',
  'new.aiFillSent': 'Skeleton card saved and the prompt sent to the current chat — the AI will ask a few questions first.',
  'new.aiFillFilled': 'Skeleton card saved and the prompt filled into the input: press Enter to send it to the AI.',
  'new.aiFillFilledBusy': 'Skeleton card saved; the chat is generating, so the prompt sits in the input — press Enter once this turn ends.',
  'new.aiArmFailed': 'Skeleton card saved, but the fill-in channel could not be opened: {reason}',
  'new.saveFailed': 'Could not save the skeleton card: {reason}',
  'new.done': 'Created “{name}”',
  'new.createdTag': 'Card: ',
  'new.saveWarnHead': '“{name}” saved, with a few notes:',

  'delete.title': 'Delete character',
  'delete.body': 'Delete “{name}”? This cannot be undone.',
  'delete.withMemory': 'Also delete diary and memories (permanent)',
  'delete.keepMemory': 'The diary file stays on disk if you keep memories.',
  'delete.confirm': 'Delete',
  'delete.cancel': 'Keep it',
  'delete.done': 'Character deleted',
  'delete.doneWithMemory': 'Character and memories deleted',
  'forget.none': 'No memory matched that keyword.',

  'mode.title': 'Interaction mode',
  'mode.text': 'Text only',
  'mode.textHint': 'No action beats; tone and pauses carry it',
  'mode.action': 'Text + action',
  'mode.actionHint': 'Action beats in parentheses, separate from speech',
  'mode.pending': 'Saved as the default: it applies as soon as a character is enabled.',
  'mode.picked': 'Mode set to {mode}.',

  'common.loading': 'Loading…',
  'time.today': 'Today',
  'time.yesterday': 'Yesterday',
  'time.daysAgo': '{n} days ago',
  'common.retry': 'Retry',
  'common.cancel': 'Cancel',
  'common.save': 'Save',
  'common.unknown': 'Unknown',
  'common.busy': 'Working…',
  'common.close': 'Close',
  'notice.close': 'Dismiss notice',
  'notice.warnHead': '{n} more note(s):',

  'relation.title': 'Relationship',
  'relation.turns': '{n} turns',
  'relation.note': 'The live band is computed by the model from the conversation; this shows only the starting anchor.',
  'relation.baselineShort': 'Starts at',
  'detail.lastActive': 'Last active',
  // ---- Chat binding / global enable boundaries (visible copy, not tooltips) ----
  'bind.hint.session': 'This chat’s prompt, diary and relationship follow this character; other chats are unaffected.',
  'bind.hint.global': 'Every unbound chat switches to this character; chats that are already bound stay put.',
  'bind.hint.globalOff': 'Currently enabled globally: after exiting, unbound chats no longer get this character (chats bound to it are unaffected).',
  'bind.hint.subagent': 'Sub-agents never play a character: they inherit neither this chat’s binding nor the global one.',
  'bind.noSession': 'This chat cannot be identified, so only global enabling is available.',
  'bind.done.session': '“{name}” is now bound to this chat (its prompt, diary and relationship follow it).',
  'bind.done.unbind': 'This chat is unbound and falls back to the global character.',
  'bind.done.global': '“{name}” is now enabled globally; unbound chats switch to it.',
  'bind.done.exitGlobal': 'Global enable turned off.',
  // ---- Presets (only "how to speak"; orthogonal to character cards) ----
  'preset.entry': 'Presets',
  'preset.title': 'Presets',
  'preset.hint': 'A preset is a reusable set of prompt modules (style, tone, jailbreak, reply rules). It only describes how to speak, never who the character is. Presets are orthogonal to cards: one preset works with any character, and one character can switch presets.',
  'preset.loading': 'Loading presets…',
  'preset.unavailable': 'The host preset endpoint is not ready yet (/presets).',
  'preset.issueUnnamed': 'Module {n}',
  'preset.loadFailed': 'Could not load presets: {reason}',
  'preset.refresh': 'Refresh',
  'preset.empty': 'No presets yet. Import a SillyTavern prompt preset, or build one from scratch.',
  'preset.new': 'New preset',
  'preset.import': 'Import preset',
  'preset.source.st': 'from ST',
  'preset.source.custom': 'custom',
  'preset.badge.session': 'this chat',
  'preset.badge.global': 'global',
  'preset.modules': '{n} modules',
  'preset.moduleRatio': '{on}/{total} on',
  'preset.editor.name': 'Preset name',
  'preset.editor.nameRequired': 'Give the preset a name first.',
  'preset.editor.namePlaceholder': 'e.g. Restrained style',
  'preset.editor.stats': '{modules} modules · {chars} chars',
  'preset.editor.addModule': 'Add module',
  'preset.editor.moduleName': 'Module name',
  'preset.editor.moduleNamePlaceholder': 'e.g. Main rules',
  'preset.editor.bodyPlaceholder': 'Only how to speak: style, tone, prohibitions, reply format… no character facts',
  'preset.editor.editBody': 'Full screen',
  'preset.editor.deleteModule': 'Delete module',
  'preset.editor.moveUp': 'Move up',
  'preset.editor.moveDown': 'Move down',
  'preset.editor.enabled': 'Enabled',
  'preset.editor.empty': 'This preset has no modules yet.',
  'preset.editor.limitModule': 'Module “{name}” is {chars} chars, over the {max}-char per-module limit: saving will be refused — trim it first.',
  'preset.editor.limitCount': '{n} modules, over the {max}-module limit: saving will be refused — merge some first.',
  'preset.editor.save': 'Save',
  'preset.editor.saved': 'Saved ({modules} modules)',
  'preset.editor.saveFailed': 'Save failed: {reason}',
  'preset.editor.mismatch': 'Read-back mismatch after saving: expected {expect} modules, got {actual}.',
  'preset.editor.discardBody': 'This preset has unsaved changes; closing loses them.',
  'preset.import.discardBody': 'The pasted preset JSON has not been imported yet; leaving clears it.',
  'preset.editor.delete': 'Delete preset',
  'preset.editor.deleteConfirm': 'Delete “{name}”? This cannot be undone.',
  'preset.editor.deleteConfirmYes': 'Delete',
  'preset.editor.deleted': 'Preset deleted.',
  'preset.use.session': 'Use in this chat',
  'preset.use.global': 'Use globally',
  'preset.use.none': 'Don’t use',
  'preset.hint.session': 'Only this chat is affected; other chats keep using the global preset.',
  'preset.hint.global': 'Every chat without its own preset uses it; chats that already have one stay put.',
  'preset.hint.subagent': 'Sub-agents get no preset at all — they do not play a character, so there is no voice layer to apply.',
  'preset.noSession': 'This chat cannot be identified, so only global use is available.',
  'preset.done.session': '“{name}” is now this chat’s preset.',
  'preset.done.global': '“{name}” is now the global preset; chats without their own use it.',
  'preset.done.none': 'Preset turned off for that scope.',
  'preset.import.title': 'Import preset',
  'preset.import.paste': 'Paste a SillyTavern preset JSON',
  'preset.import.placeholder': '{ "prompts": [...], "prompt_order": [...] }',
  'preset.import.pick': 'Choose a file',
  'preset.import.fileHint': 'Or drop a .json into this box',
  'preset.import.previewTitle': 'Preview',
  'preset.import.modules': 'Modules ({n}, {on} enabled)',
  'preset.import.dropped': 'Dropped ({n})',
  'preset.import.warnings': 'Notes ({n})',
  'preset.import.confirm': 'Import',
  'preset.import.done': 'Imported “{name}”',
  'preset.import.failed': 'Parse failed: {reason}',
  'preset.import.nothing': 'No usable modules in this JSON.',
  'preset.import.noOrder': 'This JSON has no prompt_order, so modules were read in prompts order (enabled state taken from each entry).',
  'preset.import.allDisabled': 'Most entries in this preset are ST structural slots (character description, chat history…) filled by ST at runtime — this plugin covers that part with its own baseline and discipline sections. Add modules by hand if you want style rules.',
  'preset.import.readFailed': 'Could not read that file — try another one.',
  'preset.import.drop.placeholder': 'Structural slot filled at runtime — moving it over would just be an empty label',
  'preset.import.drop.divider': 'Section divider',
  'preset.import.drop.draft': 'Draft entry',
  'preset.import.drop.spreset': 'SPreset config block (huge JS blob, not prompt text)',
  'preset.import.drop.empty': 'Empty content',
  'preset.import.drop.comment': 'Comment only',
  'preset.import.warn.inject': '{n} entries are marked “injection position 1”, which has no channel here — they were folded into the system prompt.',
  'preset.import.drop.titleOnly': 'Title only',
  'preset.import.drop.noname': 'No name',
  'preset.import.drop.notFound': 'No matching prompt',
  'preset.import.drop.jsblock': 'JS config block (not prompt text)',
  'preset.import.drop.duplicate': 'Duplicate entry',
  'preset.import.warn.role': '{n} entries were user/assistant role: this plugin only has a system-prompt segment, so their semantics change.',
  'preset.import.warn.cap': 'Hit the {max}-module limit: the remaining entries were skipped — import them in batches.',
  'preset.focusTitle': 'Edit module “{name}”',
  'preset.charsApprox': '~{n} chars',
  'preset.charsPerTurn': 'about {n} chars per turn',
  'preset.heavy': 'heavy',
  'preset.heavy.confirm': 'This preset adds about {n} chars per turn, a noticeable token cost. Enable anyway?',
  'preset.heavy.confirmYes': 'Enable anyway',
  'preset.macros.preview': '{n} ST variables cannot be expanded ({list}); they will enter the prompt verbatim.',
  'preset.macros.more': 'and {n} more',
  'relation.none': 'No relationship record yet',

  'opening.next': 'Next opening',
  'opening.history': 'History exists: the opening is not replayed mid-conversation; the model changes tone instead.',
  'opening.needGenerate': 'No candidate openings in the card; the model must generate some first.',
  'opening.rotated': 'Opening rotated.',

  'diary.actions': 'Maintain',
  'diary.edit': 'Rewrite',
  'diary.editTitle': 'Rewrite this diary line',
  'diary.editHint': 'The full replacement text; the session summary updates too.',
  'diary.editDone': 'Rewritten.',
  'diary.editRequired': 'Text cannot be empty.',

  'forget.title': 'Forget something',
  'forget.hint': 'Enter a keyword to remove it from the diary, recent session records and the card.',
  'forget.keyword': 'Keyword',
  'forget.keywordPlaceholder': 'e.g. the hospital promise',
  'forget.do': 'Forget',
  'forget.done': 'Forgotten: {diary} diary lines, {session} session records, {card} card fields.',
  'forget.keywordRequired': 'Enter a keyword first.',

  'reset.title': 'Start over',
  'reset.session': 'Fresh start',
  'reset.sessionHint': 'Clears recent records, mood, topic and turn count. The diary stays.',
  'reset.all': 'Full reset',
  'reset.allHint': 'Clears the diary too, back to a first meeting. Irreversible.',
  'reset.sessionDone': 'Fresh start done; {n} diary entries kept.',
  'reset.allDone': 'Full reset done; {n} diary entries cleared.',
  'reset.confirmTitle': 'Fully reset “{name}”?',
  'reset.confirmBody': 'This deletes the entire diary and session memory. The character card itself stays. It cannot be undone.',
  'reset.confirmWord': 'Full reset',
  'reset.sessionTitle': 'Fresh start for “{name}”?',
  'reset.sessionBody': 'Clears recent records, mood, topic and turn count; the diary stays. This cannot be undone.',
  'reset.sessionWord': 'Fresh start',

  'detail.edit': 'Edit',
  'edit.title': 'Edit character card',
  'edit.kicker': 'CARD EDITOR',
  'edit.progressHint': 'Filled fields / total',
  'edit.readonlyHint': 'Name and source are read-only: renaming would move the folder, which the panel does not do yet.',
  'edit.versionMismatch': 'The host card view does not match this client version. Fully quit and restart DSH before editing, to avoid overwriting fields with empty values.',
  'edit.saved': 'Character card saved',
  'edit.soulBadge': 'Soul field',
  'edit.soulHint': 'Voice decides whether the character sounds like himself — it shapes the feel more than the plot does.',
  'edit.optional': 'Optional',
  'edit.listKind': 'list',
  'edit.listEmpty': 'No items yet',
  'edit.addItem': 'Add item',
  'edit.removeItem': 'Remove item',
  'edit.save': 'Save',
  'edit.dirty': 'Unsaved changes',
  'edit.clean': 'No changes',
  'edit.discardTitle': 'Discard unsaved changes?',
  'edit.discardBody': 'Your edits to this character card have not been saved; closing loses them.',
  'edit.keepEditing': 'Keep editing',
  'edit.discard': 'Discard',
  'edit.chars': '{n} chars',

  // ---- World book (11th card-editor section) ----
  'lore.title': 'World book (lore entries)',
  'lore.hint': 'Entries enter the context only when a keyword hits; constant entries ride every turn. Changes land only when you press Save.',
  'regex.blocked': 'This card carries {n} Tavern regex script(s), blocked: never executed, never injected into the prompt, no effect on chats.',
  'lore.unsupported': 'This card has no full CCv3 object (legacy format or the host did not provide it), so the world book cannot be edited here.',
  'lore.entryCount': '{n} entries',
  'lore.chars': '{n} chars',
  'lore.empty': 'No lore entries yet.',
  'lore.emptyHint': 'Entries reach the model only on a keyword hit — ideal for place names, mini-bios and jargon that matters only when used.',
  'lore.addFirst': 'Add the first entry',
  'lore.add': 'Add entry',
  'lore.delete': 'Delete entry',
  'lore.moveUp': 'Move up',
  'lore.moveDown': 'Move down',
  'lore.expand': 'Expand',
  'lore.collapse': 'Collapse',
  'lore.name': 'Title',
  'lore.namePlaceholder': 'e.g. Mistport',
  'lore.keys': 'Keywords',
  'lore.keysPlaceholder': 'Comma separated; any hit triggers the entry',
  'lore.secondaryKeys': 'Secondary keywords',
  'lore.secondaryKeysPlaceholder': 'Only used when “require secondary hit” is on',
  'lore.content': 'Content',
  'lore.contentPlaceholder': 'The lore handed to the model on a hit',
  'lore.constant': 'Constant (no keyword check, every turn)',
  'lore.constantShort': 'Constant',
  'lore.noKeysShort': 'No keywords',
  'lore.enabled': 'Enabled',
  'lore.priority': 'Priority',
  'lore.order': 'Insertion order',
  'lore.advanced': 'Advanced',
  'lore.position': 'Position',
  'lore.position.before': 'Before character',
  'lore.position.after': 'After character',
  'lore.caseSensitive': 'Case sensitive',
  'lore.selective': 'Require secondary hit',
  'lore.useRegex': 'Keywords are regex',
  'lore.book': 'Book settings',
  'lore.bookName': 'Book name',
  'lore.bookNamePlaceholder': 'Optional, display only',
  'lore.bookDescription': 'Description',
  'lore.bookDescriptionPlaceholder': 'Optional',
  'lore.scanDepth': 'Scan depth',
  'lore.tokenBudget': 'Token budget',
  'lore.tokenBudgetOptional': 'Empty = host default budget (6,000 chars)',
  'lore.recursiveScanning': 'Recursive scanning',
  'lore.healthPass': 'All clear: nothing needs your attention',
  'lore.level.error': 'Errors',
  'lore.level.warn': 'Warnings',
  'lore.level.info': 'Notes',
  'lore.levelBadge': '{level} · {n}',
  'lore.summary': '{count} entries · {chars} · {constant} constant · budget {budgetEntries} / {budgetChars} chars per turn',
  'lore.issues.showInfo': '{n} notes',
  'lore.issues.hideInfo': 'Hide notes',
  'lore.dropped.title': '{n} entries were dropped by this turn’s budget',
  'lore.dropped.budget': 'budget {entries} entries / {chars} chars',
  'lore.dropped.budgetBoth': 'up to {entries} entries · keyword {chars} / constant {constant} chars',
  'lore.dropped.constant': 'Constant',
  'lore.dropped.keyword': 'Keyword hit',
  'lore.dropped.unknown': 'Over budget',
  // 宿主 diag.scope = 'constant-only' 时的一行中性说明（不是警告）：非生效卡只算常驻部分
  'lore.dropped.constantOnly': 'The keyword half only has data while this character is the active one; below is the constant-entry budget.',
  // 同样是 constant-only，但原因是「这张卡生效了、世界书缓存还没热」——不能套上一句
  'lore.dropped.cacheCold': 'The lorebook cache is not warm yet (no turn has run in this chat), so the keyword half has no data yet; below is the constant-entry budget.',
  'lore.issue.no-keys': 'No keywords and not constant: this entry can never trigger.',
  'lore.issue.empty-content': 'Content is empty.',
  'lore.issue.long-entries': '{count} long entries (longest {detail} chars) · entries are injected on demand, so they only use the budget when they hit — usually nothing to fix.',
  'lore.issue.shared-keys': '{count} keywords are shared by several entries (up to {detail}) · Tavern injects them together anyway, so they show up as a group on a hit.',
  'lore.issue.content-too-long': '{detail} — a hit on this one alone eats half the keyword budget; consider splitting it.',
  'lore.issue.too-many-entries': '{detail} entries, above the suggested {max} · nothing errors out; entries over budget simply never reach the prompt — see the “dropped entries” list at the top of this page.',
  'lore.issueFor': '“{name}”',
  'lore.issueUnnamed': 'Entry {n}',
  'lore.saveMismatch': 'The world book did not stick: expected {expect} entries, read back {actual}. Retry; if it persists the back end is dropping character_book.',
  'lore.saved': 'World book saved',
  'lore.fullscreen': 'Full screen',
  'lore.focusTitle': 'Edit the content of “{name}”',

  // ---- Guide (4th tab) ----
  'panel.tab.guide': 'Guide',
  'guide.notice.title': 'One session, one character',
  'guide.notice.body': 'Switching or plugging cards in and out rewrites the system prompt, so the cached prefix dies on the spot. The next request has to re-read the whole history at the non-cached price — a one-off catch-up charge that grows with how long the session already is. Switching often means paying it over and over. Open a new chat when you switch characters; chatting continuously in one session does not cost extra by itself.',
  'guide.quickstart.title': 'Three steps',
  'guide.quickstart.step1': 'Pick a card in the roster and press Enable.',
  'guide.quickstart.step2': 'Return to any chat and just type; no reintroduction needed.',
  'guide.quickstart.step3': 'Press Exit and the persona and its tools come off together.',
  'guide.help.title': 'What it does',
  'guide.help.1': 'One card is one person: wording, tone and rhythm come from it.',
  'guide.help.2': 'Talks go into a diary, so the character remembers next time.',
  'guide.help.3': 'Cards, diaries and memory cleanup all live in this panel.',
  'guide.help.4': 'While off, coding, research and commands are untouched.',
  'guide.sections.title': 'The three tabs',
  'guide.sections.rosterName': 'Roster',
  'guide.sections.roster': 'pick a card, enable it, view details, edit the card.',
  'guide.sections.diaryName': 'Diary',
  'guide.sections.diary': 'entries by day; rewrite, forget or reset them.',
  'guide.sections.statsName': 'Stats',
  'guide.sections.stats': 'characters, memories, turns, and where the data lives.',
  'guide.tools.title': 'What the model can do',
  'guide.tools.diaryName': 'Diary',
  'guide.tools.diary': 'write new notes; search older ones by keyword.',
  'guide.tools.fixesName': 'Fixes',
  'guide.tools.fixes': 'rewrite a line; forget one thing across all three places.',
  'guide.tools.identityName': 'Identity',
  'guide.tools.identity': 'who it is now; recompute the relationship band.',
  'guide.tools.openingName': 'Opening',
  'guide.tools.opening': 'another opening; start over, or reset everything.',
  'guide.tools.note': 'Eight in all; mounted only while a character is enabled.',
  'guide.data.title': 'Where the data lives',
  'guide.data.root': '~/.dsh/ai-with-u/',
  'guide.data.rootWindows': 'Windows: C:\\Users\\<you>\\.dsh\\ai-with-u\\',
  'guide.data.rootHint': 'Change it with the AIWU_STORAGE_ROOT environment variable.',
  'guide.data.layout': 'One folder per character: card.json, diary.md, session.json.',
  'guide.data.backup': 'Backup: copy the whole folder; restore it and hit refresh.',
  'guide.data.import': 'Import: paste each old-skill character folder into characters/, then refresh.',
  'guide.data.note': 'Presets seed once, only when characters/ is absent; yours are never overwritten.',
  'guide.faq.title': 'Common questions',
  'guide.faq.q1': 'Does it carry into new chats?',
  'guide.faq.a1': 'Yes. The state is saved to disk; new and old chats both get the persona, and a restart keeps it.',
  'guide.faq.q2': 'Anything left after Exit?',
  'guide.faq.a2': 'Nothing. The persona, all eight tools and the baseline are unmounted together — not a single character stays in the system prompt.',
  'guide.faq.q3': 'What is the L0 baseline?',
  'guide.faq.a3': 'A short notice injected only while a character is active (~370 chars): only "who I am / how I speak" steps aside; code and safety rules still apply. It disappears on Exit.',

  // ---- Distillation (send channel only; paste-validation keys land with CCv3) ----
  'distill.entryTitle': 'Distill a card from a story',
  'distill.title': 'Distill a character card',
  'distill.why': 'The AI hands this to a sub-agent — it researches, builds and saves the card itself, so your chat is not taken over by the six-phase run. You just answer its questions.',
  'distill.step1': 'Click Start — the prompt goes straight into the current chat',
  'distill.step2': 'It asks a few questions by phase (voice, personality, relationship…)',
  'distill.step3': 'Once done it saves the card itself — it shows up in your roster right away',
  'distill.noDockShort': 'No chat yet',
  'distill.noDock': 'No chat composer available: open a chat, or copy the prompt and paste it yourself',
  'distill.sent': 'Sent — continue in the chat',
  'distill.filled': 'Filled into the input — press Enter to send',
  'distill.busyFilled': 'The chat is busy, so nothing was submitted; the prompt is in the input — press Enter once this turn ends',
  'distill.flowFailed': 'Cannot read distill/flow.md (incomplete install)',
  'distill.insertFailed': 'Could not write into the input (the chat may be busy, or the draft just changed); copy it and retry',
  'distill.submitFailed': 'Filled, but auto-submit failed — just press Enter',
  'distill.copy': 'Copy prompt',
  'distill.copied': 'Copied',
  'distill.copyFailed': 'Copy failed — select the text below manually',
  'distill.noProgress': 'The panel cannot see the chat, so it only shows what you pasted back. Nothing is written to disk until you save.',
  'distill.entryHint': 'Make a card from a story or a setup',
  'distill.start': 'Start distilling',
  'distill.done': 'Done',
  'distill.savedHint': 'It appears in your roster automatically when the sub-agent finishes — nothing to copy',
  'distill.armFailed': 'Could not open the distillation channel: {reason}',
  'distill.lastSaved': 'New card saved: {name}',
}

export const localeDictionaries = { zh, en }

/** 翻译器：`t('roster.memory', { n: 3 })`。缺失的 key 原样返回，开发期一眼能看出来。 */
export type Translate = (key: string, params?: Record<string, string | number>) => string

/**
 * 生成一个翻译器。
 *
 * 宿主会在槽位注入 `t`（已绑定本插件命名空间）；拿不到时（例如早期版本）
 * 退回本地中文词典，保证文案永远不会是裸 key。
 */
export function makeTranslator(t?: (key: string, params?: Record<string, string | number>) => string): Translate {
  const fallback = zh as Record<string, string>
  return (key, params) => {
    let template: string | undefined
    if (typeof t === 'function') {
      try {
        const value = t(key, params)
        // 宿主在缺 key 时通常回显 key 本身
        if (typeof value === 'string' && value !== '' && value !== key) template = value
      } catch {
        template = undefined
      }
    }
    if (template === undefined) template = fallback[key] ?? key
    if (params === undefined) return template
    return template.replace(/\{(\w+)\}/g, (match, name: string) => {
      const value = params[name]
      return value === undefined ? match : String(value)
    })
  }
}

// ---------------------------------------------------------------- 角色卡解析

/** 从任意值里取出第一个非空字符串。 */
function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
    if (Array.isArray(value)) {
      const parts = value.filter((v): v is string => typeof v === 'string' && v.trim() !== '')
      if (parts.length > 0) return parts.join(' · ')
    }
  }
  return ''
}

/** 记录型字段转成「键 → 可读值」数组，用于详情页的字段表。 */
export function entriesOf(value: unknown): Array<[string, string]> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return []
  const out: Array<[string, string]> = []
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const text = firstString(raw, typeof raw === 'number' ? String(raw) : undefined)
    if (text !== '') out.push([key, text])
  }
  return out
}

/** 角色的「身份」一句话：schema 2 的 一句话身份 → 身份与经历 → 关系与称呼。 */
export function roleOf(card: Card | undefined): string {
  if (card === undefined) return ''
  const profile = (card.profile ?? {}) as Record<string, unknown>
  const fromProfile = firstString(profile['一句话身份'], profile['身份与经历'], profile['关系与称呼'])
  if (fromProfile !== '' || Object.keys(profile).length > 0) return fromProfile
  // 宿主热更新窗口：旧宿主仍返回 34 字段视图时，列表摘要保持可用（重启宿主后走 profile 分支）
  const basic = (card.basic ?? {}) as Record<string, unknown>
  const relation = (card.relationship ?? {}) as Record<string, unknown>
  return firstString(basic['身份'], relation['关系起点'], basic['一句话背景'])
}

/** 简介：身份与经历 → 一句话身份 → 性格。 */
export function blurbOf(card: Card | undefined): string {
  if (card === undefined) return ''
  const profile = (card.profile ?? {}) as Record<string, unknown>
  const fromProfile = firstString(profile['身份与经历'], profile['一句话身份'], profile['性格'])
  if (fromProfile !== '' || Object.keys(profile).length > 0) return fromProfile
  const basic = (card.basic ?? {}) as Record<string, unknown>
  return firstString(basic['一句话背景'], basic['身份'], (card.personality as Record<string, unknown> | undefined)?.['内在矛盾'])
}

/** 名字首字：中文取第一个汉字，拉丁取首字母大写。 */
export function initialOf(name: string): string {
  const trimmed = name.trim()
  if (trimmed === '') return '？'
  const first = Array.from(trimmed)[0] ?? '？'
  return /[a-z]/i.test(first) ? first.toUpperCase() : first
}

/** 由名字派生的稳定色相（0-3），让卡片墙的色彩分布不随机跳动。 */
export function hueOf(name: string): number {
  let hash = 0
  for (let i = 0; i < name.length; i += 1) hash = (hash * 31 + name.charCodeAt(i)) >>> 0
  return hash % 4
}

/** 「最近活跃」的短格式：今天 / 昨天 / N 天前 / 日期。传入 `t` 时走当前语言。 */
export function relativeDay(iso: string, t?: Translate): string {
  if (iso === '') return ''
  const when = new Date(iso)
  if (Number.isNaN(when.getTime())) return ''
  const now = new Date()
  const dayMs = 86400000
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startThen = new Date(when.getFullYear(), when.getMonth(), when.getDate()).getTime()
  const days = Math.round((startToday - startThen) / dayMs)
  const label = (key: string, fallback: string, params?: Record<string, string | number>): string => {
    if (t !== undefined) return t(key, params)
    return params === undefined ? fallback : fallback.replace('{n}', String(params['n'] ?? ''))
  }
  if (days <= 0) return label('time.today', '今天')
  if (days === 1) return label('time.yesterday', '昨天')
  if (days < 30) return label('time.daysAgo', '{n} 天前', { n: days })
  return `${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, '0')}-${String(when.getDate()).padStart(2, '0')}`
}

/**
 * 「角色来源」的显示名：三个已知出处映射成当前语言，其余原样（URL 缩成域名）。
 *
 * 为什么要映射：source 是 CCv3 的出处标识（custom / distill / import），
 * 直接铺英文在中文界面里像裸 key；外部导入卡可能塞 URL，所以还要兜一层缩域名。
 */
export function sourceLabelOf(key: string, t: Translate): string {
  if (key === 'custom') return t('stats.source.custom')
  if (key === 'distill') return t('stats.source.distill')
  if (key === 'import') return t('stats.source.import')
  return sourceLabel(key)
}

export function sourceLabel(key: string): string {
  if (!/^https?:\/\//i.test(key)) return key
  try {
    return new URL(key).hostname.replace(/^www\./, '')
  } catch {
    return key
  }
}

/** 日记按日期倒序，空行剔除。 */
export function sortedDiary(entries: DiaryEntry[]): DiaryEntry[] {
  return [...entries]
    .map(entry => ({
      date: entry.date,
      timeline: entry.timeline.filter(line => line.trim() !== ''),
      notes: entry.notes.filter(line => line.trim() !== ''),
    }))
    .filter(entry => entry.timeline.length > 0 || entry.notes.length > 0)
    .sort((a, b) => b.date.localeCompare(a.date))
}

/** 角色簿排序：启用的置顶，其余按最近活跃时间倒序。 */
export function sortRoster(list: CharacterSummary[], activeName?: string): CharacterSummary[] {
  return [...list].sort((a, b) => {
    const aLive = a.name === activeName ? 1 : 0
    const bLive = b.name === activeName ? 1 : 0
    if (aLive !== bLive) return bLive - aLive
    return (b.lastActive || '').localeCompare(a.lastActive || '')
  })
}

/** 统计条要显示的三项数字。 */
export interface StatTriple {
  characters: number
  memory: number
  turns: number
}

/** 有总览就用总览（含轮数），否则从角色簿现算。 */
export function statTriple(
  overview: { stats?: Partial<StatTriple> & { memoryEntries?: number } } | undefined,
  list: CharacterSummary[],
): StatTriple {
  const fromList = () => ({
    characters: list.length,
    memory: list.reduce((sum, item) => sum + item.memoryCount, 0),
    turns: 0,
  })
  if (overview?.stats === undefined) return fromList()
  const raw = overview.stats
  const fallback = fromList()
  // 后端字段叫 memoryEntries（见 src/web.ts），这里做一次归一，缺什么补什么
  return {
    characters: Number(raw.characters ?? fallback.characters),
    memory: Number(raw.memory ?? raw.memoryEntries ?? fallback.memory),
    turns: Number(raw.turns ?? 0),
  }
}
