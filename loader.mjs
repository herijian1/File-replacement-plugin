/**
 * ESM load 钩子：让 import() 加载的 js / json 等模块也能被替换
 *
 * 设计要点：用 load 钩子「替换内容但保留原 URL」，而不是用 resolve 钩子把 URL
 * 重定向到 res 文件。原因是 ESM 的相对导入（import "./profile/helper.js"）是相对
 * 于「当前模块的 URL」解析的——如果把 URL 改到 res 目录，被替换文件里的相对依赖
 * 就会去 res 里找，而 res 里通常只放了被替换的那一个文件，导致 ERR_MODULE_NOT_FOUND。
 * 保留原 URL 后，相对导入仍解析到原插件目录，只有当前文件的内容被替换，行为正确。
 *
 * 由 core.js 通过 module.register() 注册，本文件运行在独立的加载线程中，因此这里
 * 使用未被包装的 node:fs，并通过文件系统自行判断 res 中是否存在替换版本（无状态，
 * 不依赖主线程的 Map）。需 Node >= 20.6，低版本注册失败，仅影响 js 模块替换。
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const resDir = fileURLToPath(new URL("./res/", import.meta.url))

/**
 * 给定已解析的 file: URL，返回 res 中对应替换文件的绝对路径；不存在返回 null。
 * 映射规则：.../plugins/<插件名>/<相对路径>  ->  res/<插件名>/<相对路径>
 */
function findRepl(urlStr) {
  try {
    const u = new URL(urlStr)
    if (u.protocol !== "file:") return null
    const file = decodeURIComponent(u.pathname)
    const idx = file.indexOf("/plugins/")
    if (idx === -1) return null
    const rel = file.slice(idx + "/plugins/".length)
    const target = path.join(resDir, rel)
    return fs.existsSync(target) ? target : null
  } catch {
    return null
  }
}

export async function load(url, context, nextLoad) {
  const repl = findRepl(url)
  if (repl) {
    try {
      const source = await fs.promises.readFile(repl, "utf8")
      const format = /\.json(\?|#|$)/i.test(url) ? "json" : context.format || "module"
      return { format, source, shortCircuit: true }
    } catch {
      // 读取替换文件失败时回退到默认加载，避免整个模块加载崩溃
    }
  }
  return nextLoad(url, context)
}
