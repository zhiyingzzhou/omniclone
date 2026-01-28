import { exportSingleHtml, handleSingleFilePort } from "./sw/exporter";
import type { Err, ExportOptions, ExportStatus, MsgExport, MsgGetStatus, Ok, OmniCloneMessage, StatusResponse } from "./shared/protocol";

/**
 * MV3 Service Worker（后台脚本）
 *
 * 职责：
 * - 处理 Popup 发来的控制消息：查询状态 / 一键导出
 * - 调用 exporter 生成单文件 HTML（SingleFile），并通过 Offscreen Document 生成 blob URL + downloads.download
 *
 * 备注：
 * - SW 会在空闲时被浏览器回收，因此所有“可恢复状态”都应当可以通过重新导出恢复
 * - 目前导出状态仅用于 UI 展示，不参与核心逻辑
 */

/**
 * 每个 tab 的导出状态（仅用于 popup 展示）。
 *
 * 说明：
 * - 这不是“权威状态”，权威状态在下载管理器 + 用户文件系统里
 * - MV3 SW 可能休眠导致 Map 丢失，所以 UI 只把它当作“最近一次导出的提示”
 */
const exportStatusByTabId = new Map<number, ExportStatus>();

/**
 * 每个 tab 最近一次导出时的资源统计（用于 popup 展示）。
 *
 * 说明：
 * - 导出结束后这里只保存“计数/体积”用于 UI 展示（不保存资源本体）
 */
const exportBytesByTabId = new Map<number, number>();

function getExportStatus(tabId: number): ExportStatus {
  return exportStatusByTabId.get(tabId) ?? { state: "idle" };
}

function setExportStatus(tabId: number, next: ExportStatus) {
  exportStatusByTabId.set(tabId, next);
}

/**
 * 归一化导出选项：
 * - 允许 Popup 只传部分字段（便于未来扩展/向后兼容）
 * - 在 SW 侧统一补齐默认值，避免下游每层都做 `??`
 */
function normalizeExportOptions(partial?: Partial<ExportOptions> | null): ExportOptions {
  return {
    // 默认启用快照模式：更稳（不执行站点脚本）
    mode: partial?.mode ?? "snapshot",
    // 默认开启懒加载预加载：不然常见站点会缺图/缺字体（SingleFile 会尽力触发并内联）
    preloadLazy: partial?.preloadLazy ?? true,
  };
}

/**
 * 处理 content script（SingleFile）发起的 Port 连接。
 *
 * 注意：
 * - 这与 Popup 的 onMessage 完全独立：Port 只用于“大体积 HTML 分块回传”
 * - 必须在 SW 初始化时注册，否则注入脚本会拿不到任务
 */
chrome.runtime.onConnect.addListener(handleSingleFilePort);

chrome.runtime.onMessage.addListener((msg: OmniCloneMessage, _sender, sendResponse) => {
  // Offscreen 页面用的消息让它自己处理，避免被 SW 这里抢答。
  // 规则：所有 Offscreen 消息类型都以 OC_OFFSCREEN_ 开头。
  if (msg?.type && String(msg.type).startsWith("OC_OFFSCREEN_")) return;

  (async () => {
    switch (msg?.type) {
      case "OC_GET_STATUS": {
        const { tabId } = msg as MsgGetStatus;
        return { exportBytes: exportBytesByTabId.get(tabId) ?? 0, export: getExportStatus(tabId) } satisfies StatusResponse;
      }
      case "OC_EXPORT": {
        const { tabId } = msg as MsgExport;
        const startedAt = Date.now();
        if (getExportStatus(tabId).state === "exporting") {
          return { ok: false, error: "当前标签页正在导出，请稍候" } satisfies Err;
        }
        setExportStatus(tabId, { state: "exporting", startedAt });

        try {
          const options = normalizeExportOptions((msg as MsgExport).options);
          const result = await exportSingleHtml({ tabId, options });
          exportBytesByTabId.set(tabId, result.bytes || 0);
          setExportStatus(tabId, { state: "success", filename: result.filename, startedAt, endedAt: Date.now() });
        } catch (e) {
          setExportStatus(tabId, {
            state: "error",
            error: String((e as Error)?.message ?? e),
            startedAt,
            endedAt: Date.now(),
          });
          throw e;
        }

        return { ok: true } satisfies Ok;
      }
      default:
        return { ok: false, error: "unknown message" } satisfies Err;
    }
  })()
    .then((res) => sendResponse(res))
    .catch((err) => {
      console.error("[OmniClone] message error", err);
      sendResponse({ ok: false, error: String((err as Error)?.message ?? err) } satisfies Err);
    });

  return true;
});
