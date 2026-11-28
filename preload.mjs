/**
 * 预加载入口：用 --import 在 Yunzai 启动时注册 ESM load 钩子，使 js / json 模块替换
 * 在冷启动时也能生效。
 *
 * 为什么需要它：
 *   Yunzai 加载插件是并行的（lib/plugins/loader.js 用 Promise.allSettled 同时 import
 *   所有插件）。如果等到本插件 index.js 执行时再调用 module.register()，其它插件的
 *   js 很可能已经被 import 并缓存进 ESM，之后再注册钩子也晚了——js 替换会失效（表现
 *   为原版照常运行）。用 --import 在进程启动、任何插件加载之前注册钩子，才能保证
 *   冷启动时 js 替换生效。
 *
 * 用法（在 Yunzai 根目录启动时给 node 加参数，需 Node >= 20.6）：
 *   node --import ./plugins/File-replacement-plugin/preload.mjs app
 *   pm2 start app.js --node-args="--import ./plugins/File-replacement-plugin/preload.mjs"
 * 其它启动方式同理，给 node 进程加上该 --import 参数即可。
 *
 * 不加 --import 会怎样：图片、css、字体等非 js 资源替换不受影响（走 fs 包装）；
 * 仅 js / json 模块替换在冷启动时可能不生效，热重载（#刷新等带缓存破坏的重新 import）
 * 后仍可生效。
 */
import { register } from "node:module"

if (typeof register === "function") {
  await register(new URL("./loader.mjs", import.meta.url), import.meta.url)
  /** 标记已预加载：让 core.js 不再重复注册，让 index.js 给出准确提示 */
  globalThis[Symbol.for("FileReplacementPlugin.esmHook")] = true
  globalThis[Symbol.for("FileReplacementPlugin.preloaded")] = true
} else {
  /** Node < 20.6：无 module.register，不致命，仅 js 模块替换不可用 */
  console.warn("[文件替换] 当前 Node 版本不支持 module.register（需 >= 20.6），js 模块替换不可用")
}
