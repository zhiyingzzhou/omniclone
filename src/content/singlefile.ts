import type { ExportOptions } from "../shared/protocol";

import { SingleFile, helper, init, processors } from "single-file-core/single-file.js";

/**
 * 在目标页面里运行的“捕获脚本”（Content Script / Isolated World）。
 *
 * 职责：
 * - 调用 SingleFile 引擎，把当前页面序列化为“单文件 HTML”（资源内联）
 * - 通过 Port 把结果分块回传给 MV3 Service Worker（避免一次性发送超大字符串导致消息失败）
 *
 * 说明：
 * - 这里运行在扩展的隔离世界（ISOLATED world），可以访问 DOM，也可以使用 chrome.runtime 通信
 * - SingleFile 引擎会重新读取并处理页面 DOM，尽量把外链资源转换为 data: 内联
 */

const PORT_NAME = "omniclone_singlefile";

type MsgFromSw = { type: "OC_SF_JOB"; exportId: string; options: ExportOptions } | { type: "OC_SF_NO_JOB" };

type MsgToSw =
  | { type: "OC_SF_REQ" }
  | { type: "OC_SF_META"; exportId: string; filename?: string; mimeType?: string }
  | { type: "OC_SF_CHUNK_TEXT"; exportId: string; index: number; data: string }
  | { type: "OC_SF_DONE"; exportId: string; chunks: number; bytes: number }
  | { type: "OC_SF_FAIL"; exportId?: string; error: string };

/**
 * 防止用户连续点击导致同一页面里并发跑两次 SingleFile（既慢又容易互相干扰）。
 * 这是“页面级”互斥：新一轮导出必须等上一轮结束。
 */
const RUN_FLAG = "__OMNICLONE_SINGLEFILE_RUNNING__";
const PAGE_UI_FLAG = "__OMNICLONE_PAGE_UI__";
const PAGE_UI_LISTENER_FLAG = "__OMNICLONE_PAGE_UI_LISTENER__";
const PAGE_UI_CLASS = "single-file-ui-element";

function isRunning(): boolean {
  return Boolean((globalThis as any)[RUN_FLAG]);
}

function setRunning(v: boolean) {
  (globalThis as any)[RUN_FLAG] = v;
}

type PageUiMsgFromSw =
  | { type: "OC_PAGE_EXPORT_PHASE"; exportId: string; phase: string; message?: string }
  | { type: "OC_PAGE_EXPORT_SUCCESS"; exportId: string; filename: string; bytes?: number }
  | { type: "OC_PAGE_EXPORT_ERROR"; exportId: string; error: string };

type ProgressOverlay = {
  exportId: string;
  setStatus: (s: {
    tone?: "running" | "ok" | "danger";
    title?: string;
    subtitle?: string;
    left?: string;
    right?: string;
    detail?: string;
    progress?: { mode: "indeterminate" | "determinate"; value?: number };
  }) => void;
  close: () => void;
};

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

function stageName(step: number) {
  switch (step) {
    case 0:
      return "解析与清理";
    case 1:
      return "抓取与内联资源";
    case 2:
      return "替换文档引用";
    case 3:
      return "后处理";
    case 4:
      return "收尾";
    default:
      return "处理中";
  }
}

function ensureProgressOverlay(exportId: string, options: ExportOptions): ProgressOverlay {
  const g = globalThis as any;
  const existing = g[PAGE_UI_FLAG] as ProgressOverlay | undefined;
  if (existing && existing.exportId === exportId) return existing;

  // 若上一次浮层还在，先关掉（避免残留占屏幕）。
  try {
    existing?.close();
  } catch {}

  const host = document.createElement("div");
  host.className = `${PAGE_UI_CLASS} omniclone-progress-host`;
  host.setAttribute("data-omniclone", "progress");
  host.style.position = "fixed";
  host.style.top = "14px";
  host.style.right = "14px";
  host.style.width = "320px";
  host.style.maxWidth = "calc(100vw - 28px)";
  host.style.zIndex = "2147483647";
  host.style.pointerEvents = "auto";

  const root = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = `
:host{all:initial;position:fixed;top:14px;right:14px;width:320px;max-width:calc(100vw - 28px);z-index:2147483647;pointer-events:auto}
*{box-sizing:border-box}
.wrap{font:13px/1.4 ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,Helvetica,Arial;color:rgba(28,28,30,.95);pointer-events:none}
.card{background:rgba(255,255,255,.86);border:1px solid rgba(0,0,0,.10);border-radius:14px;box-shadow:0 1px 2px rgba(0,0,0,.06),0 18px 44px rgba(0,0,0,.18);padding:10px 10px}
.hdr{display:flex;align-items:flex-start;justify-content:space-between;gap:10px}
.brand{display:flex;flex-direction:column;gap:2px;min-width:0}
.title{font-weight:750;letter-spacing:.2px}
.subtitle{font-size:12px;color:rgba(60,60,67,.66)}
.close{pointer-events:auto;appearance:none;border:0;background:transparent;color:rgba(60,60,67,.66);padding:4px;border-radius:8px;cursor:pointer;line-height:0}
.close:hover{background:rgba(0,0,0,.06);color:rgba(28,28,30,.95)}
.bar{margin-top:10px;height:8px;border-radius:999px;background:rgba(0,0,0,.08);overflow:hidden}
.fill{height:100%;width:0%;background:#0a84ff;border-radius:999px;transition:width 180ms ease}
.bar.ind .fill{width:36%;animation:ocind 1.05s ease-in-out infinite}
@keyframes ocind{0%{transform:translateX(-120%)}50%{transform:translateX(60%)}100%{transform:translateX(220%)}}
.meta{margin-top:8px;display:flex;align-items:center;justify-content:space-between;gap:10px;font-size:12px;color:rgba(60,60,67,.66)}
.mono{font-variant-numeric:tabular-nums;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,\"Liberation Mono\",\"Courier New\",monospace}
.detail{margin-top:6px;font-size:12px;color:rgba(60,60,67,.66);word-break:break-word}
.tone-ok .fill{background:#2ac769}
.tone-danger .fill{background:#ff453a}
@media (prefers-color-scheme: dark){
  .wrap{color:rgba(255,255,255,.92)}
  .card{background:rgba(21,24,34,.86);border-color:rgba(255,255,255,.14);box-shadow:0 1px 2px rgba(0,0,0,.35),0 18px 44px rgba(0,0,0,.55)}
  .subtitle,.meta,.detail{color:rgba(235,235,245,.62)}
  .bar{background:rgba(255,255,255,.12)}
  .close{color:rgba(235,235,245,.62)}
  .close:hover{background:rgba(255,255,255,.10);color:rgba(255,255,255,.92)}
}
`;
  root.appendChild(style);

  const wrap = document.createElement("div");
  wrap.className = "wrap";
  wrap.innerHTML = `
  <div class="card tone-running">
    <div class="hdr">
      <div class="brand">
        <div class="title">OmniClone 导出中</div>
        <div class="subtitle">准备中…</div>
      </div>
      <button class="close" type="button" aria-label="关闭">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M6 6L18 18M18 6L6 18" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
        </svg>
      </button>
    </div>
    <div class="bar ind"><div class="fill"></div></div>
    <div class="meta">
      <div class="left">模式：${options.mode === "interactive" ? "交互" : "快照"}</div>
      <div class="right mono">0s</div>
    </div>
    <div class="detail"></div>
  </div>
  `.trim();

  root.appendChild(wrap);

  const card = wrap.querySelector(".card") as HTMLDivElement | null;
  const titleEl = wrap.querySelector(".title") as HTMLDivElement | null;
  const subEl = wrap.querySelector(".subtitle") as HTMLDivElement | null;
  const bar = wrap.querySelector(".bar") as HTMLDivElement | null;
  const fill = wrap.querySelector(".fill") as HTMLDivElement | null;
  const left = wrap.querySelector(".left") as HTMLDivElement | null;
  const right = wrap.querySelector(".right") as HTMLDivElement | null;
  const detailEl = wrap.querySelector(".detail") as HTMLDivElement | null;
  const closeBtn = wrap.querySelector(".close") as HTMLButtonElement | null;

  const startedAt = Date.now();
  const tickId = globalThis.setInterval(() => {
    if (!right) return;
    const s = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
    right.textContent = `${s}s`;
  }, 1000);

  const close = () => {
    try {
      clearInterval(tickId);
    } catch {}
    try {
      host.remove();
    } catch {}
    if (g[PAGE_UI_FLAG]?.exportId === exportId) {
      delete g[PAGE_UI_FLAG];
    }
  };

  closeBtn?.addEventListener(
    "click",
    () => {
      close();
    },
    { once: true },
  );

  // 先挂到 DOM，再返回 controller（避免某些站点在未 attach 时测量/渲染异常）。
  try {
    (document.documentElement || document.body || document).appendChild(host);
  } catch {
    try {
      document.body?.appendChild(host);
    } catch {}
  }

  const controller: ProgressOverlay = {
    exportId,
    setStatus: (s) => {
      try {
        if (s.tone && card) {
          card.classList.remove("tone-running", "tone-ok", "tone-danger");
          card.classList.add(`tone-${s.tone}`);
        }
        if (s.title != null && titleEl) titleEl.textContent = s.title;
        if (s.subtitle != null && subEl) subEl.textContent = s.subtitle;
        if (s.left != null && left) left.textContent = s.left;
        if (s.right != null && right) right.textContent = s.right;
        if (s.detail != null && detailEl) detailEl.textContent = s.detail;

        if (s.progress && bar && fill) {
          if (s.progress.mode === "indeterminate") {
            bar.classList.add("ind");
            fill.style.width = "36%";
          } else {
            bar.classList.remove("ind");
            const v = Math.max(0, Math.min(1, Number(s.progress.value ?? 0)));
            fill.style.width = `${(v * 100).toFixed(1)}%`;
          }
        }
      } catch {
        // ignore
      }
    },
    close,
  };

  g[PAGE_UI_FLAG] = controller;
  return controller;
}

function ensurePageUiListener() {
  const g = globalThis as any;
  if (g[PAGE_UI_LISTENER_FLAG]) return;
  g[PAGE_UI_LISTENER_FLAG] = true;

  chrome.runtime.onMessage.addListener((raw: unknown) => {
    const msg = raw as PageUiMsgFromSw;
    if (!msg || typeof msg !== "object" || !("type" in msg)) return;
    if (
      msg.type !== "OC_PAGE_EXPORT_PHASE" &&
      msg.type !== "OC_PAGE_EXPORT_SUCCESS" &&
      msg.type !== "OC_PAGE_EXPORT_ERROR"
    ) {
      return;
    }

    const ui = (globalThis as any)[PAGE_UI_FLAG] as ProgressOverlay | undefined;
    if (!ui) return;
    if (!("exportId" in msg) || String((msg as any).exportId) !== ui.exportId) return;

    if (msg.type === "OC_PAGE_EXPORT_PHASE") {
      const subtitle = msg.message ? String(msg.message) : "处理中…";
      ui.setStatus({ subtitle, progress: { mode: "indeterminate" } });
      return;
    }

    if (msg.type === "OC_PAGE_EXPORT_SUCCESS") {
      const filename = String(msg.filename || "导出文件");
      const bytes = Number(msg.bytes || 0) || 0;
      ui.setStatus({
        tone: "ok",
        title: "OmniClone 导出完成",
        subtitle: "已触发浏览器下载",
        left: bytes ? `大小：${fmtBytes(bytes)}` : undefined,
        detail: filename,
        progress: { mode: "determinate", value: 1 },
      });
      // 给用户一点时间看结果，再自动淡出（可手动关闭）。
      globalThis.setTimeout(() => {
        try {
          ui.close();
        } catch {}
      }, 8000);
      return;
    }

    if (msg.type === "OC_PAGE_EXPORT_ERROR") {
      ui.setStatus({
        tone: "danger",
        title: "OmniClone 导出失败",
        subtitle: "请稍后重试",
        detail: String(msg.error || "未知错误"),
        progress: { mode: "determinate", value: 1 },
      });
    }
  });
}

/** 把字符串切分成较小块，便于通过 Port 传输。 */
function splitToChunks(text: string, chunkChars = 256 * 1024): string[] {
  const s = String(text ?? "");
  if (!s) return [""];
  const out: string[] = [];
  for (let i = 0; i < s.length; i += chunkChars) {
    out.push(s.slice(i, i + chunkChars));
  }
  return out;
}

/** 计算 UTF-8 字节长度（用于 SW/UI 展示与诊断）。 */
function utf8ByteLength(text: string): number {
  try {
    return new TextEncoder().encode(text).byteLength;
  } catch {
    // 极少数环境不支持 TextEncoder：退化为近似
    return text.length;
  }
}

function escapeHtmlAttr(value: string): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function injectIntoHead(html: string, snippet: string, marker: string): string {
  const s = String(html ?? "");
  if (!s) return s;
  if (s.includes(marker)) return s;
  const lower = s.toLowerCase();
  const headIdx = lower.indexOf("<head");
  if (headIdx === -1) return snippet + "\n" + s;
  const gtIdx = s.indexOf(">", headIdx);
  if (gtIdx === -1) return snippet + "\n" + s;
  return s.slice(0, gtIdx + 1) + "\n" + snippet + "\n" + s.slice(gtIdx + 1);
}

function getHostnameFromUrl(url: string): string {
  try {
    return new URL(String(url || "")).hostname;
  } catch {
    return "";
  }
}

function escapeRegExp(s: string): string {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hostMatchesSuffixes(host: string, suffixes: string[]): boolean {
  const h = String(host || "").toLowerCase();
  return suffixes.some((s) => {
    const suf = String(s || "").toLowerCase();
    if (!suf) return false;
    return h === suf || h.endsWith("." + suf);
  });
}

/**
 * 交互模式的“离线净化”：
 * - 目标：尽量保留站点脚本，但移除一些在 file:// / 本地打开时容易触发「黑屏/跳转/风控」的脚本片段。
 * - 目前以你给的两个站点为主做了“很克制”的定点修复：
 *   - v.qq.com：去掉强制跳转到 https://v.qq.com/error.html 的内联脚本
 *   - youku.com：移除 AWSC/baxia/alilog/mmstat/fourier 等风控/埋点脚本（避免离线触发自检）
 */
function sanitizeInteractiveHtml(html: string, baseHref: string): string {
  let out = String(html ?? "");
  if (!out) return out;

  const host = getHostnameFromUrl(baseHref);
  if (!host) return out;

  // v.qq：离线打开会被内联脚本重定向到 error.html
  if (host === "v.qq.com" || host.endsWith(".v.qq.com")) {
    out = out.replace(/<script\b[^>]*>[\s\S]*?v\.qq\.com\/error\.html[\s\S]*?<\/script>/gi, "");
  }

  /**
   * 一类“举一反三”的根因：大型 SPA（尤其视频站）在 file:// 下跑主站 bundle 时，
   * 常见会因为鉴权/接口/风控/协议判断失败导致 hydration 后把根节点清空/隐藏，表现为「闪一下就黑屏/白屏」。
   *
   * 处理策略（交互模式的离线兜底）：
   * - 对一些高风险站点：直接移除所有带 src 的脚本（通常就是主站 vendors/runtime/app 入口）
   * - 保留静态 DOM + CSS（SingleFile 已捕获），让导出的 HTML 至少“可打开可浏览”
   *
   * 说明：这不会影响你把文件放到本地 HTTP 服务（http://127.0.0.1）后再尝试恢复交互，
   * 因为这一步只发生在“导出文件内容”层面；若你确实需要离线交互，通常已经超出单 HTML 的能力范围（需要录制/回放接口）。
   */
  const stripSrcScriptsForHosts = [
    // 已验证会在 file:// 下清空根节点/黑屏
    "youku.com",
    "v.qq.com",
    // 常见同类站点（SPA + 风控/鉴权依赖重），提前做离线兜底
    "iqiyi.com",
    "mgtv.com",
    "bilibili.com",
    "douyin.com",
    "kuaishou.com",
    "ixigua.com",
  ];
  if (hostMatchesSuffixes(host, stripSrcScriptsForHosts)) {
    // 只移除 SingleFile 记录了原始 src 的脚本（data-sf-original-src），避免误伤内联脚本里的 HTML 字符串片段。
    out = out.replace(
      /<script\b(?=[^>]*\bdata-sf-original-src\s*=\s*(?:"[^"]*"|'[^']*'))(?=[^>]*\bsrc\s*=\s*(?:"[^"]*"|'[^']*'))[^>]*>[\s\S]*?<\/script>/gi,
      "",
    );
  }

  // youku：额外移除容易触发风控/黑屏的脚本（即使未来不走“全剥离 src 脚本”也能降低离线自检概率）
  if (host === "www.youku.com" || host.endsWith(".youku.com")) {
    const riskyOriginalSrcSubstrings = [
      "AWSC/",
      "baxia",
      "alilog",
      "log.mmstat.com",
      "fourier.taobao.com",
      "fourier.alibaba.com",
      "scout/probe_cdn",
      "gdtimg.com",
      "kplayer/adreport",
    ];
    const pattern = riskyOriginalSrcSubstrings.map(escapeRegExp).join("|");
    const re = new RegExp(
      `<script\\b[^>]*\\bdata-sf-original-src=\"[^\"]*(?:${pattern})[^\"]*\"[^>]*>[\\s\\S]*?<\\/script>`,
      "gi",
    );
    out = out.replace(re, "");
  }

  return out;
}

function buildAssetLockScriptSnippet(baseHref: string): { snippet: string; marker: string } {
  const marker = 'data-omniclone="asset-lock"';
  const base = String(baseHref || "");
  // 目标：让“交互模式”下已被 SingleFile 内联的静态资源（图片/SVG/字体等）不会被站点脚本又改回远程 URL。
  // 原理：
  // - SingleFile 可选地保留 `data-sf-original-*`（原始 URL）+ 当前属性值（通常是 data:）
  // - 这里在页面最早期扫描这些标记，构建一个“原始 URL -> 内联 data:”的映射（不重复存 data，避免文件体积翻倍）
  // - 再用轻量拦截（setAttribute + MutationObserver）把后续改写回远程的 URL 拉回到 data:
  const script = `
<script ${marker}>
(() => {
  try {
    const OC_BASE = ${JSON.stringify(base)};
    const map = new Map();
    const locked = new WeakMap();
    const isInline = (v) => typeof v === "string" && (v.startsWith("data:") || v.startsWith("blob:"));
    const isHashRef = (v) => typeof v === "string" && v.startsWith("#");
    const toAbs = (u) => {
      try {
        return new URL(String(u || ""), OC_BASE).href;
      } catch {
        return String(u || "");
      }
    };
    const canLock = (el, attr) => {
      const tag = String(el && el.tagName ? el.tagName : "").toUpperCase();
      if (!tag) return false;
      // 避免把脚本/样式/链接本身“冻结”（我们只想锁住静态资源）
      if (tag === "SCRIPT" || tag === "STYLE") return false;
      // 不锁普通链接（避免影响站内跳转/锚点逻辑）
      if ((attr === "href" || attr === "xlink:href") && tag === "A") return false;
      return true;
    };
    const lockAttr = (el, attr, val) => {
      if (!el || !attr || !val) return;
      if (!canLock(el, attr)) return;
      const key = String(attr).toLowerCase();
      let m = locked.get(el);
      if (!m) {
        m = new Map();
        locked.set(el, m);
      }
      m.set(key, String(val));
    };
    const getLocked = (el, attr) => {
      const m = locked.get(el);
      if (!m) return null;
      return m.get(String(attr).toLowerCase()) || null;
    };
    const add = (orig, cur) => {
      if (!orig || !cur) return;
      if (!isInline(cur)) return;
      map.set(toAbs(orig), cur);
      // 也保留原字符串键（有些脚本会直接使用相对路径/原始写法）
      map.set(String(orig), cur);
    };
    const tryAddNextImageAliases = (orig, cur) => {
      if (!orig || !cur || !isInline(cur)) return;
      let abs;
      try {
        abs = toAbs(orig);
      } catch {
        return;
      }
      try {
        const u = new URL(abs);
        if (!u.pathname.includes("/_next/image")) return;
        const inner = u.searchParams.get("url");
        if (!inner) return;
        const canon = u.origin + u.pathname + "?url=" + encodeURIComponent(inner);
        map.set(canon, cur);
        map.set(u.pathname + "?url=" + encodeURIComponent(inner), cur);
        map.set(toAbs(inner), cur);
        map.set(String(inner), cur);
      } catch {
        // ignore
      }
    };

    const collect = () => {
      // 常见：img/src、source/src、video/poster 等
      document.querySelectorAll("[data-sf-original-src]").forEach((el) => {
        const orig = el.getAttribute("data-sf-original-src");
        const cur = el.getAttribute("src");
        add(orig, cur);
        tryAddNextImageAliases(orig, cur);
        if (cur && isInline(cur)) lockAttr(el, "src", cur);
      });
      // srcset：不把每个候选都拆出来（data: 里有逗号），但可以记录“整串映射”
      document.querySelectorAll("[data-sf-original-srcset]").forEach((el) => {
        const orig = el.getAttribute("data-sf-original-srcset");
        const cur = el.getAttribute("srcset");
        if (!orig || !cur) return;
        if (!cur.includes("data:") && !cur.includes("blob:")) return;
        map.set(String(orig), String(cur));
        lockAttr(el, "srcset", String(cur));
      });
      // 常见：link/icon、svg use/image 的 href/xlink:href 等
      document.querySelectorAll("[data-sf-original-href]").forEach((el) => {
        const orig = el.getAttribute("data-sf-original-href");
        const cur = el.getAttribute("href") || el.getAttribute("xlink:href");
        add(orig, cur);
        if (cur && isInline(cur)) lockAttr(el, "href", cur);
      });
      // object/embed 等
      document.querySelectorAll("[data-sf-original-data]").forEach((el) => {
        const orig = el.getAttribute("data-sf-original-data");
        const cur = el.getAttribute("data");
        add(orig, cur);
        if (cur && isInline(cur)) lockAttr(el, "data", cur);
      });
      // video poster（也是图片资源）
      document.querySelectorAll("[data-sf-original-poster]").forEach((el) => {
        const orig = el.getAttribute("data-sf-original-poster");
        const cur = el.getAttribute("poster");
        add(orig, cur);
        if (cur && isInline(cur)) lockAttr(el, "poster", cur);
      });
    };

    const remapUrl = (u) => {
      if (u == null) return u;
      const s = String(u);
      if (!s || isHashRef(s)) return s;
      const keyAbs = toAbs(s);
      const direct = map.get(keyAbs) || map.get(s);
      if (direct) return direct;
      // 兼容 Next.js Image：忽略 w/q/dpl 等变化，只按 url= 参数匹配
      try {
        const uu = new URL(keyAbs);
        if (uu.pathname.includes("/_next/image")) {
          const inner = uu.searchParams.get("url");
          if (inner) {
            const canon = uu.origin + uu.pathname + "?url=" + encodeURIComponent(inner);
            return map.get(canon) || map.get(uu.pathname + "?url=" + encodeURIComponent(inner)) || map.get(toAbs(inner)) || map.get(inner) || s;
          }
        }
      } catch {
        // ignore
      }
      return s;
    };

    // 兜底：把 srcset 里的 URL 逐个 remap（仅针对普通 URL；data: 自身包含逗号不适合拆）
    const remapSrcset = (srcset) => {
      const s = String(srcset || "");
      if (!s || s.includes("data:")) return s;
      const direct = map.get(s);
      if (direct) return direct;
      return s
        .split(",")
        .map((part) => {
          const seg = part.trim();
          if (!seg) return "";
          const pieces = seg.split(/\\s+/);
          const url = pieces.shift();
          if (!url) return "";
          const rest = pieces.join(" ");
          const mapped = remapUrl(url);
          return mapped + (rest ? " " + rest : "");
        })
        .filter(Boolean)
        .join(", ");
    };

    const remapAttrValue = (el, attr, value) => {
      const a = String(attr || "").toLowerCase();
      const v = String(value ?? "");
      if (!v || isHashRef(v)) return v;
      if (a === "srcset") {
        const mapped = remapSrcset(v);
        if (mapped !== v) return mapped;
        if (v.includes("data:") || v.includes("blob:")) return v;
        const lockedVal = getLocked(el, a);
        return lockedVal && (lockedVal.includes("data:") || lockedVal.includes("blob:")) ? lockedVal : v;
      }
      const mapped = remapUrl(v);
      if (mapped !== v) return mapped;
      if (isInline(v)) return v;
      const lockedVal = getLocked(el, a);
      return lockedVal && isInline(lockedVal) ? lockedVal : v;
    };

    const origSetAttr = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (name, value) {
      try {
        const n = String(name || "").toLowerCase();
        if ((n === "src" || n === "href" || n === "xlink:href" || n === "data" || n === "poster") && typeof value === "string") {
          // 如果旧值是内联资源，而新值想改成远程，则先锁住旧值
          try {
            const prev = this.getAttribute ? this.getAttribute(name) : null;
            if (prev && isInline(prev) && !isInline(value) && !isHashRef(value)) {
              lockAttr(this, n, prev);
              // 同步建立“原始URL -> 内联”映射，帮助后续新节点复用
              const orig = this.getAttribute ? this.getAttribute("data-sf-original-" + n) : null;
              if (orig) {
                add(orig, prev);
                tryAddNextImageAliases(orig, prev);
              }
            }
          } catch {
            // ignore
          }
          return origSetAttr.call(this, name, remapAttrValue(this, n, value));
        }
        if (n === "srcset" && typeof value === "string") {
          try {
            const prev = this.getAttribute ? this.getAttribute("srcset") : null;
            if (prev && (prev.includes("data:") || prev.includes("blob:")) && !value.includes("data:") && !value.includes("blob:")) {
              lockAttr(this, "srcset", prev);
            }
          } catch {
            // ignore
          }
          return origSetAttr.call(this, name, remapAttrValue(this, "srcset", value));
        }
      } catch {
        // ignore
      }
      return origSetAttr.call(this, name, value);
    };

    const origSetAttrNS = Element.prototype.setAttributeNS;
    if (typeof origSetAttrNS === "function") {
      Element.prototype.setAttributeNS = function (ns, name, value) {
        try {
          const n = String(name || "").toLowerCase();
          if ((n === "src" || n === "href" || n === "xlink:href" || n === "data" || n === "poster") && typeof value === "string") {
            const prev = this.getAttribute ? this.getAttribute(name) : null;
            if (prev && isInline(prev) && !isInline(value) && !isHashRef(value)) {
              lockAttr(this, n, prev);
              const orig = this.getAttribute ? this.getAttribute("data-sf-original-" + n) : null;
              if (orig) {
                add(orig, prev);
                tryAddNextImageAliases(orig, prev);
              }
            }
            return origSetAttrNS.call(this, ns, name, remapAttrValue(this, n, value));
          }
          if (n === "srcset" && typeof value === "string") {
            const prev = this.getAttribute ? this.getAttribute("srcset") : null;
            if (prev && (prev.includes("data:") || prev.includes("blob:")) && !value.includes("data:") && !value.includes("blob:")) {
              lockAttr(this, "srcset", prev);
            }
            return origSetAttrNS.call(this, ns, name, remapAttrValue(this, "srcset", value));
          }
        } catch {
          // ignore
        }
        return origSetAttrNS.call(this, ns, name, value);
      };
    }

    // 兜底：拦不住的属性写入（例如某些原生 setter）用观察者纠正
    const mo = new MutationObserver((muts) => {
      for (const m of muts) {
        if (m.type !== "attributes") continue;
        const attr = String(m.attributeName || "").toLowerCase();
        if (attr !== "src" && attr !== "href" && attr !== "xlink:href" && attr !== "data" && attr !== "srcset" && attr !== "poster") continue;
        const el = m.target;
        if (!(el instanceof Element)) continue;
        const raw = el.getAttribute(m.attributeName || "");
        if (raw == null) continue;
        // 如果从“内联资源”被改成“远程资源”，锁住 oldValue 并立即回滚
        try {
          const oldVal = m.oldValue;
          if (typeof oldVal === "string" && oldVal && isInline(oldVal) && !isInline(raw) && !isHashRef(raw)) {
            lockAttr(el, attr, oldVal);
            const orig = el.getAttribute("data-sf-original-" + attr);
            if (orig) {
              add(orig, oldVal);
              tryAddNextImageAliases(orig, oldVal);
            }
          }
        } catch {
          // ignore
        }
        const next = remapAttrValue(el, attr, raw);
        if (next !== raw) {
          try {
            origSetAttr.call(el, m.attributeName || "", next);
          } catch {
            // ignore
          }
        }
      }
    });
    mo.observe(document.documentElement, {
      subtree: true,
      attributes: true,
      attributeOldValue: true,
      attributeFilter: ["src", "href", "xlink:href", "data", "poster", "srcset"],
    });

    // 只要 DOM 解析完，补一次扫描，把“原始 URL -> 内联资源”的 map 填满（也便于后续新节点复用）
    const refresh = () => {
      try {
        collect();
      } catch {
        // ignore
      }
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", refresh, { once: true });
    } else {
      refresh();
    }
    globalThis.addEventListener("load", refresh, { once: true });

    // 进一步拦截 React/Next 等常用的“属性 property 写入”，避免先发起远程请求再被回滚
    const patchProp = (proto, prop, attr) => {
      try {
        if (!proto) return;
        let curProto = proto;
        let desc;
        while (curProto && !desc) {
          desc = Object.getOwnPropertyDescriptor(curProto, prop);
          curProto = Object.getPrototypeOf(curProto);
        }
        if (!desc || typeof desc.set !== "function" || typeof desc.get !== "function") return;
        Object.defineProperty(proto, prop, {
          configurable: true,
          enumerable: desc.enumerable,
          get: desc.get,
          set: function (v) {
            try {
              const next = String(v ?? "");
              const prev = this && this.getAttribute ? this.getAttribute(attr) : null;
              if (prev && isInline(prev) && !isInline(next) && !isHashRef(next)) {
                lockAttr(this, attr, prev);
                const orig = this.getAttribute ? this.getAttribute("data-sf-original-" + attr) : null;
                if (orig) {
                  add(orig, prev);
                  tryAddNextImageAliases(orig, prev);
                }
              }
              return desc.set.call(this, remapAttrValue(this, attr, next));
            } catch {
              return desc.set.call(this, v);
            }
          },
        });
      } catch {
        // ignore
      }
    };
    patchProp(globalThis.HTMLImageElement && globalThis.HTMLImageElement.prototype, "src", "src");
    patchProp(globalThis.HTMLImageElement && globalThis.HTMLImageElement.prototype, "srcset", "srcset");
    patchProp(globalThis.HTMLSourceElement && globalThis.HTMLSourceElement.prototype, "src", "src");
    patchProp(globalThis.HTMLSourceElement && globalThis.HTMLSourceElement.prototype, "srcset", "srcset");
    patchProp(globalThis.HTMLVideoElement && globalThis.HTMLVideoElement.prototype, "poster", "poster");
  } catch {
    // ignore
  }
})();
</script>
`.trim();

  return { snippet: script, marker };
}

/**
 * SingleFile 的“页面处理”封装：
 * - 复刻 `single-file-core/single-file.js#getPageData` 的初始化流程
 */
async function runSingleFileProcessor(sfOptions: Record<string, any>) {
  const doc = globalThis.document;
  const win = globalThis as any;

  const frames = (processors as any)?.frameTree;
  let framesSessionId: string | undefined;

  init();
  if (doc && win) {
    (helper as any).initDoc(doc);

    const preInitializationPromises: Array<Promise<any>> = [];
    if (!sfOptions.saveRawPage) {
      let lazyLoadPromise: Promise<any> | undefined;
      if (sfOptions.loadDeferredImages) {
        lazyLoadPromise = (processors as any).lazy.process(sfOptions);
        if (sfOptions.loadDeferredImagesBeforeFrames) {
          await lazyLoadPromise;
        }
      }

      if (!sfOptions.removeFrames && frames && (globalThis as any).frames) {
        let frameTreePromise: Promise<any>;
        if (sfOptions.loadDeferredImages) {
          frameTreePromise = new Promise((resolve) =>
            globalThis.setTimeout(
              () => resolve(frames.getAsync(sfOptions)),
              sfOptions.loadDeferredImagesBeforeFrames || !sfOptions.loadDeferredImages ? 0 : sfOptions.loadDeferredImagesMaxIdleTime,
            ),
          );
        } else {
          frameTreePromise = frames.getAsync(sfOptions);
        }

        if (sfOptions.loadDeferredImagesBeforeFrames) {
          sfOptions.frames = await frameTreePromise;
        } else {
          preInitializationPromises.push(frameTreePromise);
        }
      }

      if (sfOptions.loadDeferredImages && !sfOptions.loadDeferredImagesBeforeFrames && lazyLoadPromise) {
        preInitializationPromises.push(lazyLoadPromise);
      }
    }

    if (!sfOptions.loadDeferredImagesBeforeFrames) {
      [sfOptions.frames] = await Promise.all(preInitializationPromises);
    }

    framesSessionId = sfOptions.frames?.sessionId;
  }

  sfOptions.doc = doc;
  sfOptions.win = win;
  sfOptions.insertCanonicalLink = true;

  const externalOnProgress = sfOptions.onprogress;
  sfOptions.onprogress = async (event: any) => {
    if (event?.type === event?.RESOURCES_INITIALIZED && doc && win && sfOptions.loadDeferredImages) {
      (processors as any).lazy.resetZoomLevel(sfOptions);
    }
    if (externalOnProgress) await externalOnProgress(event);
  };

  const processor = new (SingleFile as any)(sfOptions);
  await processor.run();
  if (framesSessionId) {
    frames.cleanup(framesSessionId);
  }
  return await processor.getPageData();
}

async function runSingleFile(exportId: string, options: ExportOptions, port: chrome.runtime.Port): Promise<void> {
  ensurePageUiListener();
  const ui = ensureProgressOverlay(exportId, options);
  ui.setStatus({ subtitle: "初始化导出任务…", progress: { mode: "indeterminate" } });

  let maxResources = 0;
  let loadedResources = 0;
  let lastUiAt = 0;
  let lastStage = "";
  const bumpResourceUi = (force?: boolean) => {
    const now = Date.now();
    if (!force && now - lastUiAt < 120) return;
    lastUiAt = now;
    const left = maxResources > 0 ? `资源：${loadedResources}/${maxResources}` : `资源：${loadedResources}/?`;
    const value = maxResources > 0 ? Math.max(0, Math.min(1, loadedResources / maxResources)) : undefined;
    ui.setStatus({
      subtitle: lastStage || "抓取资源中…",
      left,
      progress: maxResources > 0 ? { mode: "determinate", value } : { mode: "indeterminate" },
    });
  };

  /**
   * SingleFile 选项非常多，这里只保留“最关键且可解释”的少量开关，避免变成配置屎山。
   *
   * 模式定义（由 Popup 选择）：
   * - snapshot：导出单文件 HTML；阻止脚本；更稳
   * - interactive：导出单文件 HTML；尽量保留脚本与资源内联；交互更接近原站
   */
  const interactive = options.mode === "interactive";
  const blockScripts = !interactive;

  const sfOptions: Record<string, any> = {
    url: String(location.href),
    /**
     * 是否插入 Meta CSP：
     * - snapshot：开启（更像“离线快照”，避免打开后又去拉外链导致缺图/报错）
     * - interactive：关闭（保留脚本时，CSP 很容易误伤 worker/eval/外链脚本）
     */
    insertMetaCSP: !interactive,
    /** 是否阻止脚本。 */
    blockScripts,
    /**
     * 保留原始 URL 标记（data-sf-original-*）：
     * - 交互模式下用于“资源锁定脚本”做映射，避免图片/SVG 被站点脚本改回远程 URL
     * - 快照模式下不需要，避免输出变脏
     */
    saveOriginalURLs: interactive,
    /**
     * 触发延迟图片/懒加载：
     * - 这是 SingleFile 的强项，比我们手写滚动更稳
     */
    loadDeferredImages: options.preloadLazy,
    // 不压缩：方便你调试与让 AI 更容易读懂（你明确要求“导出 HTML 要让 AI 能看懂照抄”）
    compressHTML: false,
    compressCSS: false,
    // 尽量保留 frame（如果站点大量依赖 iframe，移除会更像“缺块”）
    removeFrames: false,
    // 也可以把保存注释关掉，但保留它便于诊断来源
    insertSingleFileComment: true,
    onprogress: (event: any) => {
      try {
        if (!event || typeof event !== "object") return;
        const t = String(event.type || "");
        if (t === event.PAGE_LOADING) {
          lastStage = "读取页面…";
          bumpResourceUi(true);
          return;
        }
        if (t === event.PAGE_LOADED) {
          lastStage = "页面已载入，准备处理…";
          bumpResourceUi(true);
          return;
        }
        if (t === event.RESOURCES_INITIALIZING) {
          lastStage = "初始化资源队列…";
          bumpResourceUi(true);
          return;
        }
        if (t === event.RESOURCES_INITIALIZED) {
          maxResources = Number(event?.detail?.max || 0) || 0;
          loadedResources = 0;
          lastStage = "开始抓取资源…";
          bumpResourceUi(true);
          return;
        }
        if (t === event.RESOURCE_LOADED) {
          loadedResources += 1;
          bumpResourceUi();
          return;
        }
        if (t === event.STAGE_STARTED) {
          const step = Number(event?.detail?.step);
          if (Number.isFinite(step)) lastStage = stageName(step);
          bumpResourceUi(true);
          return;
        }
        if (t === event.PAGE_ENDED) {
          lastStage = "资源抓取完成，正在生成 HTML…";
          bumpResourceUi(true);
        }
      } catch {
        // ignore
      }
    },
  };

  const pageData = await runSingleFileProcessor(sfOptions);
  let html = String((pageData as any)?.content ?? "");
  const filename = String((pageData as any)?.filename ?? "");
  const mimeType = "text/html";

  let baseHref = "";
  if (interactive) {
    try {
      const u = new URL(String(location.href));
      u.hash = "";
      baseHref = u.toString();
    } catch {
      baseHref = String(location.href || "");
    }
  }

  // 交互模式：注入“静态资源锁定脚本”
  // - 目的：页面脚本重新渲染（如 React/Next.js hydration）时，避免把已内联的图片/SVG 等又改回远程 URL
  // - 该脚本不重复保存 data:，只利用 SingleFile 输出里的 data-sf-original-* 现场建映射，避免文件体积翻倍
  if (interactive) {
    const { snippet, marker } = buildAssetLockScriptSnippet(baseHref || String(location.href || ""));
    html = injectIntoHead(html, snippet, marker);
  }

  // 交互模式下：Next.js/webpack 等会在运行时按 `/_next/...` 动态加载 chunk。
  // 若直接双击打开（file://），这些 URL 会被解析成 `file:///_next/...` 导致 404/ChunkLoadError。
  // 注入 <base> 让绝对路径回到“原站 URL”，缺失 chunk 会尽量从原站拉取（需要联网）。
  if (interactive) {
    const marker = "data-omniclone=\"base\"";
    const snippet = `<base href="${escapeHtmlAttr(baseHref)}" ${marker} />`;
    html = injectIntoHead(html, snippet, marker);
  }

  // 交互模式：对部分站点做“离线净化”，移除会导致黑屏/跳转的风控脚本
  if (interactive) {
    html = sanitizeInteractiveHtml(html, baseHref || String(location.href || ""));
  }

  // 先发 meta：让 SW 知道文件名/类型（即使后续 chunk 失败也更好定位问题）
  ui.setStatus({ subtitle: "生成 HTML 完成，正在传输到扩展…", progress: { mode: "indeterminate" } });
  port.postMessage({ type: "OC_SF_META", exportId, filename, mimeType } satisfies MsgToSw);

  const chunks = splitToChunks(html);
  const totalChunks = chunks.length;
  for (let i = 0; i < chunks.length; i += 1) {
    port.postMessage({ type: "OC_SF_CHUNK_TEXT", exportId, index: i, data: chunks[i]! } satisfies MsgToSw);
    // 传输进度：避免每个 chunk 都刷 UI（大页面会很频繁）
    if (i === 0 || i === totalChunks - 1 || i % 6 === 0) {
      ui.setStatus({
        subtitle: "正在传输数据…",
        left: `分块：${Math.min(i + 1, totalChunks)}/${totalChunks}`,
        progress: { mode: "determinate", value: totalChunks > 0 ? (i + 1) / totalChunks : 0 },
      });
    }
  }
  port.postMessage({ type: "OC_SF_DONE", exportId, chunks: chunks.length, bytes: utf8ByteLength(html) } satisfies MsgToSw);

  ui.setStatus({ subtitle: "已捕获页面，正在准备下载…", progress: { mode: "indeterminate" } });
}

/**
 * 入口：连接 SW，领取任务，然后执行 SingleFile。
 *
 * 注意：
 * - 这个脚本可能被 `chrome.scripting.executeScript({ files })` 多次注入
 * - 因此必须做到“无任务就退出 / 有任务就只跑一次”
 */
function main() {
  ensurePageUiListener();
  const port = chrome.runtime.connect({ name: PORT_NAME });

  port.onMessage.addListener((msg: MsgFromSw) => {
    if (!msg || typeof msg !== "object" || !("type" in msg)) return;

    if (msg.type === "OC_SF_NO_JOB") {
      try {
        port.disconnect();
      } catch {}
      return;
    }

    if (msg.type !== "OC_SF_JOB") return;

    const { exportId, options } = msg;
    if (!exportId) {
      port.postMessage({ type: "OC_SF_FAIL", error: "exportId 缺失" } satisfies MsgToSw);
      try {
        port.disconnect();
      } catch {}
      return;
    }

    // 互斥：避免并发导出
    if (isRunning()) {
      port.postMessage({ type: "OC_SF_FAIL", exportId, error: "当前页面正在导出，请稍候再试" } satisfies MsgToSw);
      try {
        port.disconnect();
      } catch {}
      return;
    }

    setRunning(true);
    const ui = ensureProgressOverlay(exportId, options);
    ui.setStatus({ subtitle: "已开始导出…", progress: { mode: "indeterminate" } });
    runSingleFile(exportId, options, port)
      .catch((e) => {
        try {
          ui.setStatus({
            tone: "danger",
            title: "OmniClone 导出失败",
            subtitle: "捕获阶段出错",
            detail: String((e as Error)?.message ?? e),
            progress: { mode: "determinate", value: 1 },
          });
        } catch {}
        port.postMessage({
          type: "OC_SF_FAIL",
          exportId,
          error: String((e as Error)?.message ?? e),
        } satisfies MsgToSw);
      })
      .finally(() => {
        setRunning(false);
        try {
          port.disconnect();
        } catch {}
      });
  });

  // 发起任务请求
  port.postMessage({ type: "OC_SF_REQ" } satisfies MsgToSw);
}

main();
