# OmniClone（全域克隆）

目标：把当前页面**连同资源**导出为离线可打开的文件：
- 快照：单文件 `HTML`
- 交互：单文件 `HTML`（尽量保留脚本）

## 已实现（0.1.0 原型）

- 使用第三方库 **SingleFile（single-file-core）** 进行页面序列化与资源内联（AGPL）
- 两种导出模式：
  - **交互模式**：导出 **单文件 HTML**（尽量保留脚本与资源内联）。为兼容 Next.js/webpack 的动态 chunk，会注入 `<base href="原站URL">` 让缺失资源尽量回到原站加载（通常需要联网）；同时注入“静态资源锁定脚本”，尽量避免图片/SVG 等被站点脚本改回远程 URL
  - **快照模式**：导出 **单文件 HTML**，移除/阻止脚本，更稳，适合只要样式与内容一致
- 导出前可选“预加载懒加载资源”（由 SingleFile 触发），尽量减少缺图/缺字体
- 大文件下载链路：
  - Service Worker 负责注入/收集 HTML
  - Offscreen Document 负责 `URL.createObjectURL`（MV3 SW 没有 DOM）
  - downloads API 触发保存到本地

> 这是“基础版”：目标是**不引入 debugger 权限**的前提下，把“单文件 HTML + 资源内联 + 可靠下载链路”先做稳。更复杂的离线 API 录制/回放暂不在范围内。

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

> 导出会用到 `offscreen` 权限（MV3 的隐藏文档能力），用于生成 blob URL 并下载。

## 使用

1. 打开目标网站
2. 点击工具栏 OmniClone 图标
3. 选择导出模式：
   - 需要尽量保留交互，选 **交互模式**
   - 只要“打开就像”且更稳，选 **快照模式**
4. 点 **一键导出单文件**
5. 等待下载完成（页面越复杂，导出越久）
6. 打开导出文件：
   - 导出的 `*.html`：一般可直接双击打开；若遇到某些站点在 `file://` 下不兼容，可用本地 HTTP 服务打开：

```bash
cd ~/Downloads
python3 -m http.server 8000
# 浏览器打开 http://127.0.0.1:8000/
```

## 重要限制（当前原型）

- 交互模式只能保证“纯前端逻辑”尽量可用：如果原站强依赖后端/鉴权/DRM/反爬自检/实时接口，离线仍可能不可用
- 预加载懒加载资源是“尽力而为”：无限滚动/强懒加载站点仍可能漏资源
- 文件可能很大（这是单文件的天然代价）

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
