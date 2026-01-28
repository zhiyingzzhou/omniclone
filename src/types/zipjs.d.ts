declare module "single-file-core/vendor/zip/zip.js" {
  /**
   * zip.js（SingleFile 内置依赖）没有 TS 类型。
   *
   * 我们只需要最小能力：配置是否启用 WebWorkers。
   */
  export function configure(configuration: { useWebWorkers?: boolean; useCompressionStream?: boolean; maxWorkers?: number }): void;
}

