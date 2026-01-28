import { deleteExportRecord, getExportRecord } from "../shared/idb";
import type { Err, MsgOffscreenCreateBlobUrl, MsgOffscreenRevokeBlobUrl, Ok, OmniCloneMessage } from "../shared/protocol";

/**
 * Offscreen Document：
 * - 运行在一个“有 DOM 的扩展页面”里（但用户不可见）
 * - 用于生成/回收 blob URL（SW 里没有 URL.createObjectURL）
 *
 * 协作方式：
 * - SW 把 Blob 写进 IDB（exports store）
 * - Offscreen 读取 Blob -> `URL.createObjectURL` -> 返回给 SW
 * - 下载完成后 SW 通知 Offscreen `revokeObjectURL`，并清理 IDB 记录
 */

const urlsByExportId = new Map<string, string>();

chrome.runtime.onMessage.addListener((msg: OmniCloneMessage, _sender, sendResponse) => {
  if (msg?.type !== "OC_OFFSCREEN_CREATE_BLOB_URL" && msg?.type !== "OC_OFFSCREEN_REVOKE_BLOB_URL") return;

  (async () => {
    if (msg.type === "OC_OFFSCREEN_CREATE_BLOB_URL") {
      const { exportId } = msg as MsgOffscreenCreateBlobUrl;
      if (!exportId) throw new Error("exportId 缺失");

      // 1) 从 IDB 取出 SW 写入的 Blob（这是大文件传递的关键：避免 sendMessage 传巨量字符串）。
      const rec = await getExportRecord(exportId);
      if (!rec?.blob) throw new Error("导出数据不存在或已被清理");

      // 2) 产出最终下载 Blob：
      // - SingleFile 已在 content script 内生成最终 HTML，因此这里不做转换，直接创建 URL 即可。
      const outBlob = rec.blob.type ? rec.blob : new Blob([rec.blob], { type: "text/html" });

      // 3) 在有 DOM 的环境创建 blob URL（SW 里没有该能力）。
      const blobUrl = URL.createObjectURL(outBlob);
      urlsByExportId.set(exportId, blobUrl);

      // blob 已在内存中，IDB 记录可以立即清掉（避免占用过久）
      deleteExportRecord(exportId).catch(() => {});

      // 兜底：如果后台没来得及回收，20 分钟后自动回收
      setTimeout(() => {
        const u = urlsByExportId.get(exportId);
        if (!u) return;
        try {
          URL.revokeObjectURL(u);
        } catch {}
        urlsByExportId.delete(exportId);
      }, 20 * 60_000);

      return { ok: true, blobUrl, bytes: outBlob.size } satisfies Ok<{ blobUrl: string; bytes: number }>;
    }

    if (msg.type === "OC_OFFSCREEN_REVOKE_BLOB_URL") {
      const { exportId } = msg as MsgOffscreenRevokeBlobUrl;
      if (!exportId) throw new Error("exportId 缺失");

      // SW 在 downloads 完成后会通知这里回收 blob URL，避免内存泄漏。
      const u = urlsByExportId.get(exportId);
      if (u) {
        try {
          URL.revokeObjectURL(u);
        } catch {}
        urlsByExportId.delete(exportId);
      }

      // 保险：再清一遍（不存在也没关系）
      deleteExportRecord(exportId).catch(() => {});

      return { ok: true } satisfies Ok;
    }

    return { ok: false, error: "unknown offscreen message" } satisfies Err;
  })()
    .then((res) => sendResponse(res))
    .catch((err) => {
      console.error("[OmniClone][offscreen] 处理失败", err);
      sendResponse({ ok: false, error: String((err as Error)?.message ?? err) } satisfies Err);
    });

  return true;
});
