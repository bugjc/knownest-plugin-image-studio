'use strict'

/**
 * image-studio 图片插件（0.4.0 图片工作台批 2026-12-31；前身 screen-capture 截图插件
 * 0.2.2 能力面批 → 0.3.0 交互与动线批，身份迁移=治本窗口无兼容垫片：旧 id 历史台账行
 * 不迁移不读取——ctx.storage 按 plugin_id 隔离，改名后旧台账自然不可见=预期）
 * 职责：
 * 1. 白泽工具 take_screenshot/list_screenshots——经 ctx.screen 宿主能力面调用
 *    （fullscreen/region/window 三模式；视觉接线 images=dataURL，agent-loop 既有链路）；
 * 2. 插件页「图片」——两张声明式画廊卡（gallery 词汇）：截图历史墙（网格/列表双视图+
 *    发白泽/复制/打开/删除 行动作）+ 全部图片画廊（数据经 ctx.invokeAsset('kernel/files',
 *    'listFiles',[{category:'image'}]) 转发——IMAGE_EXTS 内核单源；跨仓筛选+项级
 *    「移动到…」声明式表单弹窗经 moveImage→ctx.moveFile 跨仓移动）；渲染形态=图片
 *    file:/// 直读（组件侧 path-utils.fileUrlOf 单源派生，无 dataUrl 缩略双形态）；
 *    页头无采集动作（0.5.0 场景挂载收敛批：页级区域/全屏/窗口/延迟按钮系旧时代残留
 *    已退役，勿再加回——采集入口唯四：阅读页头相机钮/全局热键/白泽工具/画廊空态引导）；
 * 3. 四旅程动线出口——captureSemantic（J1/J2 语义区域直出，宿主按钮/菜单经
 *    plugin:invoke 调用，receipt 返渲染层直连 addAttachedImage 或结果浮条）/
 *    snipOutside（J3 应用外框选，shortcut.bind 全局热键触发，stageHide 让场）/
 *    sendToBaize（画廊发白泽，thumbnail 1280 档→attachImages 经 applyActionResult）；
 *    数据资产 listImages（provides.data images.method，kernel/files 同参转发）。
 * 历史台账=ctx.storage 单键数组（('history','index')，环形 50 条新进旧出；0.3.0 行加
 * sourceDoc 溯源字段——J4 卡 meta 与搜索消费，元数据加性零契约触碰）；
 * 截图文件=screenshots/screenshot-YYYYMMDD-HHmmss.png（宿主目录卫；J1/J2 落源文档
 * 所在仓——落仓归属随文走，非全局活动仓），落库自动重索引（text-clipper 同款语义）。
 */

const { join, basename } = require('path')

const PLUGIN_ID = 'image-studio'
const HISTORY_NS = 'history'
const HISTORY_KEY = 'index'
const HISTORY_CAP = 50
/** 全部图片画廊单页拉取上限（kernel/files limit 语义；滚动分页留给后续批次） */
const IMAGE_PAGE_LIMIT = 200

/** J1/J2 语义区域枚举（宿主 EditorPage 分体钮契约对齐；body=主钮默认） */
const SEMANTIC_AREAS = ['body', 'content', 'left-content', 'content-right', 'window']
/** 发白泽/放大预览的高清档（sendToBaize 单一消费点） */
const HI_RES_WIDTH = 1280

let context = null

/** 按路径前缀找文件所属仓库（用于截图落盘后精准重索引；text-clipper 同款语义） */
async function findRepoByPath(filePath) {
  const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const target = norm(filePath)
  return ((await context.listRepositories()) || []).find((r) => target.startsWith(norm(r.localPath) + '/')) || null
}

/** 截图落仓库内时重索引该仓库（知识库立即可查）；非仓库落点（userData 兜底）跳过 */
async function reindexIfInRepo(filePath) {
  if (!filePath) return
  try {
    const repo = await findRepoByPath(filePath)
    if (repo) await context.reindexRepository(repo.id)
  } catch { /* 重索引失败不影响截图 */ }
}

/**
 * 默认保存目录（守卫感知，0.2.1 真机走查实证修）：用户仓=仓库根 screenshots/；
 * knownest-sys-hub 系统仓内插件只可在 <插件id>/<space>/ 段写删（workspace-authority
 * checkSysHubPluginPath 规则：首段=自身 id）→ 落 <sysHub>/<id>/screenshots/，
 * 保证写入与删除同一漏斗对（0.2.1 曾落 knownest-sys-hub 根 screenshots/=写入成功删除被拒）。
 * 无仓库=undefined（宿主回退 userData/screenshots）。
 */
const SYS_HUB_REPO_NAME = 'knownest-sys-hub'
async function defaultSaveDir() {
  const repos = (await context.listRepositories()) || []
  const userRepo = repos.find((r) => String(r.name || '') !== SYS_HUB_REPO_NAME)
  if (userRepo) return join(userRepo.localPath, 'screenshots')
  const sysHub = repos.find((r) => String(r.name || '') === SYS_HUB_REPO_NAME)
  if (sysHub) return join(sysHub.localPath, PLUGIN_ID, 'screenshots')
  return undefined
}

/** 历史台账读取（单键数组；旧宿主缺 storage 面按空态降级） */
async function loadHistory() {
  try {
    const arr = await context.storage.get(HISTORY_NS, HISTORY_KEY)
    return Array.isArray(arr) ? arr : []
  } catch {
    return []
  }
}

/** 历史写入（环形 50 按 ts 新进旧出——写入时按 ts 排序规范序，防存储漂移破坏不变量；
 *  extra.sourceDoc/label/semanticArea=动线批溯源与区域展示（加性字段，旧行缺省兼容；
 *  semanticArea 插件侧自填优先——旧宿主回执可能不回显该字段） */
async function recordHistory(r, extra = {}) {
  const arr = await loadHistory()
  arr.unshift({
    id: r.captureId,
    ts: Date.now(),
    mode: r.mode,
    path: r.path || '',
    width: r.width,
    height: r.height,
    source: r.source,
    windowTitle: r.windowTitle || '',
    semanticArea: extra.semanticArea || r.semanticArea || '',
    label: extra.label || '',
    sourceDoc: extra.sourceDoc || '',
  })
  const trimmed = arr.sort((a, b) => (b.ts || 0) - (a.ts || 0)).slice(0, HISTORY_CAP)
  await context.storage.set(HISTORY_NS, HISTORY_KEY, trimmed)
}

/** 语义区域→历史行展示键（字面量映射——死键检查器锚 literal $t 引用，禁模板拼键） */
const AREA_LABEL_KEYS = {
  body: '$t{image-studio.ui.areaBody}',
  content: '$t{image-studio.ui.areaContent}',
  'left-content': '$t{image-studio.ui.areaLeftContent}',
  'content-right': '$t{image-studio.ui.areaContentRight}',
  window: '$t{image-studio.ui.areaWindow}',
}

/** 历史行展示（$t 声明键，Deck 白名单翻译链）——动线批区域标签优先于三模式 */
function modeLabelOf(mode, label, semanticArea) {
  if (label) return label
  if (semanticArea && AREA_LABEL_KEYS[semanticArea]) return AREA_LABEL_KEYS[semanticArea]
  if (mode === 'region') return '$t{image-studio.ui.modeRegion}'
  if (mode === 'window') return '$t{image-studio.ui.modeWindow}'
  return '$t{image-studio.ui.modeFullscreen}'
}

function pad2(n) { return String(n).padStart(2, '0') }

/** 时间列展示（sortable:'time' 需 Date.parse 可解析形态） */
function tsLabelOf(ts) {
  const d = new Date(ts)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

/** 字节数展示串（media 卡 meta；locale 无关单位，非词典文案；null/undefined=诚实缺字段返回空串，禁折叠成 0） */
function bytesLabelOf(n) {
  if (n == null || !Number.isFinite(n) || n < 0) return ''
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

/** ctx.screen 面缺席守卫（旧宿主=诚实升级指引；直出人话——工具 error 通道无 $t 消费点） */
function requireScreenFace() {
  if (!context || !context.screen || typeof context.screen.capture !== 'function') {
    throw new Error('宿主缺截屏面（ctx.screen），请升级 Knownest 后重试')
  }
}

/** 统一截图动线（页级动作与 agent 工具共用漏斗）：capture → 历史入账 → 重索引。
 *  opts.dir 显式优先；opts.sourceDoc 在场=落源文档所在仓（动线批 R3 落仓归属随文走），
 *  extra 透传历史行溯源字段 */
async function runCapture(opts, extra = {}) {
  requireScreenFace()
  const dir = opts.dir || (opts.sourceDoc ? await repoScreenshotsDirFor(opts.sourceDoc) : await defaultSaveDir())
  // save 缺省 file（真机走查实证 0.2.0：页面动作漏设 save→回执 path 空=虚假承诺——
  // agent 工具显式传 save 不受影响，opts 显式值优先）
  const r = await context.screen.capture({ save: 'file', ...opts, dir })
  if (!r.ok) return r
  await recordHistory(r, { label: extra.label, sourceDoc: opts.sourceDoc || '', semanticArea: extra.semanticArea || r.semanticArea || '' })
  await reindexIfInRepo(r.path)
  return r
}

/** 源文档所在仓的 screenshots 目录（R3：落仓归属随文走）；knownest-sys-hub 文档=插件段同漏斗对；
 *  找不到归属仓=undefined（宿主回退 userData/screenshots，守卫兜底） */
async function repoScreenshotsDirFor(docPath) {
  const repo = await findRepoByPath(docPath)
  if (!repo) return undefined
  if (String(repo.name || '') === SYS_HUB_REPO_NAME) return join(repo.localPath, PLUGIN_ID, 'screenshots')
  return join(repo.localPath, 'screenshots')
}

/** 失败 reason → 页面错误 $t 键（显式字面量映射——死键扫描器锚 literal $t 引用；
 *  渲染端 resolvePluginActionText 解析；reason 枚举分叉禁扁平化） */
const PAGE_ERROR_KEYS = {
  cancelled: '$t{image-studio.err.cancelled}',
  timeout: '$t{image-studio.err.timeout}',
  busy: '$t{image-studio.err.busy}',
  permissionDenied: '$t{image-studio.err.permissionDenied}',
  unavailable: '$t{image-studio.err.unavailable}',
  invalidArgs: '$t{image-studio.err.invalidArgs}',
}
function pageErrorKey(reason) {
  return PAGE_ERROR_KEYS[reason] || PAGE_ERROR_KEYS.unavailable
}

// ---- 数据资产（provides.data images；kernel/files 消费声明=manifest.consumes）----

/**
 * images 资产查询入口（声明 method；kernel/files listFiles 同参转发——category:'image'
 * 词表由内核供给（IMAGE_EXTS 单源，插件零自带清单），返回行数组原样（形状=资产
 * schema 摘要行字段 repoId/path/name/ext/bytes/mtime）。
 */
async function listImages(args) {
  if (!context) throw new Error('$t{image-studio.err.notActivated}')
  const res = await context.invokeAsset('kernel/files', 'listFiles', [{
    category: 'image', // IMAGE_EXTS 内核单源词表（插件零自带清单）
    repoId: typeof args?.repoId === 'string' && args.repoId ? args.repoId : undefined,
    limit: Number.isFinite(Number(args?.limit)) ? Number(args.limit) : undefined,
    offset: Number.isFinite(Number(args?.offset)) && Number(args.offset) >= 0 ? Number(args.offset) : undefined,
  }])
  return res && Array.isArray(res.rows) ? res.rows : []
}

// ---- 插件页方法（nav.entry 声明式载荷；动作经 applyActionResult after:refresh 自动刷新） ----

/** 页数据入口：动作区（区域主按钮+全屏/窗口/延迟次动作）+ 截图历史 gallery 卡
 *  + 全部图片 gallery 卡（kernel/files 转发，跨仓筛选 + 移动到… 表单词汇） */
async function pageImages() {
  if (!context) throw new Error('$t{image-studio.err.notActivated}')
  const hist = await loadHistory()
  const sorted = [...hist].sort((a, b) => (b.ts || 0) - (a.ts || 0)) // 读取侧同样规范序（新在前）
  const items = sorted.map((h) => ({
    id: h.id,
    title: h.path ? basename(h.path) : tsLabelOf(h.ts),
    ts: new Date(h.ts).toISOString(),
    mode: modeLabelOf(h.mode, h.label, h.semanticArea),
    size: `${h.width}×${h.height}`,
    sourceDoc: h.sourceDoc || '',
    path: h.path,
  }))

  // 全部图片卡（kernel/files 转发）：行映射画廊项；仓库筛选数据=行 repoId 去重取显示名；
  // 移动表单目标仓=用户仓清单（knownest-sys-hub 排除——ctx.moveFile 编排内拒收，UI 先行不误导）
  const reposRaw = (await context.listRepositories()) || []
  const repoNameById = new Map(reposRaw.map((r) => [String(r.id), String(r.name || r.id || '')]))
  const imageItems = (await listImages({ limit: IMAGE_PAGE_LIMIT })).map((row) => ({
    id: `${String(row.repoId)}:${String(row.path)}`,
    title: String(row.name || ''),
    ts: row.mtime ? new Date(row.mtime).toISOString() : null,
    size: bytesLabelOf(row.bytes == null ? null : Number(row.bytes)),
    repoId: String(row.repoId || ''),
    repo: repoNameById.get(String(row.repoId || '')) || '',
    path: String(row.path || ''),
  }))
  const filterRepos = [...new Set(imageItems.map((it) => it.repoId))].map((id) => ({ id, name: repoNameById.get(id) || id }))
  const moveTargets = reposRaw
    .filter((r) => String(r.name || '') !== SYS_HUB_REPO_NAME && r.localPath)
    .map((r) => ({ id: String(r.id), name: String(r.name || r.id), localPath: String(r.localPath) }))

  return {
    title: '$t{image-studio.nav.images}',
    subtitle: items.length === 0 ? '$t{image-studio.ui.subtitleEmpty}' : '$t{image-studio.ui.subtitleCount}',
    subtitleParams: { total: items.length },
    searchPlaceholder: '$t{image-studio.ui.searchPlaceholder}',
    // 页头无采集动作（0.5.0 场景挂载收敛批，2027-01-01 用户裁决）：本页=浏览/管理面，
    // 采集入口唯四——阅读页头相机钮（DocCaptureButton）/全局热键/白泽工具/画廊空态引导
    //（emptyCta）；页级区域/全屏/窗口/延迟按钮系 screen-capture 时代旧入口残留，随批退役
    cards: [
      {
        type: 'gallery',
        sendMethod: 'sendToBaize',
        copyMethod: 'copyScreenshot',
        openMethod: 'openScreenshot',
        deleteMethod: 'deleteScreenshot',
        searchPlaceholder: '$t{image-studio.ui.searchPlaceholder}',
        emptyTitle: '$t{image-studio.ui.emptyTitle}',
        emptyHint: '$t{image-studio.ui.emptyHint}',
        emptyCta: { label: '$t{image-studio.ui.emptyCta}', method: 'captureFullscreen' },
        items,
      },
      {
        type: 'gallery',
        sendMethod: 'sendToBaize',
        copyMethod: 'copyScreenshot',
        openMethod: 'openScreenshot',
        moveMethod: 'moveImage',
        moveLabel: '$t{image-studio.ui.moveAction}',
        moveForm: {
          title: '$t{image-studio.ui.moveTitle}',
          repoLabel: '$t{image-studio.ui.moveRepoLabel}',
          dirLabel: '$t{image-studio.ui.moveDirLabel}',
          submitLabel: '$t{image-studio.ui.moveSubmit}',
        },
        repos: filterRepos,
        moveTargets,
        searchPlaceholder: '$t{image-studio.ui.searchPlaceholder}',
        emptyTitle: '$t{image-studio.ui.allEmptyTitle}',
        emptyHint: '$t{image-studio.ui.allEmptyHint}',
        items: imageItems,
      },
    ],
  }
}

// 0.5.0 场景挂载收敛批：captureRegion/captureWindow/captureDelayed 页级包装随页头按钮
// 一并退役（唯一存留 captureFullscreen=画廊空态引导 emptyCta 的方法面）；采集动线归
// captureSemantic/captureClip/snipOutside 三出口与白泽 take_screenshot 工具
async function captureFullscreen() { return runPageCapture({ mode: 'fullscreen' }) }

/** 页级动作封装：成功 message / 失败 error（$t 键，渲染端按词典当前语言解析） */
async function runPageCapture(opts) {
  if (!context) throw new Error('$t{image-studio.err.notActivated}')
  const r = await runCapture(opts)
  if (!r.ok) return { error: pageErrorKey(r.reason) }
  return { message: '$t{image-studio.msg.captured}', refresh: true }
}

/** 行动作：复制到剪贴板（宿主路径卫内放行） */
async function copyScreenshot(path) {
  if (!context) throw new Error('$t{image-studio.err.notActivated}')
  const p = String(path || '').trim()
  if (!p) return { error: '$t{image-studio.err.missingPath}' }
  requireScreenFace()
  const r = await context.screen.copyToClipboard({ path: p })
  if (!r || !r.ok) return { error: '$t{image-studio.err.copyFailed}' }
  return { message: '$t{image-studio.msg.copied}' }
}

/** 行动作：系统看图器打开（宿主路径卫内放行） */
async function openScreenshot(path) {
  if (!context) throw new Error('$t{image-studio.err.notActivated}')
  const p = String(path || '').trim()
  if (!p) return { error: '$t{image-studio.err.missingPath}' }
  requireScreenFace()
  const r = await context.screen.openFile({ path: p })
  if (!r || !r.ok) return { error: '$t{image-studio.err.openFailed}' }
  return { message: '$t{image-studio.msg.opened}' }
}

/** 行动作：删除（文件移入回收站成功后才移除历史行——文件删除失败=行保留+如实报错，
 *  禁吞错假成功【0.2.1 真机走查实证：knownest-sys-hub 守卫拒删被吞→行没了文件还在】；
 *  文件已不在（用户手删）=幂等放行删行）。ref 兼容 id 与 path 双形态（0.3.0 画廊卡
 *  携 path 调用；确认框在平台侧组件，payload 不再带 confirm） */
async function deleteScreenshot(ref) {
  if (!context) throw new Error('$t{image-studio.err.notActivated}')
  const key = String(ref || '').trim()
  if (!key) return { error: '$t{image-studio.err.missingId}' }
  const hist = await loadHistory()
  const row = hist.find((h) => h.id === key) || hist.find((h) => (h.path || '') === key)
  if (!row) return { error: '$t{image-studio.err.missingId}' }
  if (row.path) {
    if (typeof context.deleteFile !== 'function') return { error: '$t{image-studio.err.deleteMissing}' }
    let fileGone = false
    try { await context.deleteFile(row.path); fileGone = true } catch { fileGone = false }
    if (!fileGone) {
      // 删除被拒（如守卫拦截）时复核磁盘：文件确实已不在=幂等放行删行；仍在=如实报错不删行
      try { fileGone = !require('fs').existsSync(row.path) } catch { fileGone = false }
      if (!fileGone) return { error: '$t{image-studio.err.deleteFailed}' }
    }
    await reindexIfInRepo(row.path)
  }
  await context.storage.set(HISTORY_NS, HISTORY_KEY, hist.filter((h) => h.id !== row.id))
  return { message: '$t{image-studio.msg.deleted}', refresh: true }
}

// ---- 四旅程动线出口（0.3.0 交互与动线批；契约=docs/iteration-plans/2026-12-30-screen-capture-interaction-redesign-plan.md）----

/**
 * J1/J2 语义区域直出（宿主阅读页分体钮/菜单经 plugin:invoke 调用）：
 * args={area, rect:{x,y,width,height}, sourceDoc?}——area 枚举校验 fail-closed；
 * receipt（path/dataUrl）直达渲染层调用方（主钮=直连 addAttachedImage；菜单项=结果浮条）。
 * 落仓=源文档所在仓；历史行带 semanticArea+sourceDoc 溯源。
 */
async function captureSemantic(args) {
  if (!context) return { ok: false, reason: 'notActivated' }
  const area = String(args?.area || '')
  if (!SEMANTIC_AREAS.includes(area)) return { ok: false, reason: 'invalid-args' }
  const rect = args?.rect
  const sane = rect && Number.isFinite(rect.x) && Number.isFinite(rect.y)
    && Number.isFinite(rect.width) && Number.isFinite(rect.height)
    && rect.width >= 1 && rect.height >= 1
  if (!sane) return { ok: false, reason: 'invalid-args' }
  const sourceDoc = String(args?.sourceDoc || '').trim() || undefined
  const r = await runCapture({
    mode: 'region',
    semanticArea: area,
    semanticRect: { x: Number(rect.x), y: Number(rect.y), width: Number(rect.width), height: Number(rect.height) },
    sourceDoc,
    needDataUrl: true,
  }, { semanticArea: area })
  if (!r.ok) return r
  return { ok: true, captureId: r.captureId, path: r.path, dataUrl: r.dataUrl, width: r.width, height: r.height, source: r.source, semanticArea: area }
}

/**
 * J3 应用外框选（shortcut.bind 全局热键触发）：stageHide 让场→overlay 框选→settle
 * 单点恢复→存档+历史入账。返回 shortcut.bind 契约面 {ok, message}（结果浮条/失败通知
 * 由宿主 onSettled 广播面承载，不经本返回值）。
 */
async function snipOutside() {
  if (!context) return { ok: false, error: '$t{image-studio.err.notActivated}' }
  const r = await runCapture({ mode: 'region', stageHide: true, needThumb: true }, { label: '$t{image-studio.ui.areaSnip}' })
  if (!r.ok) return { ok: false, error: pageErrorKey(r.reason) }
  return { ok: true, message: '$t{image-studio.msg.captured}', path: r.path }
}

/**
 * J2' 内容区内框选（宿主菜单「内容区内框选」触发）：overlay 限位内容区矩形内人工框选
 * （未知子区域——一张图/一个公式的粒度）。args={rect(视口相对 DIP), sourceDoc?}；
 * receipt 返渲染层（同 captureSemantic，出口=结果浮条）。
 */
async function captureClip(args) {
  if (!context) return { ok: false, reason: 'notActivated' }
  const rect = args?.rect
  const sane = rect && Number.isFinite(rect.x) && Number.isFinite(rect.y)
    && Number.isFinite(rect.width) && Number.isFinite(rect.height)
    && rect.width >= 1 && rect.height >= 1
  if (!sane) return { ok: false, reason: 'invalid-args' }
  const sourceDoc = String(args?.sourceDoc || '').trim() || undefined
  const r = await runCapture({
    mode: 'region',
    overlayClipRect: { x: Number(rect.x), y: Number(rect.y), width: Number(rect.width), height: Number(rect.height) },
    sourceDoc,
    needDataUrl: true,
  }, { label: '$t{image-studio.ui.areaClip}' })
  if (!r.ok) return r
  return { ok: true, captureId: r.captureId, path: r.path, dataUrl: r.dataUrl, width: r.width, height: r.height, source: r.source }
}

/**
 * 画廊「发白泽」（J4 foot 主钮）：1280 档高清 dataURL→attachImages——渲染层
 * applyActionResult 落 composer chip（四旅程发白泽出口收敛同一入口 addAttachedImage）。
 */
async function sendToBaize(path) {
  if (!context) return { error: '$t{image-studio.err.notActivated}' }
  const p = String(path || '').trim()
  if (!p) return { error: '$t{image-studio.err.missingPath}' }
  requireScreenFace()
  if (!context.screen || typeof context.screen.thumbnail !== 'function') {
    return { error: '$t{image-studio.err.noThumbFace}' }
  }
  const r = await context.screen.thumbnail({ path: p, width: HI_RES_WIDTH })
  if (!r || !r.ok) return { error: '$t{image-studio.err.copyFailed}' }
  return { attachImages: [r.dataUrl], message: '$t{image-studio.msg.attached}' }
}

// ---- 全部图片卡移动动线（0.4.0；ctx.moveFile=doc-move 编排单源 file:write 门控）----

/**
 * 项级「移动到…」提交（全部图片卡声明式表单）：ctx.moveFile(filePath, targetDir) →
 * 成功后重索引目标仓并返回 moveFile 结果（results[0].ok=true + message/refresh）；
 * 失败原样上抛错误消息（fail-loud——渲染端展示原文，禁吞错假成功）。
 */
async function moveImage(args) {
  if (!context) throw new Error('$t{image-studio.err.notActivated}')
  const filePath = String(args?.filePath || '').trim()
  const targetDir = String(args?.targetDir || '').trim()
  if (!filePath || !targetDir) throw new Error('$t{image-studio.err.missingPath}')
  const r = await context.moveFile(filePath, targetDir)
  const row = r && Array.isArray(r.results) ? r.results[0] : null
  if (!row || !row.ok) throw new Error(String((row && row.error) || 'image move failed'))
  await context.reindexRepository(r.targetRepoId)
  return { targetRepoId: r.targetRepoId, results: r.results, message: '$t{image-studio.ui.moveDone}', refresh: true }
}

// ---- 白泽工具（agentTools 声明见 plugin.json；注册即声明 P3-1：exposure/rationale 必填） ----

/** agent 工具失败 reason → LLM 文案（llm-prompt 类；各分叉如实不含成功幻觉） */
function agentErrorText(reason) {
  if (reason === 'cancelled') return '截图已取消（用户未完成选区）'
  if (reason === 'timeout') return '截图超时：选区未在时限内完成'
  if (reason === 'busy') return '截图失败：已有截图会话进行中（稍候重试）'
  if (reason === 'permission-denied') return '截图失败：未获得屏幕录制权限（用户拒绝授权或 macOS 屏幕录制未开启；请提示用户在权限卡允许 screen:capture，macOS 需系统设置勾选 Knownest）'
  if (reason === 'invalid-args') return '截图参数不合法：save_dir 需在知识库仓库或应用数据目录内'
  return '截图失败：未找到可用的屏幕/窗口源（macOS 黑帧=屏幕录制未授权）'
}

async function activate(ctx) {
  context = ctx

  context.registerAgentTool(
    {
      name: 'take_screenshot',
      // exposure=host-bound（红线：desktopCapturer/overlay/剪贴板离宿主不可运行，永不外曝委托面）
      exposure: 'host-bound',
      rationale: '截屏依赖宿主 desktopCapturer/overlay/剪贴板原语，离宿主不可运行',
      description: '截取屏幕画面。mode="region" 打开框选遮罩由用户拖拽选区（交互式，用户在场时用）；"fullscreen" 截光标所在整屏（缺省）；"window" 打开窗口选择器由用户点选整窗。delay_ms 可延迟截取。截图落知识库 screenshots/ 目录并自动重索引；images 字段随结果返回 data URL（视觉模型可直接读取）。截屏是敏感动作：先确认用户确有需要再看屏幕。',
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['region', 'fullscreen', 'window'], description: '可选：截图模式。fullscreen=整屏（缺省）；region=用户拖拽框选（交互式）；window=用户点选窗口（交互式）' },
          delay_ms: { type: 'number', description: '可选：延迟毫秒数（0-10000）后再截取，给用户切屏留时间' },
          save: { type: 'string', enum: ['file', 'clipboard', 'both', 'none'], description: '可选：落盘方式。file=知识库 screenshots/（缺省，自动重索引）；clipboard=仅剪贴板；both=双写；none=仅回执' },
          save_dir: { type: 'string', description: '可选：自定义保存目录（须在知识库仓库内，缺省=活动仓库 screenshots/）' },
        },
      },
    },
    async (args) => {
      if (!context) return { output: '', error: '$t{image-studio.err.notActivated}' }
      const save = typeof args?.save === 'string' && ['file', 'clipboard', 'both', 'none'].includes(args.save) ? args.save : 'file'
      try {
        const r = await runCapture({
          mode: typeof args?.mode === 'string' && ['region', 'fullscreen', 'window'].includes(args.mode) ? args.mode : 'fullscreen',
          delayMs: Number.isFinite(Number(args?.delay_ms)) ? Number(args.delay_ms) : undefined,
          save,
          dir: args?.save_dir || (await defaultSaveDir()),
          needDataUrl: save !== 'none',
        })
        if (!r.ok) return { output: '', error: agentErrorText(r.reason) }
        const modeText = r.mode === 'region' ? '区域' : r.mode === 'window' ? '窗口' : '全屏'
        const lines = [`✅ 已截图（${modeText}${r.windowTitle ? `：${r.windowTitle}` : ''}）: ${r.path || '(未落盘)'}（${r.width}x${r.height}）`]
        if (r.dataUrl) lines.push('🖼 截图已随本结果返回（images 字段，data URL）——支持视觉的模型可直接读取分析，无需用户拖入文件。')
        lines.push('⚠️ 截屏是敏感动作，请确认用户确实需要屏幕内容。')
        return { output: lines.join('\n'), images: r.dataUrl ? [r.dataUrl] : undefined }
      } catch (err) {
        return { output: '', error: String((err && err.message) || err) }
      }
    }
  )

  context.registerAgentTool(
    {
      name: 'list_screenshots',
      // exposure=read-only（纯读：本插件存储的历史元数据，零写零外联）
      exposure: 'read-only',
      rationale: '纯读：遍历本插件存储的截图历史元数据，零写零外联',
      description: '列出截图历史（最近 N 条，缺省 20）。返回模式/时间/尺寸/路径元数据。',
      parameters: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: '可选：最多返回条数（缺省 20）' },
        },
      },
    },
    async (args) => {
      if (!context) return { output: '', error: '$t{image-studio.err.notActivated}' }
      const hist = await loadHistory()
      if (hist.length === 0) {
        return { output: '还没有任何截图记录。用 take_screenshot 截图，或提示用户按 Ctrl+Shift+Alt+C 框选截图、在阅读页头点相机按钮截正文。' }
      }
      const limit = Math.min(Math.max(Math.floor(Number(args?.limit) || 20), 1), 50)
      const lines = hist.slice(0, limit).map((h) => {
        const modeText = h.mode === 'region' ? '区域' : h.mode === 'window' ? '窗口' : '全屏'
        return `- [${modeText}] ${tsLabelOf(h.ts)} ${h.width}x${h.height}${h.path ? ` ${h.path}` : ''}`
      })
      return { output: `共有 ${hist.length} 条截图记录（显示最近 ${Math.min(limit, hist.length)} 条）：\n${lines.join('\n')}` }
    }
  )
}

function deactivate() {
  context = null
}

/** 历史权威读数（探针/对账面；原始数组新在前——agent 工具 list_screenshots 同数据源） */
async function listScreenshots() {
  if (!context) throw new Error('$t{image-studio.err.notActivated}')
  return [...(await loadHistory())].sort((a, b) => (b.ts || 0) - (a.ts || 0))
}

module.exports = {
  id: PLUGIN_ID,
  name: '图片',
  version: '0.5.0',
  description: '截图工具与全仓图片工作台：四条截图动线一键出图发白泽，全部图片画廊跨仓浏览、移动到任意仓库目录，截图与移动自动重索引',
  activate,
  deactivate,
  // 页面/行动作（plugin:invoke 分发面；0.5.0 起页级采集按钮退役，captureFullscreen
  // 仅服务画廊空态引导 emptyCta）
  pageImages,
  captureFullscreen,
  copyScreenshot,
  openScreenshot,
  deleteScreenshot,
  // 四旅程动线出口（0.3.0）
  captureSemantic,
  captureClip,
  snipOutside,
  sendToBaize,
  // 数据资产与移动动线（0.4.0）
  listImages,
  moveImage,
  listScreenshots,
  // 测试钩子（单测直灌回执；非插件能力面）
  recordScreenshotForTest: recordHistory,
}
