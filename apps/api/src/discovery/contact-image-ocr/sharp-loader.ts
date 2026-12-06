/**
 * 懒加载 `sharp`（M2：开关关闭时不触发 libvips 原生模块加载，避免进程启动多占内存与耗时）。
 * 与 `seller-knowledge/seller-document-ai-analyzer.ts` 的动态导入策略一致。
 */
type SharpFn = (typeof import('sharp'))['default'];

let cachedSharpPromise: Promise<SharpFn> | null = null;

export async function loadSharp(): Promise<SharpFn> {
  if (!cachedSharpPromise) {
    cachedSharpPromise = import('sharp').then(
      (mod) => (mod.default ?? mod) as unknown as SharpFn,
    );
  }
  return cachedSharpPromise;
}
