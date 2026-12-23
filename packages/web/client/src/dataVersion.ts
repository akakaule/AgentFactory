/**
 * The board version a list was read at (the `x-board-version` header), remembered beside the parsed
 * data. It is the same change signal the event stream sends, so equal versions mean nothing changed.
 */
const versions = new WeakMap<object, string>();

export function noteDataVersion(data: unknown, version: string | null): void {
  if (version !== null && typeof data === 'object' && data !== null) versions.set(data, version);
}

export function dataVersionOf(data: unknown): string | null {
  return typeof data === 'object' && data !== null ? versions.get(data) ?? null : null;
}
