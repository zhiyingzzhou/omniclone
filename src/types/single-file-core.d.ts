declare module "single-file-core/single-file.js" {
  /**
   * single-file-core 没有提供 TypeScript 类型定义。
   *
   * 为了在严格模式下可维护，这里只做“最小声明”：
   * - 让 TS 知道模块存在
   * - 保持调用端类型为 `any`，避免把 SingleFile 的巨大配置项类型化成维护负担
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  export function init(initOptions?: Record<string, any>): void;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  export const processors: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  export const helper: any;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  export class SingleFile {
    constructor(options?: Record<string, any>);
    run(): Promise<void>;
    getPageData(): Promise<any>;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  export function getPageData(options?: Record<string, any>, initOptions?: Record<string, any>, doc?: Document, win?: Window): Promise<any>;
}
