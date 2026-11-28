/**
 * File-replacement-plugin 核心逻辑
 *
 * 把 res 目录中与插件文件同路径的文件，覆盖到插件实际“用到”该文件的地方：
 *  1. node:fs / node:fs/promises 的读取、存在性判断、stat、access、读取流
 *  2. 模板渲染生成的 HTML 中对插件资源的引用（图片、css、js 等）
 *  3. 通过 import() 加载的 js / json 文件（由 loader.mjs 完成，需 Node >= 20.6）
 *
 * 替换规则：res/<插件名>/<插件内相对路径>  ->  plugins/<插件名>/<插件内相对路径>
 * 例如 res/miao-plugin/resources/1.png    ->  plugins/miao-plugin/resources/1.png
 */
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { fileURLToPath } from "node:url"

/** 文件事件防抖时间（毫秒），避免短时间内多次扫描 */
const WATCH_DEBOUNCE = 500
/** 原始 fs 方法挂载在 fs 模块对象上的符号键，热重载时不会重复包装 */
const ORIG_KEY = Symbol.for("FileReplacementPlugin.orig")
const STATE_KEY = Symbol.for("FileReplacementPlugin.state")
const ESM_FLAG = Symbol.for("FileReplacementPlugin.esmHook")
const PRELOAD_FLAG = Symbol.for("FileReplacementPlugin.preloaded")

const _url = new URL(import.meta.url)
_url.search = ""
_url.hash = ""
/** 插件目录 */
export const pluginDir = path.dirname(fileURLToPath(_url))
/** 替换文件目录 */
export const resDir = path.join(pluginDir, "res")
/** Bot 根目录（Yunzai 启动目录） */
const rootDir = process.cwd()

const state = (globalThis[STATE_KEY] ??= {
  /** 被替换文件的绝对路径 -> 替换文件绝对路径 */
  byAbs: new Map(),
  /** plugins/xxx 形式的相对路径 -> 替换文件绝对路径 */
  byRel: new Map(),
  /** 原文件绝对路径 -> plugins/xxx 相对路径（反向查找用） */
  byOrigRel: new Map(),
  /** 当前替换项（用于列表展示） */
  entries: [],
  signature: "",
  scanning: false,
  installed: false,
  esm: false,
  /** chokidar 监听器，热重载时复用 */
  watcher: null,
  /** 防抖定时器 */
  watchTimer: null,
  /** 是否成功启动了监听 */
  watching: false,
  /** 是否成功启动了原文件监听 */
  watchingOrig: false,
  /** —— 原文件更新监测 —— */
  /** 原文件绝对路径 -> { size, mtime, hash, exists } 基线签名 */
  origSigs: new Map(),
  /** 基线签名是否已从持久化文件载入 */
  origSigLoaded: false,
  /** 监听原插件目录的 chokidar 实例 */
  origWatcher: null,
  /** 原文件变更检测防抖定时器 */
  origWatchTimer: null,
  /** 原文件发生变动时的回调（由 index 注入，用于提醒主人） */
  onOrigUpdate: null,
})

/** 捕获并保存原始 fs 方法，只捕获一次 */
function captureOrig() {
  if (!fs[ORIG_KEY]) {
    const promises = fs.promises
    Object.defineProperty(fs, ORIG_KEY, {
      enumerable: false,
      value: {
        readFileSync: fs.readFileSync,
        readFile: fs.readFile,
        createReadStream: fs.createReadStream,
        existsSync: fs.existsSync,
        accessSync: fs.accessSync,
        statSync: fs.statSync,
        lstatSync: fs.lstatSync,
        stat: fs.stat,
        access: fs.access,
        writeFileSync: fs.writeFileSync,
        writeFile: fs.writeFile,
        readdirSync: fs.readdirSync,
        mkdirSync: fs.mkdirSync,
        promises,
        readFileP: promises.readFile,
        writeFileP: promises.writeFile,
        statP: promises.stat,
        accessP: promises.access,
      },
    })
  }
  return fs[ORIG_KEY]
}

/** 清空 Yunzai 渲染器的 html 模板缓存，保证替换后的模板立即生效 */
function clearTplCache() {
  try {
    if (globalThis.Renderer?.html) globalThis.Renderer.html = {}
  } catch {}
}

/** 递归扫描 res 目录，重建替换映射 */
function scanRes() {
  const orig = fs[ORIG_KEY]
  const byAbs = new Map()
  const byRel = new Map()
  const byOrigRel = new Map()
  const sig = []

  const walk = (dir, rel) => {
    let list
    try {
      list = orig.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const item of list) {
      if (item.name.startsWith(".")) continue
      const itemRel = rel ? `${rel}/${item.name}` : item.name
      const itemAbs = path.join(dir, item.name)
      if (item.isDirectory()) {
        walk(itemAbs, itemRel)
        continue
      }
      if (!item.isFile()) continue
      /** res/plugins/xxx 与 res/xxx 都指向 plugins/xxx */
      const relKey = itemRel.startsWith("plugins/") ? itemRel : `plugins/${itemRel}`
      const origAbs = path.resolve(rootDir, relKey)
      byAbs.set(origAbs, itemAbs)
      byRel.set(relKey, itemAbs)
      byOrigRel.set(origAbs, relKey)
      try {
        const st = orig.statSync(itemAbs)
        sig.push(`${relKey}:${st.size}:${st.mtimeMs}`)
      } catch {}
    }
  }

  walk(resDir, "")

  state.byAbs = byAbs
  state.byRel = byRel
  state.byOrigRel = byOrigRel
  state.entries = [...byRel.keys()].sort()
  const signature = sig.sort().join("\n")
  if (signature !== state.signature) {
    state.signature = signature
    clearTplCache()
  }
  /** 替换项变化后，把原文件基线与新的替换集合对齐 */
  syncTracked()
  return byAbs.size
}

/** 立即重新扫描 res 目录 */
export function refresh() {
  if (state.scanning) return state.byAbs.size
  state.scanning = true
  try {
    return scanRes()
  } finally {
    state.scanning = false
  }
}

/** 防抖刷新：文件事件后延迟扫描，合并短时间内的多次变更 */
function scheduleRefresh() {
  if (state.watchTimer) clearTimeout(state.watchTimer)
  state.watchTimer = setTimeout(() => {
    state.watchTimer = null
    refresh()
  }, WATCH_DEBOUNCE)
}

/**
 * 用 chokidar 监听 res 目录变化，自动触发扫描。
 * chokidar 是 Yunzai 的依赖，从 Yunzai 根目录的 node_modules 解析；
 * 若环境中不存在 chokidar，则仅依赖手动 #替换重载，不报错。
 */
async function startWatcher() {
  if (state.watcher) return true
  let chokidar
  try {
    chokidar = (await import("chokidar")).default
  } catch {
    return false
  }
  const watcher = chokidar.watch(resDir, {
    ignored: /(^|[/\\])\./,
    persistent: true,
    ignoreInitial: true,
    awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 100 },
  })
  watcher
    .on("add", () => scheduleRefresh())
    .on("change", () => scheduleRefresh())
    .on("unlink", () => scheduleRefresh())
    .on("unlinkDir", () => scheduleRefresh())
    .on("addDir", () => scheduleRefresh())
  state.watcher = watcher
  return true
}

/* ==========================================================================
 * 原文件更新监测
 *
 * 目的：用户用 res 里的文件替换原插件文件，以避免直接改原插件导致 git pull 冲突。
 * 但原插件更新（git pull）后，被替换的那个原文件可能已经变了，用户却不知情——
 * 此时继续用旧的替换文件可能掩盖了上游更新。因此只监测「当前正在被替换的原文件」，
 * 一旦其内容发生变动就提醒主人。其它未被替换的文件变动一律忽略。
 *
 * 实现：
 *  - 基线签名 = size + mtime，疑似变动时再用 sha1 内容哈希确认（排除 touch 等误报）
 *  - 基线持久化到本地 JSON，bot 重启后仍能识别离线期间的改动
 *  - 双通道检测：chokidar 实时监听 plugins 目录（过滤出被替换文件）+ cron 定时复查
 *  - 读取原文件必须用「未被包装的原始 fs」，否则会读到替换文件本身
 * ========================================================================== */

/** 基线签名持久化目录 / 文件（放在 Bot 根目录的 data 下，不进插件仓库） */
const SIG_DIR = path.join(rootDir, "data", "file-replacement")
const SIG_FILE = path.join(SIG_DIR, "orig-signatures.json")

/** 从持久化文件载入基线签名（只载入一次） */
function loadOrigSigs() {
  if (state.origSigLoaded) return
  state.origSigLoaded = true
  const orig = fs[ORIG_KEY]
  try {
    const raw = orig.readFileSync(SIG_FILE, "utf8")
    const obj = JSON.parse(raw)
    state.origSigs = new Map(Object.entries(obj))
  } catch {
    state.origSigs = new Map()
  }
}

/** 防抖写回基线签名 */
let saveTimer = null
function saveOrigSigs() {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    saveTimer = null
    const orig = fs[ORIG_KEY]
    try {
      orig.mkdirSync(SIG_DIR, { recursive: true })
      const obj = {}
      for (const [k, v] of state.origSigs) obj[k] = v
      orig.writeFileSync(SIG_FILE, JSON.stringify(obj, null, 2))
    } catch {}
  }, 300)
}

/** 用未被包装的原始 fs 计算文件 sha1（文件不存在返回空串） */
function hashFile(abs) {
  const orig = fs[ORIG_KEY]
  try {
    const data = orig.readFileSync(abs)
    return crypto.createHash("sha1").update(data).digest("hex")
  } catch {
    return ""
  }
}

/** 用未被包装的原始 fs 取原文件当前状态 */
function currentSig(abs) {
  const orig = fs[ORIG_KEY]
  try {
    const st = orig.statSync(abs)
    if (!st.isFile()) return { exists: false }
    return { exists: true, size: st.size, mtime: st.mtimeMs }
  } catch {
    return { exists: false }
  }
}

/** 原文件绝对路径 -> plugins/xxx 相对路径 */
function relOfOrig(origAbs) {
  return state.byOrigRel.get(origAbs) || ""
}

/**
 * 把基线签名的键集合与当前替换项（byAbs）对齐：
 *  - 不再被替换的原文件：从基线中移除
 *  - 新加入替换的原文件：以当前状态建立基线（静默，不提醒，因为是用户刚放进来的）
 *  - 已在基线中的原文件：保留旧签名，留给 checkOriginalUpdates 去比对
 * 在每次 scanRes 之后调用。
 */
function syncTracked() {
  loadOrigSigs()
  const tracked = new Set(state.byAbs.keys())
  let changed = false
  for (const k of [...state.origSigs.keys()]) {
    if (!tracked.has(k)) {
      state.origSigs.delete(k)
      changed = true
    }
  }
  for (const origAbs of tracked) {
    if (state.origSigs.has(origAbs)) continue
    const cur = currentSig(origAbs)
    state.origSigs.set(origAbs, {
      size: cur.size ?? 0,
      mtime: cur.mtime ?? 0,
      hash: cur.exists ? hashFile(origAbs) : "",
      exists: !!cur.exists,
    })
    changed = true
  }
  if (changed) saveOrigSigs()
}

/**
 * 检查所有被替换的原文件是否发生了变动，返回变动列表。
 * 会更新基线并持久化，因此同一版本的变动只会报告一次。
 * @returns {Array<{origAbs:string, rel:string, repl:string, reason:'changed'|'added'|'removed'}>}
 */
export function checkOriginalUpdates() {
  loadOrigSigs()
  syncTracked()
  const changes = []
  let modified = false
  for (const [origAbs, saved] of state.origSigs) {
    const cur = currentSig(origAbs)
    if (!cur.exists && !saved.exists) continue

    if (!cur.exists && saved.exists) {
      changes.push({ origAbs, reason: "removed" })
      state.origSigs.set(origAbs, { ...saved, exists: false })
      modified = true
      continue
    }
    if (cur.exists && !saved.exists) {
      const hash = hashFile(origAbs)
      changes.push({ origAbs, reason: "added" })
      state.origSigs.set(origAbs, { size: cur.size, mtime: cur.mtime, hash, exists: true })
      modified = true
      continue
    }
    // 两边都存在：先比 size+mtime，疑似变动再比内容哈希，避免 mtime 抖动误报
    const statSame = cur.size === saved.size && Math.abs(cur.mtime - (saved.mtime || 0)) < 1
    if (!statSame) {
      const hash = hashFile(origAbs)
      const contentChanged = hash !== (saved.hash || "")
      state.origSigs.set(origAbs, { size: cur.size, mtime: cur.mtime, hash, exists: true })
      modified = true
      if (contentChanged) changes.push({ origAbs, reason: "changed" })
    }
  }
  if (modified) saveOrigSigs()
  return changes.map(c => ({
    ...c,
    rel: relOfOrig(c.origAbs),
    repl: state.byAbs.get(c.origAbs),
  }))
}

/** 注入原文件变动回调（index 用它来给主人发提醒） */
export function setOnOrigUpdate(fn) {
  state.onOrigUpdate = typeof fn === "function" ? fn : null
}

/** 原文件变动后防抖触发一次检测 + 回调 */
function scheduleOrigCheck() {
  if (state.origWatchTimer) clearTimeout(state.origWatchTimer)
  state.origWatchTimer = setTimeout(async () => {
    state.origWatchTimer = null
    const changes = checkOriginalUpdates()
    if (changes.length && typeof state.onOrigUpdate === "function") {
      try {
        await state.onOrigUpdate(changes)
      } catch {}
    }
  }, 1000)
}

/**
 * 用 chokidar 监听 plugins 目录，仅过滤出「当前正在被替换的原文件」的事件，
 * 实时触发变动检测（无需等到下一次 cron）。
 */
async function startOrigWatcher() {
  if (state.origWatcher) return true
  let chokidar
  try {
    chokidar = (await import("chokidar")).default
  } catch {
    return false
  }
  const pluginsDir = path.join(rootDir, "plugins")
  const watcher = chokidar.watch(pluginsDir, {
    ignored: /(^|[/\\])\./,
    persistent: true,
    ignoreInitial: true,
    awaitWriteFinish: { stabilityThreshold: 300, pollInterval: 100 },
  })
  const handler = p => {
    const abs = path.resolve(p)
    if (!state.byAbs.has(abs)) return
    scheduleOrigCheck()
  }
  watcher.on("change", handler).on("unlink", handler).on("add", handler)
  state.origWatcher = watcher
  return true
}

/** 把 fs 的第一个参数统一转成路径字符串，无法识别时返回 null */
function toPath(p) {
  if (typeof p === "string") return p
  if (p instanceof URL) {
    try {
      return fileURLToPath(p)
    } catch {
      return null
    }
  }
  if (Buffer.isBuffer(p)) return p.toString()
  return null
}

/** 若该路径存在替换版本，返回替换文件的绝对路径，否则返回原路径 */
function redirect(p) {
  if (!state.byAbs.size) return p
  const str = toPath(p)
  if (str === null) return p
  const repl = state.byAbs.get(path.resolve(str))
  return repl || str
}

/** HTML 中的路径片段（排除引号、括号、空白、逗号、分号） */
const TOKEN_RE = /[^"'()<>\s,;]+/g

/* —— CSS 内联与 url() 重写 ——
 *
 * 背景：Yunzai 的 puppeteer 渲染器用 file:// 协议加载生成的 HTML，没有请求拦截，
 * Chromium 直接读磁盘，不经过 Node fs。所以仅靠 fs 包装无法让 css 里的背景图等
 * 资源（如 miao common.css 里的 url("./bg/bg-hydro.webp")）替换生效；而 rewriteHtml
 * 只改写 HTML 文本，碰不到独立 css 文件的内容。
 *
 * 方案：在写入 temp/html 前，把 HTML 中 <link> 引用的、位于 plugins/ 下的 css
 * 内联为 <style>，并把 css 里的 url() 重算路径基准（内联后基准从 css 目录变为
 * html 目录）+ 有替换版本的指向 res。HTML 中原有的内联 <style> 同样处理。
 */
const CSS_URL_RE = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi
const LINK_RE = /<link\b[^>]*>/gi
const HREF_RE = /\bhref\s*=\s*["']([^"']+)["']/i
const STYLE_BLOCK_RE = /<style\b[^>]*>([\s\S]*?)<\/style>/gi

/** 把 url 字符串解析成本地绝对路径；无法识别 / 非本地资源返回 null */
function resolveUrlAbs(url, baseDir) {
  const raw = (url || "").trim()
  if (!raw || raw.startsWith("#") || raw.startsWith("//")) return null
  const hashIdx = raw.search(/[?#]/)
  const pathPart = hashIdx === -1 ? raw : raw.slice(0, hashIdx)
  /** file:// 协议：部分 Yunzai 版本（如 v3）的 _res_path 是 file:// URL，需转成本地路径 */
  if (/^file:/i.test(raw)) {
    try {
      return fileURLToPath(pathPart)
    } catch {
      return null
    }
  }
  /** 其它协议（http/https/data/blob 等）不是本地资源 */
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return null
  if (pathPart.startsWith("/")) return path.resolve(rootDir, "." + pathPart)
  if (path.isAbsolute(pathPart)) return pathPart
  return path.resolve(baseDir, pathPart)
}

/**
 * 把 css 文本里的 url() 重基准到 htmlDir，并把有替换版本的资源指向 res。
 * @param {string} css  css 文本
 * @param {string} cssDir  该 css 原本所在目录（用于解析其中的相对 url）
 * @param {string} htmlDir  最终 html 所在目录（内联后的路径基准）
 */
function rewriteCssUrls(css, cssDir, htmlDir) {
  return css.replace(CSS_URL_RE, (m, q, url) => {
    const abs = resolveUrlAbs(url, cssDir)
    if (!abs) return m
    const target = state.byAbs.get(path.resolve(abs)) || abs
    let rel
    try {
      rel = path.relative(htmlDir, target).split(path.sep).join("/")
    } catch {
      return m
    }
    /** 保留原 url 上的查询参数 / 锚点 */
    const hashIdx = url.search(/[?#]/)
    const suffix = hashIdx === -1 ? "" : url.slice(hashIdx)
    return `url("${encodeURI(rel)}${suffix}")`
  })
}

/** 把 HTML 中 <link> 引用的 plugins 下 css 内联为 <style> 并改写其中 url() */
function inlineLinkedCss(html, htmlDir) {
  return html.replace(LINK_RE, tag => {
    const m = HREF_RE.exec(tag)
    if (!m) return tag
    const href = m[1].trim()
    if (!/\.css(\?|#|$)/i.test(href)) return tag
    if (/^(https?|data|blob):/i.test(href)) return tag
    const abs = resolveUrlAbs(href, htmlDir)
    if (!abs) return tag
    const relToRoot = path.relative(rootDir, abs).split(path.sep).join("/")
    if (!relToRoot.startsWith("plugins/")) return tag
    /** 走包装后的 fs：若 res 里有同名 css 会自动读替换版 */
    let css
    try {
      css = fs.readFileSync(abs, "utf8")
    } catch {
      return tag
    }
    return `<style>${rewriteCssUrls(css, path.dirname(abs), htmlDir)}</style>`
  })
}

/** 改写 HTML 中已有的内联 <style> 块里的 url() */
function inlineStyleBlocks(html, htmlDir) {
  return html.replace(STYLE_BLOCK_RE, (tag, css) => tag.replace(css, rewriteCssUrls(css, htmlDir, htmlDir)))
}

/** 把 HTML 里对插件资源的引用改写到替换文件 */
export function rewriteHtml(html, htmlDir) {
  if (!state.byRel.size || !html.includes("plugins")) return html
  /** 先处理 HTML 里已有的内联 <style>，再把 <link> 的 css 内联进来（已带 url 重写） */
  html = inlineStyleBlocks(html, htmlDir)
  html = inlineLinkedCss(html, htmlDir)
  return html.replace(TOKEN_RE, token => {
    if (!token.includes("plugins")) return token
    /** http(s)/data/blob 等外部引用不做处理 */
    if (/^(https?|data|blob):/i.test(token)) return token
    const norm = token.replace(/\\/g, "/")
    const idx = norm.indexOf("plugins/")
    if (idx === -1) return token
    const key = norm.slice(idx).split(/[?#]/)[0]
    const repl = state.byRel.get(key)
    if (!repl) return token
    try {
      return encodeURI(path.relative(htmlDir, repl).split(path.sep).join("/"))
    } catch {
      return token
    }
  })
}

const TEMP_HTML = `${path.sep}temp${path.sep}html${path.sep}`

/** 写入渲染模板生成的 HTML 时改写其中的资源引用 */
function prepareWrite(file, data) {
  if (typeof file !== "string") return data
  if (typeof data !== "string" || !state.byRel.size) return data
  if (!file.includes(TEMP_HTML) || !data.includes("plugins")) return data
  try {
    return rewriteHtml(data, path.dirname(file))
  } catch {
    return data
  }
}

/** 包装 fs 方法 */
function patch(orig) {
  const P = fs.promises

  fs.readFileSync = function (file, ...args) {
    return orig.readFileSync.call(this, redirect(file), ...args)
  }
  fs.readFile = function (file, ...args) {
    return orig.readFile.call(this, redirect(file), ...args)
  }
  fs.createReadStream = function (file, ...args) {
    return orig.createReadStream.call(this, redirect(file), ...args)
  }
  fs.existsSync = function (file) {
    return orig.existsSync.call(this, redirect(file))
  }
  fs.accessSync = function (file, ...args) {
    return orig.accessSync.call(this, redirect(file), ...args)
  }
  fs.statSync = function (file, ...args) {
    return orig.statSync.call(this, redirect(file), ...args)
  }
  fs.lstatSync = function (file, ...args) {
    return orig.lstatSync.call(this, redirect(file), ...args)
  }
  fs.stat = function (file, ...args) {
    return orig.stat.call(this, redirect(file), ...args)
  }
  fs.access = function (file, ...args) {
    return orig.access.call(this, redirect(file), ...args)
  }
  fs.writeFileSync = function (file, data, ...args) {
    const target = redirect(file)
    return orig.writeFileSync.call(this, target, prepareWrite(target, data), ...args)
  }
  fs.writeFile = function (file, data, ...args) {
    const target = redirect(file)
    return orig.writeFile.call(this, target, prepareWrite(target, data), ...args)
  }
  P.readFile = function (file, ...args) {
    return orig.readFileP.call(this, redirect(file), ...args)
  }
  P.writeFile = function (file, data, ...args) {
    const target = redirect(file)
    return orig.writeFileP.call(this, target, prepareWrite(target, data), ...args)
  }
  P.stat = function (file, ...args) {
    return orig.statP.call(this, redirect(file), ...args)
  }
  P.access = function (file, ...args) {
    return orig.accessP.call(this, redirect(file), ...args)
  }
}

/** 注册 ESM 解析钩子，让 import() 加载的 js / json 也能被替换 */
async function registerEsmHook() {
  if (globalThis[ESM_FLAG]) return true
  try {
    const { register } = await import("node:module")
    if (typeof register !== "function") return false
    await register(new URL("./loader.mjs", _url).href, _url.href)
    globalThis[ESM_FLAG] = true
    return true
  } catch {
    return false
  }
}

/**
 * 安装替换功能（可重复调用，热重载安全）
 * @returns {Promise<{count: number, esm: boolean, resDir: string, pluginDir: string, watching: boolean, watchingOrig: boolean}>}
 */
export async function install() {
  const orig = captureOrig()
  try {
    orig.mkdirSync(resDir, { recursive: true })
  } catch {}
  refresh()
  if (!state.installed) {
    state.installed = true
    patch(orig)
    state.esm = await registerEsmHook()
  }
  /** 监听 res 目录变化，自动更新替换映射（不影响消息响应延迟） */
  state.watching = await startWatcher()
  /** 监听原插件目录，被替换的原文件发生变动时提醒主人 */
  state.watchingOrig = await startOrigWatcher()
  return {
    count: state.byAbs.size,
    esm: state.esm === true,
    resDir,
    pluginDir,
    watching: state.watching === true,
    watchingOrig: state.watchingOrig === true,
  }
}

/** 卸载替换功能，恢复原始 fs 方法 */
export function uninstall() {
  const orig = fs[ORIG_KEY]
  if (!orig || !state.installed) return false
  state.installed = false
  state.byAbs = new Map()
  state.byRel = new Map()
  state.byOrigRel = new Map()
  state.entries = []
  state.signature = ""
  if (state.watchTimer) {
    clearTimeout(state.watchTimer)
    state.watchTimer = null
  }
  if (state.watcher) {
    state.watcher.close().catch(() => {})
    state.watcher = null
  }
  state.watching = false
  /** 关闭原文件监听；基线签名保留（已持久化），热重载后继续生效 */
  if (state.origWatchTimer) {
    clearTimeout(state.origWatchTimer)
    state.origWatchTimer = null
  }
  if (state.origWatcher) {
    state.origWatcher.close().catch(() => {})
    state.origWatcher = null
  }
  state.watchingOrig = false

  const P = fs.promises
  fs.readFileSync = orig.readFileSync
  fs.readFile = orig.readFile
  fs.createReadStream = orig.createReadStream
  fs.existsSync = orig.existsSync
  fs.accessSync = orig.accessSync
  fs.statSync = orig.statSync
  fs.lstatSync = orig.lstatSync
  fs.stat = orig.stat
  fs.access = orig.access
  fs.writeFileSync = orig.writeFileSync
  fs.writeFile = orig.writeFile
  P.readFile = orig.readFileP
  P.writeFile = orig.writeFileP
  P.stat = orig.statP
  P.access = orig.accessP
  return true
}

/** 当前替换项列表（plugins/xxx 形式） */
export function getEntries() {
  return [...state.entries]
}

/** 当前替换项数量 */
export function getCount() {
  return state.byAbs.size
}

/**
 * 在原插件目录里按文件名查找「可能的正确路径」，用于提示用户放错层级。
 * 例如替换文件放在 resources/common/bg-hydro.webp，但真实文件在 resources/common/bg/bg-hydro.webp。
 * 有扫描上限，避免在超大资源目录上卡住。
 */
function findSameNameCandidates(rel, limit = 3) {
  const orig = fs[ORIG_KEY]
  if (!orig) return []
  const seg = String(rel || "").split("/")
  if (seg[0] !== "plugins" || !seg[1]) return []
  const base = seg[seg.length - 1]
  if (!base) return []
  const pluginRoot = path.join(rootDir, "plugins", seg[1])
  const out = []
  let scanned = 0
  const walk = (dir, depth) => {
    if (out.length >= limit || scanned > 20000 || depth > 12) return
    let list
    try {
      list = orig.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const it of list) {
      if (out.length >= limit || scanned > 20000) return
      if (it.name.startsWith(".") || it.name === "node_modules") continue
      const abs = path.join(dir, it.name)
      if (it.isDirectory()) {
        walk(abs, depth + 1)
        continue
      }
      if (!it.isFile()) continue
      scanned++
      if (it.name === base) out.push(abs)
    }
  }
  walk(pluginRoot, 0)
  return out
}

/**
 * 诊断信息：用于在真实服务器上定位「替换不生效」发生在哪一步。
 * 关键校验：用「已包装的 fs」读取原路径，是否真的返回了替换文件的内容。
 * @returns {object}
 */
export function diagnose() {
  const orig = fs[ORIG_KEY] || {}
  const items = []
  for (const [origAbs, replAbs] of state.byAbs) {
    let origExists = false
    let replExists = false
    let redirected = false
    let origSize = -1
    let replSize = -1
    try {
      const st = orig.statSync(origAbs)
      if (st.isFile()) {
        origExists = true
        origSize = st.size
      }
    } catch {}
    try {
      const st = orig.statSync(replAbs)
      if (st.isFile()) {
        replExists = true
        replSize = st.size
      }
    } catch {}
    /** 通过包装后的 fs 读原路径：若等于替换文件内容，说明拦截生效 */
    try {
      if (replExists) redirected = fs.readFileSync(origAbs).equals(orig.readFileSync(replAbs))
    } catch {}
    const rel = state.byOrigRel.get(origAbs)
    /** 原文件不存在时，这个替换对真实插件毫无作用，即便 fs 重定向也算不上生效 */
    const effective = origExists && replExists && redirected
    items.push({
      rel,
      origAbs,
      replAbs,
      origExists,
      replExists,
      redirected,
      effective,
      /** 放错层级时给出候选路径（相对 plugins/xxx） */
      suggestions: origExists ? [] : findSameNameCandidates(rel),
      origSize,
      replSize,
    })
  }
  /** res 下的一级子目录（用户最容易放错层级的地方） */
  let resTop = []
  try {
    resTop = orig.readdirSync(resDir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name)
  } catch {}
  return {
    cwd: rootDir,
    pluginDir,
    resDir,
    node: process.version,
    installed: state.installed,
    esm: state.esm === true,
    preloaded: !!globalThis[PRELOAD_FLAG],
    watching: state.watching === true,
    count: state.byAbs.size,
    resTop,
    items,
  }
}

/** 是否已安装 */
export function isInstalled() {
  return state.installed
}

/** 是否通过 --import preload.mjs 在启动时预加载了 ESM 钩子（决定 js 替换能否冷启动生效） */
export function isEsmPreloaded() {
  return !!globalThis[PRELOAD_FLAG]
}
