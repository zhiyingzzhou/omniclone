# OmniClone（全域克隆）

目标：把当前页面**连同资源**导出为离线可打开的文件：
- 快照：单文件 `HTML`
- 交互：单文件 `HTML`（尽量保留脚本）

## 已实现（0.0.1 原型）

- 使用第三方库 **SingleFile（[single-file-core](https://github.com/gildas-lormeau/single-file-core)）** 进行页面序列化与资源内联（AGPL-3.0-or-later）
- 两种导出模式：
  - **交互模式**：导出 **单文件 HTML**（尽量保留脚本与资源内联）。为兼容 Next.js/webpack 的动态 chunk，会注入 `<base href="原站URL">` 让缺失资源尽量回到原站加载（通常需要联网）；同时注入“静态资源锁定脚本”，尽量避免图片/SVG 等被站点脚本改回远程 URL
  - **快照模式**：导出 **单文件 HTML**，移除/阻止脚本，更稳，适合只要样式与内容一致
- 导出前可选“预加载懒加载资源”（由 SingleFile 触发），尽量减少缺图/缺字体
- 大文件下载链路：
  - Service Worker 负责注入/收集 HTML
  - Offscreen Document 负责 `URL.createObjectURL`（MV3 SW 没有 DOM）
  - downloads API 触发保存到本地
  
## 开发与构建（React + Vite + TypeScript）

本仓库源码是 TS/React，需要先构建，再在浏览器里加载 `dist/`。

```bash
npm install
npm run build
```

开发时可用 watch 模式（输出仍在 `dist/`）：

```bash
npm run dev
```

## 安装（加载已解压扩展）

1. 打开 Chromium（Chrome/Edge）
2. 访问 `chrome://extensions/`，开启“开发者模式”
3. 点击“加载已解压的扩展程序”，选择 `dist/` 目录

也可以从 GitHub Releases 下载 `omniclone-vX.Y.Z-chrome.zip`，解压后在 `chrome://extensions/` 里选择解压目录加载。

如果你看到 Release 里有 `*.crx`：这是“扩展安装包”格式，但 **Chrome 现在通常不允许从 GitHub 直接安装 CRX**（更推荐发布到 Chrome Web Store 一键安装）。CRX 更常用于企业策略/内网分发，或其他 Chromium 浏览器的侧载场景。

> 导出会用到 `offscreen` 权限（MV3 的隐藏文档能力），用于生成 blob URL 并下载。

## 使用

1. 打开目标网站
2. 点击工具栏 OmniClone 图标
3. 选择导出模式：
   - 需要尽量保留交互，选 **交互模式**
   - 只要“打开就像”且更稳，选 **快照模式**
4. 点 **一键导出单文件**
5. 等待下载完成（页面越复杂，导出越久）

## 重要限制（当前原型）

- 交互模式只能保证“纯前端逻辑”尽量可用：如果原站强依赖后端/鉴权/DRM/反爬自检/实时接口，离线仍可能不可用
- 预加载懒加载资源是“尽力而为”：无限滚动/强懒加载站点仍可能漏资源
- 文件可能很大（这是单文件的天然代价）

## 与其他开源方案对比

OmniClone 的定位是：**在浏览器内对“当前标签页”的最终渲染结果做单文件导出**，并提供两个清晰的预设：
- **快照模式**：更稳（阻止脚本），适合“只要看起来像/内容完整”
- **交互模式**：尽量保留脚本与资源内联，并针对现代站点做了 `<base>` 与“静态资源锁定”这类兼容性注入（但通常仍需联网才能补齐动态 chunk）

### 优点（相对通用方案）

- **捕获时机更接近真实用户看到的页面**：在浏览器标签页内运行，能拿到 hydration/运行后 DOM（而不是只靠 HTTP 抓取初始 HTML）
- **面向 MV3 的下载链路**：SW + offscreen 处理大文件下载，不依赖 `debugger` 权限
- **对“脚本改 URL”做了额外防护**：交互模式注入“静态资源锁定”，尽量避免已内联资源被站点脚本改回远程 URL

### 缺点（也请直观看到）

- **项目还在原型期**：可配置项不多，鲁棒性与兼容性不如成熟项目
- **“离线可交互”天然受限**：只要站点依赖后端/鉴权/风控/DRM/实时接口，离线仍会失败
- **单文件体积可能很大**：这是把资源全部内联带来的必然代价
- **许可证约束**：当前依赖 `single-file-core`（AGPL-3.0-or-later），发布与分发前建议先理解并遵循其许可证要求

### 竞品/同类开源工具（快速对照）

| 项目 | 输出形态 | 优点 | 局限 |
| --- | --- | --- | --- |
| OmniClone（本项目） | 单文件 HTML（快照/交互） | 浏览器内捕获、两种预设、MV3 下载链路、资源锁定注入 | 原型期；交互模式常需联网补资源；受站点后端限制 |
| [SingleFile（扩展/项目）](https://github.com/gildas-lormeau/SingleFile) | 单文件 HTML | 成熟、配置与选项丰富、社区使用广 | “离线可交互”同样受站点限制；选项较多需要调参 |
| [monolith（CLI）](https://github.com/Y2Z/monolith) | 单文件 HTML | 命令行友好、适合脚本化/CI、静态站点效果好 | 不在浏览器上下文里运行，动态渲染/登录态页面往往抓不全 |
| [wget](https://www.gnu.org/software/wget/) / [HTTrack](https://www.httrack.com/) | 多文件镜像 | 可递归抓取、适合站点镜像与批量 | 对 SPA/运行时生成内容不友好；输出多文件，不是“单文件双击即开” |
| [ArchiveBox](https://github.com/ArchiveBox/ArchiveBox) | 多格式归档（多文件/索引） | 长期归档、索引与批量管理能力强 | 系统更重；通常需要配套服务/索引，不是单文件直开 |
| [replayweb.page](https://github.com/webrecorder/replayweb.page)（WARC 回放） | WARC + 回放 | 更接近“录制/回放”的交互体验，适合取证/归档 | 不是单文件 HTML；需要回放工具与额外流程 |

> 注：对比基于这些工具的常见定位与默认用法；不同配置/版本可能会改变体验。

## 致谢

- 感谢 [single-file-core](https://github.com/gildas-lormeau/single-file-core)（[npm](https://www.npmjs.com/package/single-file-core)）提供页面序列化与资源内联能力（AGPL-3.0-or-later）
- 感谢 [SingleFile](https://github.com/gildas-lormeau/SingleFile) 项目与作者的长期维护与开源贡献

## 目录结构

- `manifest.json`
- `src/sw.ts`：MV3 Service Worker 入口
- `src/sw/exporter.ts`：导出器（注入 SingleFile content script -> 收集 HTML -> 下载）
- `src/content/singlefile.ts`：在目标页面内运行 SingleFile 并分块回传
- `src/popup/*`：弹窗 UI（React）

## 构建产物

- `dist/manifest.json`
- `dist/src/sw.js`
- `dist/src/popup/popup.html`
- `dist/src/offscreen/offscreen.html`
