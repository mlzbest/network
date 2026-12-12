/**
 * HTTP Range 单区间解析（语音/文件大文件分段下载、断点续传、拖动进度）。
 * 只支持单区间；多区间按 RFC 7233 允许忽略（返回 null 走整文件 200）。
 */

export type RangeSpec =
  | { kind: 'range'; start: number; end: number | null }
  | { kind: 'suffix'; length: number }
  | { kind: 'invalid' };

export function parseRangeHeader(header: string | undefined | null): RangeSpec | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null; // 多区间/未知单位：忽略
  const [, startRaw, endRaw] = m;
  if (startRaw === '' && endRaw === '') return { kind: 'invalid' };
  if (startRaw === '') {
    const length = Number(endRaw);
    return length > 0 ? { kind: 'suffix', length } : { kind: 'invalid' };
  }
  const start = Number(startRaw);
  const end = endRaw === '' ? null : Number(endRaw);
  if (end !== null && end < start) return { kind: 'invalid' };
  return { kind: 'range', start, end };
}

/** 结合总大小解析为闭区间；不可满足返回 null（调用方回 416）。 */
export function resolveRange(
  spec: RangeSpec,
  total: number,
): { start: number; end: number } | null {
  if (spec.kind === 'invalid' || total <= 0) return null;
  if (spec.kind === 'suffix') {
    const start = Math.max(0, total - spec.length);
    return { start, end: total - 1 };
  }
  if (spec.start >= total) return null;
  return { start: spec.start, end: Math.min(spec.end ?? total - 1, total - 1) };
}
