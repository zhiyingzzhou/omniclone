import react from "@vitejs/plugin-react";
import { build as esbuild } from "esbuild";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * OmniClone 是一个 MV3 浏览器扩展（Chromium）。
 *
 * 约束：
 * - manifest.json 里引用的路径必须是“确定的文件名”（不能 hash），否则会找不到入口。
 */
function copyExtensionStatics() {
  const distDir = path.resolve(ROOT_DIR, "dist");

  return {
    name: "omniclone-copy-extension-statics",
    async writeBundle() {
      await fs.copyFile(path.resolve(ROOT_DIR, "manifest.json"), path.resolve(distDir, "manifest.json"));
    },
  };
}

/**
 * 构建 content script（注入脚本）。
 *
 * 为什么不用 Vite 同一套 rollup output：
 * - Vite 的应用构建默认输出 ESM + code-splitting（会生成 import 语句 + chunks）
 * - `chrome.scripting.executeScript({ files })` 注入的脚本按“传统脚本”执行，不能包含顶层 `import`
 *
 * 因此这里单独用 esbuild 打包成一个 IIFE 单文件，确保可被 executeScript 直接注入执行。
 */
function buildContentScripts() {
  const distDir = path.resolve(ROOT_DIR, "dist");
  const outFile = path.resolve(distDir, "src/content/singlefile.js");

  return {
    name: "omniclone-build-content-scripts",
    async writeBundle() {
      await fs.mkdir(path.dirname(outFile), { recursive: true });
      await esbuild({
        entryPoints: [path.resolve(ROOT_DIR, "src/content/singlefile.ts")],
        bundle: true,
        outfile: outFile,
        platform: "browser",
        target: "es2020",
        format: "iife",
        sourcemap: false,
        minify: false,
      });
    },
  };
}

export default defineConfig({
  // 扩展页面通常运行在 chrome-extension://<id>/...；使用相对 base 能避免多入口页面的路径问题。
  base: "./",
  plugins: [react(), copyExtensionStatics(), buildContentScripts()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    // 需要可维护：保留可读输出与注释（也方便你排查导出页问题）。
    // 如果你后续需要发布压缩版，可在 CI 里单独开一套 build 配置。
    minify: false,
    rollupOptions: {
      input: {
        // Popup（React）
        "src/popup/popup": path.resolve(ROOT_DIR, "src/popup/popup.html"),
        // Offscreen document
        "src/offscreen/offscreen": path.resolve(ROOT_DIR, "src/offscreen/offscreen.html"),
        // MV3 Service Worker（必须固定文件名 & 路径）
        "src/sw": path.resolve(ROOT_DIR, "src/sw.ts"),
      },
      output: {
        // 保持文件名稳定：manifest.json 直接引用这些路径，不能被 hash。
        entryFileNames: "[name].js",
        chunkFileNames: "chunks/[name].js",
        assetFileNames: "assets/[name][extname]",
      },
    },
  },
});
