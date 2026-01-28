import React, { useCallback, useEffect, useMemo, useState } from "react";

import type { Err, ExportMode, ExportOptions, ExportState, StatusResponse } from "../../shared/protocol";
import type { MsgExport, MsgGetStatus, OmniCloneMessage, Ok } from "../../shared/protocol";
import { OmniCloneLogo } from "./OmniCloneLogo";

/**
 * Popup 主界面（React）：
 * - 以“轮询”方式从 Service Worker 拉取状态（导出状态 + 资源数量与体积）
 * - 提供“一键导出”的控制入口（导出流程会自动抓取所需资源）
 *
 * 设计取舍：
 * - MV3 Service Worker 可能随时休眠/重启，因此 UI 不保存业务状态，只展示 SW 返回的真状态
 * - 所有操作通过 `chrome.runtime.sendMessage` 触发（避免在 Popup 里做复杂逻辑）
 */

/** 把字节数格式化为更易读的 KB/MB/GB 文本（用于展示捕获体积）。 */
function fmtBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"] as const;
  let idx = 0;
  let value = bytes;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  const fixed = idx === 0 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(fixed)} ${units[idx]}`;
}

/** 把时间戳格式化为本地时间（用于展示导出开始/结束时间）。 */
function fmtTime(ts?: number) {
  if (!ts) return "—";
  try {
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return "—";
  }
}

/**
 * 获取当前窗口的活动标签页。
 *
 * 注意：
 * - `chrome.tabs.query` 返回的 Tab.id 在类型定义里是可选的（例如某些特殊页/权限受限页）
 * - 本扩展的导出流程依赖 tabId，因此找不到 id 时直接报错更可诊断
 */
async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  // chrome.tabs.Tab 的 id 在类型定义里是可选的（某些特殊页可能没有 id）
  if (tab?.id == null) throw new Error("未找到当前标签页");
  return tab as chrome.tabs.Tab & { id: number };
}

/**
 * 发送一条 OmniClone 协议消息到 Service Worker（并把 `{ok:false}` 统一转成异常）。
 *
 * 这样 UI 侧的调用只需要 `try/catch`，不必每次都手写错误分支。
 */
async function send<T>(msg: OmniCloneMessage): Promise<T> {
  const res = (await chrome.runtime.sendMessage(msg)) as Ok<T & object> | Err | T;
  if (res && typeof res === "object" && "ok" in res && res.ok === false) {
    throw new Error((res as Err).error || "请求失败");
  }
  return res as T;
}

/** 导出状态 -> UI badge（导出属于耗时操作，需要明显反馈）。 */
function badgeFromExportState(state: ExportState) {
  switch (state) {
    case "exporting":
      return { tone: "accent" as const, label: "导出中…" };
    case "success":
      return { tone: "ok" as const, label: "导出完成" };
    case "error":
      return { tone: "danger" as const, label: "导出失败" };
    default:
      return { tone: "muted" as const, label: "未导出" };
  }
}

export function App() {
  /** Service Worker 返回的状态快照（导出状态 + 捕获统计信息）。 */
  const [status, setStatus] = useState<StatusResponse | null>(null);
  /** 当前是否有按钮操作正在进行（用于禁用按钮与避免重复点击）。 */
  const [busy, setBusy] = useState<"export" | null>(null);
  /** UI 侧错误（比如权限/受限页面/消息失败），优先显示在顶部。 */
  const [uiError, setUiError] = useState<string | null>(null);

  /**
   * 导出选项（由 Popup 控制）：
   * - 用 chrome.storage.local 记忆，避免每次打开 Popup 都要重新点
   * - SW 会做最终兜底（normalizeExportOptions），因此这里存的只是“用户偏好”
   */
  const [options, setOptions] = useState<ExportOptions>({ mode: "snapshot", preloadLazy: true });
  const [optionsReady, setOptionsReady] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        const got = await chrome.storage.local.get("oc_export_options");
        const raw = got?.oc_export_options as Partial<ExportOptions> | undefined;
        // 只接受明确字段，避免旧版本/脏数据污染。
        const mode: ExportMode = raw?.mode === "snapshot" || raw?.mode === "interactive" ? raw.mode : "snapshot";
        const preloadLazy = raw?.preloadLazy !== false;
        setOptions({ mode, preloadLazy });
      } catch {
        // storage 失败不影响核心功能：退回默认值即可。
        setOptions({ mode: "snapshot", preloadLazy: true });
      } finally {
        setOptionsReady(true);
      }
    })().catch(() => {});
  }, []);

  useEffect(() => {
    if (!optionsReady) return;
    chrome.storage.local.set({ oc_export_options: options }).catch(() => {});
  }, [options, optionsReady]);

  /** 拉取当前 tab 的最新状态（轮询调用）。 */
  const refresh = useCallback(async () => {
    const tab = await getActiveTab();
    const st = await send<StatusResponse>({ type: "OC_GET_STATUS", tabId: tab.id } satisfies MsgGetStatus);
    setStatus(st);
  }, []);

  useEffect(() => {
    refresh().catch((e) => setUiError(String(e?.message || e)));
    // Popup 的生命周期很短：用轮询能“在 SW 休眠/恢复、导出进行中”时持续刷新 UI。
    const t = window.setInterval(() => refresh().catch(() => {}), 800);
    return () => window.clearInterval(t);
  }, [refresh]);

  const exportSt = status?.export?.state ?? "idle";

  // 能否点击按钮：基于“当前 UI 是否 busy + SW 是否正在导出”。
  // 这样可以避免用户连续点击导致多次 sendMessage（SW 侧也会做互斥处理，但 UI 端先约束更友好）。
  const canExport = busy == null && exportSt !== "exporting";

  const exportBadge = useMemo(() => badgeFromExportState(exportSt), [exportSt]);

  const onExport = async () => {
    setUiError(null);
    setBusy("export");
    try {
      const tab = await getActiveTab();
      await send({
        type: "OC_EXPORT",
        tabId: tab.id,
        options,
      } satisfies MsgExport);
      await refresh();
    } catch (e) {
      setUiError(String((e as Error)?.message || e));
      throw e;
    } finally {
      setBusy(null);
    }
  };

  return (
    <main className="oc">
      <header className="oc__hdr">
        <div className="oc__brand">
          <div className="oc__mark">
            <OmniCloneLogo className="oc__markSvg" focusable="false" />
          </div>
          <div className="oc__brandText">
            <div className="oc__title">OmniClone</div>
            <div className="oc__sub">全域克隆 · 单文件离线导出</div>
          </div>
        </div>
        <div className="oc__badges">
          <span className={`badge badge--${exportBadge.tone}`}>{exportBadge.label}</span>
        </div>
      </header>

      {uiError ? (
        <section className="notice notice--danger" role="status">
          <div className="notice__title">操作失败</div>
          <div className="notice__text">{uiError}</div>
        </section>
      ) : null}

      {!uiError && status?.export?.state === "error" && status.export.error ? (
        <section className="notice notice--danger" role="status">
          <div className="notice__title">上次导出失败</div>
          <div className="notice__text">{status.export.error}</div>
        </section>
      ) : null}

      <section className="card">
        <div className="card__row">
          <div className="meta">
            <div className="meta__k">导出体积</div>
            <div className="meta__v">
              <span className="mono">{fmtBytes(status?.exportBytes ?? 0)}</span>
            </div>
          </div>
        </div>
        {status?.export?.filename ? (
          <div className="card__row">
            <div className="meta">
              <div className="meta__k">最近导出</div>
              <div className="meta__v mono ellipsis" title={status.export.filename}>
                {status.export.filename}
              </div>
            </div>
          </div>
        ) : null}
        {status?.export?.endedAt ? (
          <div className="card__row">
            <div className="meta">
              <div className="meta__k">导出时间</div>
              <div className="meta__v mono">{fmtTime(status.export.endedAt)}</div>
            </div>
          </div>
        ) : null}
      </section>

      <section className="card">
        <div className="card__row">
          <label className="toggle">
            <input
              type="radio"
              name="mode"
              checked={options.mode === "interactive"}
              onChange={() => setOptions((p) => ({ ...p, mode: "interactive" }))}
            />
            <div className="toggle__label">交互模式（导出单文件 HTML：尽量保留脚本与资源内联，交互更接近原站）</div>
          </label>
          <label className="toggle">
            <input
              type="radio"
              name="mode"
              checked={options.mode === "snapshot"}
              onChange={() => setOptions((p) => ({ ...p, mode: "snapshot" }))}
            />
            <div className="toggle__label">快照模式（导出 HTML：移除/阻止脚本，更稳更像“静态快照”）</div>
          </label>
          <div className="hint">
            交互模式导出单文件 HTML（保留脚本），会注入 base 标签（href=原站URL）让 Next.js/webpack 的动态 chunk 尽量回到原站加载（通常需要联网）；同时注入“静态资源锁定”，尽量避免图片/SVG 等被脚本改回远程 URL。快照模式导出单文件 HTML 并阻止脚本，优先保证样式与内容一致。
          </div>
        </div>
        <div className="card__row">
          <label className="toggle">
            <input
              type="checkbox"
              checked={options.preloadLazy}
              onChange={(e) => setOptions((p) => ({ ...p, preloadLazy: e.currentTarget.checked }))}
            />
            <div className="toggle__label">导出前预加载懒加载资源（缺图/缺字体时建议开启）</div>
          </label>
          <div className="hint">开启后会自动触发图片/背景图/字体的加载，导出会更慢但更完整。</div>
        </div>
      </section>

      <section className="actions">
        <button className="btn btn--ok" onClick={() => onExport().catch(() => {})} disabled={!canExport}>
          {busy === "export" || exportSt === "exporting" ? "导出中…" : "一键导出"}
        </button>
      </section>

      <footer className="oc__ft">
        <a className="link" href="https://chromium.org" target="_blank" rel="noreferrer">
          Chromium
        </a>
        <span className="sep">·</span>
        <span className="footnote">{options.mode === "interactive" ? "交互版：HTML（保留脚本）" : "快照版：HTML（阻止脚本）"}</span>
      </footer>
    </main>
  );
}
