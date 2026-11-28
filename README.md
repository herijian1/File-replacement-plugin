# File-replacement-plugin

Yunzai（TRSS-Yunzai / Miao-Yunzai）文件替换插件。

把自己上传的替换文件，覆盖到其它插件实际读取该文件的位置。这样修改插件内容时不用直接改动原插件目录，插件更新（`git pull`）时就不会产生冲突。

## 安装

把本仓库整体放到 `Yunzai/plugins/File-replacement-plugin` 目录下即可（插件目录名保持 `File-replacement-plugin`），重启 Bot 或等待 Yunzai 热重载。

## 使用

把替换文件按「插件名 + 插件内相对路径」放进本插件的 `res` 目录：

```
Yunzai/
└── plugins/
    ├── miao-plugin/
    │   └── resources/character/imgs/1.png        ← 原文件
    └── File-replacement-plugin/
        └── res/
            └── miao-plugin/resources/character/imgs/1.png   ← 你的替换文件（同名同路径）
```

放好后，其它插件再读取 `plugins/miao-plugin/resources/character/imgs/1.png` 时，拿到的就是 `res` 里的版本。文件类型不限：图片、json、txt、html、css、js、字体等都可以。

- 举例：想改 `#心海面板` 用到的角色图片
  - 原路径：`plugins/miao-plugin/resources/character/imgs/xxx.png`
  - 替换文件放在：`plugins/File-replacement-plugin/res/miao-plugin/resources/character/imgs/xxx.png`
- `res` 下的路径也可以写成 `res/plugins/miao-plugin/...`，两种写法等价。
- 只存在于 `res` 里的新文件同样会被识别（等价于给原插件「新增」文件）。
- 文件增删改会被 `chokidar` 监听并自动生效（约 0.5 秒），也可以发送 `#替换重载` 立即生效。

## 替换 .js / json 模块（需要预加载）

替换图片、css、字体等**非 js** 资源无需额外操作，放进去即生效。

但替换 `.js` / `.json` / `.mjs` / `.cjs` **模块文件**（例如 `miao-plugin/apps/profile.js` 这类被 `import()` 加载的代码）时，需要让 Yunzai 在启动时加上 `--import` 参数预加载本插件的钩子，否则冷启动时替换不生效（仍加载原版）：

```bash
node --import ./plugins/File-replacement-plugin/preload.mjs app
```

- 用 pm2 启动：`pm2 start app.js --node-args="--import ./plugins/File-replacement-plugin/preload.mjs"`，或在 ecosystem 配置里设 `interpreter_args: "--import ./plugins/File-replacement-plugin/preload.mjs"`。
- 用 `npm start` / 脚本启动：在启动命令的 `node` 后加上同样的 `--import` 参数。
- 需 **Node ≥ 20.6**（`module.register` 支持）。
- 不加会怎样：非 js 资源替换不受影响；仅 js/json 模块替换在冷启动时可能不生效，热重载（带缓存破坏的重新 `import`）后仍可生效。检测到有 js 替换但未预加载时，Bot 启动日志会给出警告提示。

> 为什么需要预加载：Yunzai 是**并行**加载所有插件的，若等本插件执行时才注册 ESM 钩子，其它插件的 js 很可能已经被 `import` 并缓存，之后再注册也晚了。`--import` 在进程启动、任何插件加载之前注册钩子，才能保证冷启动生效。被替换的 js 里的相对 `import`（如 `./profile/helper.js`）仍会从原插件目录解析，无需把依赖也复制进 `res`。

## 原文件更新监测

本插件的目的是「替换原插件的文件」从而避免直接改原插件造成 `git pull` 冲突。但反过来，原插件更新后，**被你替换的那个原文件**可能已经变了，如果你不知情，就会一直用着旧的替换文件、掩盖上游更新。

因此插件会自动监测「**当前正在被替换的原文件**」的状态：

- 只监测你放进 `res`、确实在替换的那些文件；原插件里其它无关文件的变动**不会**提醒。
- 首次放入替换文件时，会记录原文件的基线签名（大小 + 修改时间，疑似变动时再用 SHA1 内容哈希确认，避免 `touch` 等误报）。
- 双通道检测：`chokidar` 实时监听 `plugins` 目录（过滤出被替换文件，秒级感知）+ 定时任务复查（默认每 6 小时，可捕捉 Bot 离线期间的更新）。
- 基线持久化在 `Yunzai/data/file-replacement/orig-signatures.json`，重启后仍能识别离线期间的改动。
- 检测到变动时，会给主人发私聊提醒，列出变动文件，并附上该文件在原插件 git 仓库里的最近一次提交信息，方便判断是否需要同步更新你的替换文件。

可在插件目录下新建 `config.json` 自定义（不写则用默认值）：

```json
{
  "origUpdateNotify": true,
  "origUpdateCron": "0 0 */6 * * *"
}
```

- `origUpdateNotify`：`false` 可完全关闭监测与提醒。
- `origUpdateCron`：6 段 cron（秒 分 时 日 月 周），默认 `0 0 */6 * * *` 即每 6 小时。

## 命令（仅主人可用）

| 命令 | 说明 |
| --- | --- |
| `#替换列表` | 查看当前所有替换项 |
| `#替换重载` | 立即重新读取 `res` 目录 |
| `#替换检查更新` | 立即复查被替换的原文件是否有变动，有变动则提醒主人 |
| `#替换诊断` | 输出运行环境（Node、运行目录、res 绝对路径、是否预加载）以及每一替换项的真实生效状态，用于排查「放了文件却没生效」 |

## 生效范围

| 场景 | 是否生效 |
| --- | --- |
| `fs.readFileSync` / `fs.readFile` / `fs.promises.readFile` / `createReadStream` | ✅ |
| `fs.existsSync` / `statSync` / `lstatSync` / `accessSync` / `stat` / `access`（含 promises 版） | ✅ |
| 渲染模板生成的 HTML 中对插件资源的引用（面板图片等） | ✅ |
| 面板 css 里通过 `url()` 引用的资源（如 miao `common.css` 的 `background-image: url("./bg/bg-hydro.webp")` 背景图、字体等） | ✅（渲染时把 `plugins/` 下的 css 内联进 HTML 并重写其中 `url()`；`href` 为相对路径、绝对路径或 `file://` 均可） |
| `import()` 加载的 js / json 模块（如 `miao-plugin/apps/profile.js`、`resources/meta-*/**.js`） | ✅（需 Node ≥ 20.6；冷启动生效需用 `--import preload.mjs` 预加载，见上文） |
| 写入已被替换的文件（写入 `res` 中的替换文件，保持两侧一致） | ✅ |
| 通过 `segment.image(路径)` 发送的图片（适配器读取文件时） | ✅ |

## 注意事项

- 极少数写法如 `import { readFileSync } from 'node:fs'`（具名导入）在插件加载前就已绑定，不会被拦截；Yunzai 与 miao-plugin 均使用默认导入 `import fs from 'node:fs'`，不受影响。
- 超过 10MB 的图片被部分适配器按本地路径直传时会读原文件，正常大小图片走 base64 不受影响。
- 往 `res` 里新增 `.js` 文件时，Yunzai 的热更新监听可能提示 `[新增插件]`，属正常现象，可忽略。
- 删除 `res` 中对应文件即恢复原文件；卸载/停用本插件时会自动恢复原始 `fs` 行为。

## 目录结构

```
File-replacement-plugin/
├── index.js     插件入口（命令、初始化）
├── core.js      替换核心（fs 覆盖、HTML 资源改写、res 扫描与监听）
├── loader.mjs   ESM load 钩子（js / json 模块替换，保留原 URL 使相对导入正常）
├── preload.mjs  启动预加载入口（用 --import 在插件加载前注册钩子，使 js 替换冷启动生效）
├── res/         替换文件目录（按插件结构放置）
└── README.md
```
