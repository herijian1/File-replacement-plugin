/**
 * 文件替换插件（File-replacement-plugin）
 *
 * 作用：把自己上传的替换文件，覆盖到其它插件实际读取该文件的位置，
 * 这样修改插件内容时不用直接改动原插件目录，插件更新（git pull）时就不会冲突。
 *
 * 用法：把替换文件按「插件名/插件内相对路径」放进本插件的 res 目录，例如
 *   res/miao-plugin/resources/character/imgs/1.png
 * 就会替换掉 plugins/miao-plugin/resources/character/imgs/1.png
 *
 * 附加：监测「正在被替换的原文件」是否被原插件更新（git pull 等），变动时提醒主人。
 */
import path from "node:path"
import fs from "node:fs"
import { execFileSync } from "node:child_process"
import {
  install,
  uninstall,
  refresh,
  getEntries,
  isInstalled,
  isEsmPreloaded,
  checkOriginalUpdates,
  setOnOrigUpdate,
  diagnose,
  pluginDir,
} from "./core.js"

/** Bot 根目录（Yunzai 启动目录） */
const rootDir = process.cwd()
/** 本插件目录名，用于日志/提示里展示 res 路径 */
const pluginName = path.basename(pluginDir)

/* ---------- 配置（可选 config.json，不存在则用默认值） ---------- */
function loadCfg() {
  try {
    return JSON.parse(fs.readFileSync(path.join(pluginDir, "config.json"), "utf8"))
  } catch {
    return {}
  }
}
const cfg = loadCfg()
/** 原文件更新定时检查 cron（6 段：秒 分 时 日 月 周），默认每 6 小时 */
const UPDATE_CRON = cfg.origUpdateCron || "0 0 */6 * * *"
/** 是否开启原文件变动提醒（false 则完全不监测/不提醒） */
const UPDATE_NOTIFY = cfg.origUpdateNotify !== false

/** 启动时立即安装替换（越早越好，尽量早于其它插件加载） */
const info = await install()
if (typeof logger !== "undefined" && logger?.info) {
  logger.info(
    `文件替换插件已加载，替换项 ${info.count} 个，res 目录：${info.resDir}`
  )
  if (info.count === 0) {
    logger.warn(
      `[文件替换] 未识别到任何替换文件。请把文件放到：${info.resDir}/<插件名>/<插件内相对路径>，` +
        `例如 res/miao-plugin/resources/...（注意 res 下要有 miao-plugin 这一层）。` +
        `放好后发送 #替换重载 或 #替换诊断 查看状态。`
    )
  }
  logger.info(
    `文件替换：js 模块钩子${info.esm ? "已注册" : "未注册"}、${isEsmPreloaded() ? "已通过 --import 预加载" : "未通过 --import 预加载"}` +
      `；res 监听${info.watching ? "已开启" : "未开启"}；原文件更新监测${info.watchingOrig ? "已开启" : "未开启"}`
  )
}

/** 有 js/json 替换但未用 --import 预加载时，冷启动会加载原版，这里明确提醒主人 */
if (!isEsmPreloaded()) {
  const jsEntries = getEntries().filter(e => /\.(js|json|mjs|cjs)(\?|#|$)/i.test(e))
  if (jsEntries.length && typeof logger !== "undefined" && logger?.warn) {
    logger.warn(
      `[文件替换] 检测到 ${jsEntries.length} 个 .js/.json 替换项，但未使用 --import 预加载；` +
        `冷启动时这些 js 替换可能不生效（仍加载原版）。请在 Yunzai 启动命令中加入：` +
        `--import ./plugins/${pluginName}/preload.mjs（需 Node >= 20.6）`
    )
  }
}

/* ---------- 给主人发提醒 ---------- */
/** 取原文件在其插件 git 仓库里的最近一次提交（best-effort，失败返回空串） */
function gitLastCommit(rel) {
  try {
    const seg = rel.split("/") // plugins / <plugin> / ...
    if (seg[0] !== "plugins" || !seg[1]) return ""
    const pluginAbs = path.join(rootDir, "plugins", seg[1])
    const relInPlugin = seg.slice(2).join("/")
    return execFileSync(
      "git",
      ["-C", pluginAbs, "log", "-1", "--format=%h %s", "--", relInPlugin],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
    ).trim()
  } catch {
    return ""
  }
}

const REASON_TEXT = {
  changed: "已修改",
  added: "新增（原插件此前无此文件）",
  removed: "已删除（原插件已移除该文件）",
}

/** 把变动列表格式化成提示文本 */
function formatChanges(changes) {
  const lines = [
    "【文件替换】原插件文件发生变动",
    "",
    "你正在替换的以下文件在原插件中已更新，请及时检查是否需要同步更新你的替换文件：",
    "",
  ]
  for (const c of changes) {
    lines.push(`- ${c.rel}（${REASON_TEXT[c.reason] || c.reason}）`)
    const gi = gitLastCommit(c.rel)
    if (gi) lines.push(`    最近提交：${gi}`)
  }
  lines.push("", `替换文件位于：plugins/${pluginName}/res/...`)
  lines.push("发送 #替换检查更新 可随时手动复查")
  return lines.join("\n")
}

/** 给所有主人发私聊消息 */
async function notifyMaster(msg) {
  const Bot = globalThis.Bot
  if (!Bot) return
  try {
    if (typeof Bot.sendMasterMsg === "function") {
      await Bot.sendMasterMsg(msg)
      return
    }
  } catch {}
  try {
    const masters = Bot.config?.masterQQ ?? Bot.masters ?? []
    const list = Array.isArray(masters) ? masters : Object.values(masters || {})
    for (const qq of list) {
      try {
        await Bot.pickFriend(qq).sendMsg(msg)
      } catch {}
    }
  } catch (e) {
    if (typeof logger !== "undefined" && logger?.error) logger.error(e)
  }
}

/** 执行一次原文件变动检查，有变动则提醒主人 */
async function checkAndNotify() {
  if (!UPDATE_NOTIFY) return []
  const changes = checkOriginalUpdates()
  if (changes.length) await notifyMaster(formatChanges(changes))
  return changes
}

/** chokidar 实时检测到原文件变动时的回调 */
setOnOrigUpdate(async changes => {
  if (UPDATE_NOTIFY && changes.length) await notifyMaster(formatChanges(changes))
})

export class FileReplacement extends plugin {
  constructor() {
    super({
      name: "文件替换",
      dsc: "用本插件 res 目录下的同名文件替换其它插件读取的资源文件，避免直接改动原插件导致的更新冲突",
      event: "message",
      priority: 5000,
      rule: [
        { reg: "^#替换列表$", fnc: "listReplacement", permission: "master" },
        { reg: "^#替换重载$", fnc: "reloadReplacement", permission: "master" },
        { reg: "^#替换检查更新$", fnc: "checkOrigUpdate", permission: "master" },
        { reg: "^#替换诊断$", fnc: "diagnoseReplacement", permission: "master" },
      ],
    })

    /** 定时复查被替换的原文件是否有更新（参考 Yunzai-DF-Plugin 的 task cron 写法） */
    if (UPDATE_NOTIFY) {
      this.task = {
        name: "文件替换-原插件更新监测",
        cron: UPDATE_CRON,
        fnc: async () => {
          await checkAndNotify()
        },
      }
    }
  }

  async init() {
    /** 热重载后重新安装（install 内部做了幂等处理） */
    await install()
    /** 插件卸载时恢复原始 fs，避免残留替换 */
    this.addCleanup(() => {
      setOnOrigUpdate(null)
      uninstall()
    })
    /** 启动后延迟复查一次：捕捉 bot 离线期间原插件发生的更新（等 Bot 就绪） */
    if (UPDATE_NOTIFY) {
      setTimeout(() => {
        checkAndNotify().catch(() => {})
      }, 30000)
    }
    return true
  }

  /** #替换列表 */
  async listReplacement() {
    refresh()
    const list = getEntries()
    const max = 30
    const lines = [
      "【文件替换】",
      `替换目录：plugins/${pluginName}/res`,
      `当前替换项：${list.length} 个`,
      UPDATE_NOTIFY ? `原文件更新监测：开启（cron ${UPDATE_CRON}）` : "原文件更新监测：关闭",
    ]
    if (!list.length) {
      lines.push("", "还没有替换文件，按「插件名/插件内相对路径」放入 res 目录即可")
    } else {
      lines.push("")
      lines.push(...list.slice(0, max).map(i => `- ${i}`))
      if (list.length > max) lines.push(`... 其余 ${list.length - max} 项省略`)
    }
    lines.push("", "发送 #替换重载 可立即重新读取 res 目录")
    lines.push("发送 #替换检查更新 可立即复查原插件文件是否有变动")
    return this.reply(lines.join("\n"))
  }

  /** #替换重载 */
  async reloadReplacement() {
    const count = refresh()
    const ok = isInstalled()
    return this.reply(
      `【文件替换】已重新读取 res 目录\n当前替换项：${count} 个` +
        (ok ? "" : "\n（替换功能未生效，请检查插件加载日志）")
    )
  }

  /** #替换检查更新：手动复查被替换的原文件是否变动 */
  async checkOrigUpdate() {
    const changes = checkOriginalUpdates()
    if (!changes.length) {
      return this.reply("【文件替换】原插件文件复查完成\n未发现你正在替换的文件有变动")
    }
    const msg = formatChanges(changes)
    if (UPDATE_NOTIFY) await notifyMaster(msg)
    return this.reply(msg)
  }

  /** #替换诊断：输出运行环境与每项替换的真实生效情况，用于排查不生效 */
  async diagnoseReplacement() {
    refresh()
    const d = diagnose()
    const lines = [
      "【文件替换 · 诊断】",
      `Node：${d.node}`,
      `运行目录：${d.cwd}`,
      `插件目录：${d.pluginDir}`,
      `res 目录：${d.resDir}`,
      `fs 拦截：${d.installed ? "已启用" : "未启用（插件可能未加载）"}`,
      `js 模块钩子：${d.esm ? "已注册" : "未注册（Node<20.6 或注册失败）"}`,
      `--import 预加载：${d.preloaded ? "是" : "否（js 替换冷启动不生效）"}`,
      `res 一级子目录：${d.resTop.length ? d.resTop.join("、") : "（空）"}`,
      `替换项：${d.count} 个`,
    ]
    if (!d.count) {
      lines.push("", "⚠ 没有识别到任何替换文件。请确认文件放在：")
      lines.push(`${d.resDir}/<插件名>/<插件内相对路径>`)
      lines.push("例如：res 目录下应存在 miao-plugin 文件夹")
    } else {
      lines.push("")
      for (const it of d.items.slice(0, 20)) {
        lines.push(`${it.effective ? "✅" : "❌"} ${it.rel}`)
        if (!it.origExists) {
          lines.push("    原插件里不存在这个文件，该替换不会生效（多半是 res 里少了一层目录）")
          if (it.suggestions?.length) {
            lines.push("    可能应为：")
            for (const s of it.suggestions) {
              lines.push(`      plugins/${path.relative(path.join(d.cwd, "plugins"), s).split(path.sep).join("/")}`)
            }
          }
        } else if (!it.replExists) {
          lines.push("    替换文件不存在")
        } else if (!it.redirected) {
          lines.push("    fs 拦截未命中该路径（映射键与插件实际读取路径不一致）")
        }
      }
      if (d.items.length > 20) lines.push(`... 其余 ${d.items.length - 20} 项省略`)
      const jsItems = d.items.filter(it => /\.(js|json|mjs|cjs)$/i.test(it.rel || ""))
      if (jsItems.length && !d.preloaded) {
        lines.push("", "⚠ 有 js/json 替换项，但未用 --import 预加载")
        lines.push("  冷启动时 miao 会先加载原版并缓存，替换不生效")
        lines.push(`  启动命令加：--import ./plugins/${pluginName}/preload.mjs`)
      }
    }
    return this.reply(lines.join("\n"))
  }
}
