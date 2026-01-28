import { deleteExportRecord, putExportRecord } from "../shared/idb";
import type {
  Err,
  ExportOptions,
  MsgOffscreenCreateBlobUrl,
  MsgOffscreenRevokeBlobUrl,
  Ok,
} from "../shared/protocol";

/**
 * SingleFile 导出器：
 * - 快照模式：导出单文件 HTML（更稳，阻止脚本）
 * - 交互模式：导出单文件 HTML（尽量保留脚本与资源内联）
 *
 * 目标：
 * - 在不使用 `chrome.debugger` 的前提下，尽量保留网站“纯客户端功能”的可用性
 * - 通过成熟方案（SingleFile）处理资源抓取、CSS 重写、模块依赖等边缘情况
 *
 * 实现方式：
 * - 在目标 tab 注入一个 content script（`src/content/singlefile.ts` 编译后的 `src/content/singlefile.js`）
 * - content script 在页面内运行 `single-file-core`：
 *   - 快照：生成最终 HTML 字符串
 *   - 交互：生成最终 HTML 字符串（保留脚本）
 * - 通过 Port 分块回传到 Service Worker（避免一次性传超大内容导致消息失败）
 * - SW 拼装为 Blob 写入 IndexedDB，再由 Offscreen Document 生成 blob URL 并触发下载
 */

export type ExportResult = {
  /** 下载文件名（downloads.download 的 filename）。 */
  filename: string;
  /** 导出文件体积（字节）。用于 UI 展示与诊断。 */
  bytes: number;
};

const SINGLEFILE_PORT_NAME = "omniclone_singlefile";

type MsgFromContent =
  | { type: "OC_SF_REQ" }
  | { type: "OC_SF_META"; exportId: string; filename?: string; mimeType?: string }
  | { type: "OC_SF_CHUNK_TEXT"; exportId: string; index: number; data: string }
  | { type: "OC_SF_DONE"; exportId: string; chunks: number; bytes: number }
  | { type: "OC_SF_FAIL"; exportId?: string; error: string };

type MsgToContent =
  | { type: "OC_SF_JOB"; exportId: string; options: ExportOptions }
  | { type: "OC_SF_NO_JOB" };

type SingleFileJobResult = {
  exportId: string;
  /** 分块后的数据（保持顺序）。 */
  chunks: string[];
  /** 由 content 侧上报的字节数（UTF-8），用于展示与诊断。 */
  bytes: number;
  /** SingleFile 生成的建议文件名（可为空，SW 会兜底）。 */
  suggestedFilename?: string;
  /** SingleFile 生成的 mimeType（可为空，SW 会兜底为 text/html）。 */
  mimeType?: string;
};

type SingleFileJobState = {
  tabId: number;
  exportId: string;
  options: ExportOptions;
  createdAt: number;
  meta: { suggestedFilename?: string; mimeType?: string };
  chunksByIndex: Map<number, string>;
  expectedChunks?: number;
  reportedBytes?: number;
  timeoutId: ReturnType<typeof setTimeout>;
  resolve: (res: SingleFileJobResult) => void;
  reject: (err: Error) => void;
};

/**
 * 任务表：
 * - tabId -> exportId：用于 content script “领取任务”
 * - exportId -> job：用于累计 chunk 并在 done 时 resolve
 */
const pendingExportIdByTabId = new Map<number, string>();
const activeExportIdByTabId = new Map<number, string>();
const jobsByExportId = new Map<string, SingleFileJobState>();

/** downloads.download(id) -> exportId：用于下载完成后回收 blob URL。 */
const cleanupByDownloadId = new Map<number, string>();

/** 统一处理消息返回值的断言工具：把 `{ok:false}` 统一抛异常。 */
function ensureOk<T extends object>(res: Ok<T> | Err | undefined | null): asserts res is Ok<T> {
  if (!res || typeof res !== "object" || !("ok" in res) || (res as Err).ok === false) {
    throw new Error((res as Err | undefined)?.error || "未知错误");
  }
}

/** 延迟工具（用于消息重试的退避）。 */
function sleep(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms));
}

/** 尝试把导出阶段/结果回传到页面内浮层（Popup 可能已关闭）。 */
function sendPageUiMessage(tabId: number, msg: unknown): Promise<void> {
  return new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(tabId, msg as any, () => {
        // 无监听/受限页面会抛 lastError：这里静默即可。
        resolve();
      });
    } catch {
      resolve();
    }
  });
}

/**
 * 生成一个相对安全的文件名：
 * - host + pathname，便于在下载目录里分辨来源
 * - 追加 ISO 时间戳，避免覆盖
 */
function filenameFromUrl(url: string) {
  try {
    const u = new URL(url);
    const host = u.host.replaceAll(":", "_");
    const path = u.pathname.replaceAll("/", "_").replace(/^_+/, "");
    const ts = new Date().toISOString().replaceAll(":", "").replaceAll(".", "");
    return `${host}${path ? "__" + path : ""}__${ts}.omniclone`;
  } catch {
    return `omniclone__${Date.now()}`;
  }
}

/** 生成 exportId（用于跨 SW/Offscreen 协作 & 下载清理）。 */
function randomId() {
  try {
    return crypto.randomUUID();
  } catch {
    return `oc_${Date.now()}_${Math.random().toString(16).slice(2)}`;
  }
}

/** Promise 化 `chrome.scripting.executeScript` 返回的单值结果。 */
async function evalInTab<T>(tabId: number, fn: () => T | Promise<T>): Promise<T> {
  const [inj] = await chrome.scripting.executeScript({
    target: { tabId },
    func: fn,
  });
  return inj?.result as T;
}

/**
 * 确保 Offscreen Document 已创建。
 *
 * 背景：MV3 Service Worker 没有 DOM，因此没有 `URL.createObjectURL`。
 * 解决：由 offscreen（扩展隐藏页面）创建 blob URL，再交给 SW 触发下载。
 */
async function ensureOffscreenDocument() {
  if (!chrome.offscreen?.createDocument) throw new Error("当前浏览器不支持 offscreen document");
  const has = await chrome.offscreen.hasDocument();
  if (has) return;
  await chrome.offscreen.createDocument({
    url: "src/offscreen/offscreen.html",
    // @types/chrome 版本可能滞后：Chromium 实际支持 BLOBS
    reasons: ["BLOBS"] as unknown as chrome.offscreen.Reason[],
    justification: "需要在可用 DOM 的环境中生成 blob URL 以下载大文件",
  });
}

/** sendMessage 的简单重试：解决 offscreen 刚创建的竞态。 */
async function sendMessageRetry<T extends object>(msg: T, retries = 3) {
  let lastErr: unknown;
  for (let i = 0; i < retries; i += 1) {
    try {
      return (await chrome.runtime.sendMessage(msg)) as any;
    } catch (e) {
      lastErr = e;
      await sleep(120 * (i + 1));
    }
  }
  throw (lastErr as Error) || new Error("sendMessage 失败");
}

/** Promise 化 downloads.download（并做 lastError 处理）。 */
async function downloadsDownload({ url, filename, saveAs }: { url: string; filename: string; saveAs?: boolean }) {
  return await new Promise<number>((resolve, reject) => {
    chrome.downloads.download({ url, filename, saveAs: saveAs !== false }, (id) => {
      const err = chrome.runtime.lastError;
      if (err) return reject(new Error(err.message));
      if (!id) return reject(new Error("downloads.download 返回空 id"));
      resolve(id);
    });
  });
}

/** 清理任务：移除 Map + 清除超时，避免内存泄漏。 */
function cleanupJob(exportId: string) {
  const job = jobsByExportId.get(exportId);
  if (!job) return;
  try {
    clearTimeout(job.timeoutId);
  } catch {}
  jobsByExportId.delete(exportId);
  // pendingExportIdByTabId 可能已被领取，也可能仍残留（注入失败/页面没响应）
  if (pendingExportIdByTabId.get(job.tabId) === exportId) {
    pendingExportIdByTabId.delete(job.tabId);
  }
  if (activeExportIdByTabId.get(job.tabId) === exportId) {
    activeExportIdByTabId.delete(job.tabId);
  }
}

/** 把 chunksByIndex 组装成有序数组；缺块则抛错。 */
function buildOrderedChunks(
  exportId: string,
  chunksByIndex: Map<number, string>,
  expectedChunks: number,
): string[] {
  const out = new Array<string>(expectedChunks);
  for (let i = 0; i < expectedChunks; i += 1) {
    const chunk = chunksByIndex.get(i);
    if (chunk == null) throw new Error(`导出分块缺失：exportId=${exportId} index=${i}`);
    out[i] = chunk;
  }
  return out;
}

/**
 * 处理来自 content script 的 Port 连接。
 *
 * 说明：
 * - content script 会先发 `OC_SF_REQ` 领取任务
 * - SW 回 `OC_SF_JOB`（或 `OC_SF_NO_JOB`）
 * - 然后 content script 回传 meta/chunks/done
 */
export function handleSingleFilePort(port: chrome.runtime.Port) {
  if (!port || port.name !== SINGLEFILE_PORT_NAME) return;

  const tabId = port.sender?.tab?.id;

  port.onMessage.addListener((raw: MsgFromContent) => {
    if (!raw || typeof raw !== "object" || !("type" in raw)) return;

    if (raw.type === "OC_SF_REQ") {
      if (tabId == null) {
        port.postMessage({ type: "OC_SF_NO_JOB" } satisfies MsgToContent);
        return;
      }

      const exportId = pendingExportIdByTabId.get(tabId);
      if (!exportId) {
        port.postMessage({ type: "OC_SF_NO_JOB" } satisfies MsgToContent);
        return;
      }

      const job = jobsByExportId.get(exportId);
      if (!job) {
        pendingExportIdByTabId.delete(tabId);
        port.postMessage({ type: "OC_SF_NO_JOB" } satisfies MsgToContent);
        return;
      }

      // 标记“已被领取”：避免同一 tab 被重复注入时抢到旧任务。
      pendingExportIdByTabId.delete(tabId);
      port.postMessage({ type: "OC_SF_JOB", exportId, options: job.options } satisfies MsgToContent);
      return;
    }

    if (raw.type === "OC_SF_META") {
      const exportId = String(raw.exportId || "");
      if (!exportId) return;
      const job = jobsByExportId.get(exportId);
      if (!job) return;
      job.meta.suggestedFilename = raw.filename ? String(raw.filename) : job.meta.suggestedFilename;
      job.meta.mimeType = raw.mimeType ? String(raw.mimeType) : job.meta.mimeType;
      return;
    }

    if (raw.type === "OC_SF_CHUNK_TEXT") {
      const exportId = String(raw.exportId || "");
      if (!exportId) return;
      const job = jobsByExportId.get(exportId);
      if (!job) return;
      const idx = Number(raw.index);
      if (!Number.isFinite(idx) || idx < 0) return;
      job.chunksByIndex.set(idx, String(raw.data ?? ""));
      return;
    }

    if (raw.type === "OC_SF_DONE") {
      const exportId = String(raw.exportId || "");
      if (!exportId) return;
      const job = jobsByExportId.get(exportId);
      if (!job) return;

      const expected = Number(raw.chunks);
      if (!Number.isFinite(expected) || expected <= 0) {
        job.reject(new Error("导出完成信号不合法（chunks 为空）"));
        cleanupJob(exportId);
        return;
      }

      try {
        const orderedChunks = buildOrderedChunks(exportId, job.chunksByIndex, expected);
        job.resolve({
          exportId,
          chunks: orderedChunks,
          bytes: Number(raw.bytes || 0) || 0,
          suggestedFilename: job.meta.suggestedFilename,
          mimeType: job.meta.mimeType,
        });
      } catch (e) {
        job.reject(e as Error);
      } finally {
        cleanupJob(exportId);
      }
      return;
    }

    if (raw.type === "OC_SF_FAIL") {
      const exportId = raw.exportId ? String(raw.exportId) : tabId != null ? pendingExportIdByTabId.get(tabId) : undefined;
      const errMsg = String(raw.error || "SingleFile 执行失败");
      if (!exportId) return;
      const job = jobsByExportId.get(exportId);
      if (!job) return;
      job.reject(new Error(errMsg));
      cleanupJob(exportId);
      return;
    }
  });
}

/**
 * 下载完成后回收 blob URL（避免内存泄漏）。
 *
 * 说明：
 * - downloads 事件可能发生在导出函数返回之后，所以用全局 listener
 * - SW 可能被回收导致内存 Map 丢失，因此同时写一份到 storage.session 做兜底
 */
async function tryCleanupAfterDownload(downloadId: number, state: "complete" | "interrupted") {
  if (!downloadId) return;
  if (state !== "complete" && state !== "interrupted") return;

  let exportId = cleanupByDownloadId.get(downloadId);
  if (!exportId) {
    try {
      const key = `oc_dl_${downloadId}`;
      const got = await chrome.storage.session.get(key);
      exportId = (got as any)?.[key] as string | undefined;
    } catch {
      // ignore
    }
  }
  if (!exportId) return;

  cleanupByDownloadId.delete(downloadId);
  try {
    await chrome.storage.session.remove(`oc_dl_${downloadId}`);
  } catch {
    // ignore
  }

  try {
    await ensureOffscreenDocument();
    await sendMessageRetry({ type: "OC_OFFSCREEN_REVOKE_BLOB_URL", exportId } satisfies MsgOffscreenRevokeBlobUrl);
  } catch {
    // ignore
  }
}

if (chrome.downloads?.onChanged?.addListener) {
  chrome.downloads.onChanged.addListener((delta) => {
    const id = delta?.id;
    const st = delta?.state?.current;
    if (!id || (st !== "complete" && st !== "interrupted")) return;
    tryCleanupAfterDownload(id, st).catch(() => {});
  });
}

/**
 * 导出单文件 HTML（SingleFile）。
 *
 * 流程：
 * 1) 在目标 tab 注入 `src/content/singlefile.js`
 * 2) content script 运行 SingleFile 并分块回传 HTML
 * 3) SW 组装 Blob -> 写入 IDB
 * 4) Offscreen 创建 blob URL -> SW 触发 downloads.download
 */
export async function exportSingleHtml({ tabId, options }: { tabId: number; options: ExportOptions }): Promise<ExportResult> {
  if (!tabId) throw new Error("tabId 缺失");

  const pageUrl = await evalInTab<string>(tabId, () => String(location.href));
  if (!pageUrl) throw new Error("无法获取页面 URL（可能是受限页面）");

  // 单 tab 互斥：避免用户连点造成“两个导出任务互相抢 Port”。
  if (activeExportIdByTabId.has(tabId)) {
    throw new Error("当前标签页正在导出，请稍候");
  }

  const exportId = randomId();
  const jobTimeoutMs = options.mode === "interactive" ? 20 * 60_000 : 10 * 60_000;

  try {
    const jobResult = await new Promise<SingleFileJobResult>((resolve, reject) => {
      const timeoutId = globalThis.setTimeout(() => {
        reject(new Error("导出超时：页面过大或长时间无响应"));
        cleanupJob(exportId);
      }, jobTimeoutMs);

      const job: SingleFileJobState = {
        tabId,
        exportId,
        options,
        createdAt: Date.now(),
        meta: {},
        chunksByIndex: new Map(),
        timeoutId,
        resolve,
        reject,
      };

      pendingExportIdByTabId.set(tabId, exportId);
      activeExportIdByTabId.set(tabId, exportId);
      jobsByExportId.set(exportId, job);

      // 注入脚本：脚本会自行 connect -> OC_SF_REQ -> 领取任务并执行。
      chrome.scripting
        .executeScript({
          target: { tabId },
          files: ["src/content/singlefile.js"],
        })
        .catch((e) => {
          reject(new Error(`注入 SingleFile 脚本失败：${String((e as Error)?.message ?? e)}`));
          cleanupJob(exportId);
        });
    });

    await sendPageUiMessage(tabId, {
      type: "OC_PAGE_EXPORT_PHASE",
      exportId,
      phase: "assembling",
      message: "捕获完成，正在生成下载文件…",
    });

    const baseName = filenameFromUrl(pageUrl);
    const filename = `${baseName}.html`;
    const outBlob = new Blob(jobResult.chunks, { type: jobResult.mimeType || "text/html" });

    // 写入 IDB，让 Offscreen 创建 blob URL（避免 SW 里没有 URL.createObjectURL）。
    await putExportRecord({ id: exportId, createdAt: Date.now(), filename, blob: outBlob });

    let outBytes = 0;
    try {
      await sendPageUiMessage(tabId, { type: "OC_PAGE_EXPORT_PHASE", exportId, phase: "offscreen", message: "准备下载…（生成临时 URL）" });
      await ensureOffscreenDocument();
      const created = await sendMessageRetry({
        type: "OC_OFFSCREEN_CREATE_BLOB_URL",
        exportId,
        options,
      } satisfies MsgOffscreenCreateBlobUrl);
      ensureOk(created);

      const blobUrl = (created as any).blobUrl as string | undefined;
      if (!blobUrl) throw new Error("offscreen 未返回 blobUrl");
      outBytes = Number((created as any).bytes || 0) || 0;

      await sendPageUiMessage(tabId, { type: "OC_PAGE_EXPORT_PHASE", exportId, phase: "download", message: "即将打开保存对话框…" });
      const downloadId = await downloadsDownload({ url: blobUrl, filename, saveAs: true });
      cleanupByDownloadId.set(downloadId, exportId);
      try {
        await chrome.storage.session.set({ [`oc_dl_${downloadId}`]: exportId });
      } catch {
        // ignore
      }

      await sendPageUiMessage(tabId, { type: "OC_PAGE_EXPORT_SUCCESS", exportId, filename, bytes: outBytes || outBlob.size || jobResult.bytes || 0 });
    } catch (e) {
      await sendPageUiMessage(tabId, { type: "OC_PAGE_EXPORT_ERROR", exportId, error: String((e as Error)?.message ?? e) });
      // 出错则尽力清理（避免 IDB 残留占空间）
      try {
        await ensureOffscreenDocument();
        await sendMessageRetry({ type: "OC_OFFSCREEN_REVOKE_BLOB_URL", exportId } satisfies MsgOffscreenRevokeBlobUrl);
      } catch {}
      await deleteExportRecord(exportId).catch(() => {});
      throw e;
    }

    // bytes 以 offscreen 返回为准；若取不到则退化为 Blob size（字符串 blob 也能给出大致大小）
    return { filename, bytes: outBytes || outBlob.size || jobResult.bytes || 0 };
  } catch (e) {
    // 捕获阶段出错（注入失败/SingleFile 失败/超时等）：也尽量回传到页面提示。
    await sendPageUiMessage(tabId, { type: "OC_PAGE_EXPORT_ERROR", exportId, error: String((e as Error)?.message ?? e) });
    throw e;
  }
}
