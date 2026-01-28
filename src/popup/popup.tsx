import React from "react";
import { createRoot } from "react-dom/client";

import { App } from "./ui/App";

import "./popup.css";

/**
 * Popup 是扩展的 UI 入口：
 * - 负责展示导出状态与资源体积
 * - 通过 `chrome.runtime.sendMessage` 驱动 Service Worker 执行“一键导出”
 */
const el = document.getElementById("root");
if (!el) throw new Error("缺少 #root 容器");

createRoot(el).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
