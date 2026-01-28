/**
 * OmniClone 的消息协议（Popup <-> Service Worker / Offscreen）。
 *
 * 设计目标：
 * - 类型集中管理，避免 popup / sw / offscreen 各自重复定义（便于维护）
 * - 保持“简单可诊断”：失败时统一返回 `{ ok:false, error }`
 *
 * 注意：
 * - 本版本只提供“基础导出”：一键导出（快照 HTML / 交互 HTML）
 * - 以 SingleFile（single-file-core）为核心，负责资源抓取、重写与打包
 */

export type ExportState = "idle" | "exporting" | "success" | "error";

/** 导出模式：快照（阻止脚本） vs 交互（尽量保留脚本）。 */
export type ExportMode = "snapshot" | "interactive";

/**
 * 导出选项（Popup -> SW）。
 *
 * 说明：
 * - 这些选项会影响 SingleFile 的导出策略（是否阻止脚本、是否触发懒加载资源等）
 * - 选项保持极简，避免做成“配置地狱”（先把可靠性做上去）
 */
export type ExportOptions = {
  /**
   * 导出模式：
   * - snapshot：移除/阻止脚本，更稳（适合“只要样式与内容像”）
   * - interactive：导出单文件 HTML（尽量保留脚本与资源内联，纯前端交互能跑多少取决于站点自身与是否依赖后端/鉴权）
   */
  mode: ExportMode;
  /**
   * 是否在导出前触发懒加载资源：
   * - 典型场景：图片 `loading=lazy` / `data-src` / 进入视口才加载的背景图、字体等
   * - 关闭会更快，但可能导致导出文件里出现缺图/缺字体（data:, 或保留原 URL）
   */
  preloadLazy: boolean;
};

/**
 * 导出状态（给 Popup 展示用）：
 * - exporting：SW 正在生成 HTML/写入 IDB/触发下载
 * - success/error：本次导出结果（不保证 SW 重启后仍可见）
 */
export type ExportStatus = {
  state: ExportState;
  startedAt?: number;
  endedAt?: number;
  filename?: string;
  error?: string;
};

export type StatusResponse = {
  /**
   * 最近一次导出文件体积（字节），用于 UI 展示。
   *
   * 说明：这是 SW 内存态（可能因休眠/重启丢失），导出文件本身才是“权威结果”。
   */
  exportBytes: number;
  /** 最近一次导出状态（导出完成/失败后会更新）。 */
  export?: ExportStatus;
};

export type Ok<T extends object = {}> = { ok: true } & T;
export type Err = { ok: false; error: string };

/** 查询当前 tab 的导出状态（Popup 轮询调用）。 */
export type MsgGetStatus = { type: "OC_GET_STATUS"; tabId: number };
/**
 * 导出单文件（基础版）：
 * - snapshot：输出 `.html`（资源内联/阻止脚本，更稳）
 * - interactive：输出 `.html`（资源内联/保留脚本，尽量还原前端交互）
 */
export type MsgExport = { type: "OC_EXPORT"; tabId: number; options?: Partial<ExportOptions> };

/** Offscreen：为给定 exportId 创建 blob URL（返回给 SW 交给 downloads.download）。 */
export type MsgOffscreenCreateBlobUrl = {
  type: "OC_OFFSCREEN_CREATE_BLOB_URL";
  exportId: string;
  options: ExportOptions;
};
/** Offscreen：回收 blob URL，并清理残留 IDB 记录。 */
export type MsgOffscreenRevokeBlobUrl = { type: "OC_OFFSCREEN_REVOKE_BLOB_URL"; exportId: string };

export type OmniCloneMessage =
  | MsgGetStatus
  | MsgExport
  | MsgOffscreenCreateBlobUrl
  | MsgOffscreenRevokeBlobUrl;
