export function isCaretOnFirstLine(value: string, pos: number): boolean {
  return !value.slice(0, pos).includes("\n");
}

export function isCaretOnLastLine(value: string, pos: number): boolean {
  return !value.slice(pos).includes("\n");
}

export function caretColumn(value: string, pos: number): number {
  const lastNewline = value.lastIndexOf("\n", pos - 1);
  return pos - (lastNewline + 1);
}

/** Position of `column` on the last line of `value`, clamped to that line's length. */
export function posAtColumnOnLastLine(value: string, column: number): number {
  const lastNewline = value.lastIndexOf("\n");
  const lineStart = lastNewline + 1;
  const lineLength = value.length - lineStart;
  return lineStart + Math.min(column, lineLength);
}

/** Position of `column` on the first line of `value`, clamped to that line's length. */
export function posAtColumnOnFirstLine(value: string, column: number): number {
  const firstNewline = value.indexOf("\n");
  const lineLength = firstNewline === -1 ? value.length : firstNewline;
  return Math.min(column, lineLength);
}

const MIRROR_PROPS = [
  "boxSizing", "width", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
  "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth", "borderStyle",
  "fontFamily", "fontSize", "fontWeight", "fontStyle", "fontVariant", "letterSpacing", "lineHeight",
  "textTransform", "textIndent", "tabSize", "wordSpacing", "direction",
] as const;

/**
 * Measures where `text` wraps when laid out like `ta`'s own content, using an
 * off-screen mirror <div> that copies the textarea's text metrics. A textarea
 * exposes no API for "which wrapped line is the caret on", and a long bullet
 * with no "\n" in it still spans several rows on screen, which newline
 * counting (isCaretOnFirstLine) cannot see. `text` may be another block's
 * source, laid out at this textarea's width — blocks share one width, so that
 * is how it will wrap once focused. Returns the row offset of a caret at `pos`.
 */
function measureWrap<T>(ta: HTMLTextAreaElement, text: string, fn: (topAt: (pos: number) => number) => T): T {
  const cs = getComputedStyle(ta);
  const mirror = document.createElement("div");
  for (const p of MIRROR_PROPS) mirror.style[p as never] = cs[p as never];
  Object.assign(mirror.style, {
    position: "absolute", visibility: "hidden", top: "0", left: "-9999px",
    whiteSpace: "pre-wrap", overflowWrap: "break-word", wordBreak: cs.wordBreak, overflow: "hidden", height: "auto",
  });
  document.body.appendChild(mirror);
  try {
    return fn((pos) => {
      mirror.textContent = text.slice(0, pos);
      const marker = document.createElement("span");
      marker.textContent = "\u200b"; // zero-width: takes the caret's row without adding width
      mirror.appendChild(marker);
      return marker.offsetTop;
    });
  } finally {
    document.body.removeChild(mirror);
  }
}

/** Smallest p in [0, hi] with pred(p) true, given pred is monotone (false…true). */
function firstTrue(hi: number, pred: (p: number) => boolean): number {
  let lo = 0;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (pred(mid)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** [start, end] of the wrapped visual line containing `pos` in `text`. */
function visualLineRange(topAt: (pos: number) => number, text: string, pos: number): [number, number] {
  const top = topAt(pos);
  const start = firstTrue(pos, (p) => topAt(p) === top);
  const end = firstTrue(text.length, (p) => p >= pos && topAt(p) > top);
  const stop = end === text.length && topAt(end) === top ? end : end - 1;
  return [start, Math.max(start, stop)];
}

/** True when the caret is on the first *visual* (wrapped) line of the textarea. */
export function isCaretOnFirstVisualLine(ta: HTMLTextAreaElement, pos: number): boolean {
  if (!isCaretOnFirstLine(ta.value, pos)) return false;
  return measureWrap(ta, ta.value, (topAt) => topAt(pos) === topAt(0));
}

/** True when the caret is on the last *visual* (wrapped) line of the textarea. */
export function isCaretOnLastVisualLine(ta: HTMLTextAreaElement, pos: number): boolean {
  if (!isCaretOnLastLine(ta.value, pos)) return false;
  return measureWrap(ta, ta.value, (topAt) => topAt(pos) === topAt(ta.value.length));
}

/** The caret's offset from the start of its visual (wrapped) line. */
export function visualColumn(ta: HTMLTextAreaElement, pos: number): number {
  return measureWrap(ta, ta.value, (topAt) => pos - visualLineRange(topAt, ta.value, pos)[0]);
}

/**
 * Where the caret lands, in `text`, when arriving from a neighbouring block:
 * `column` characters into its first (or last) visual line, clamped to that
 * line. Measured at `ta`'s width, since blocks share one width.
 */
export function posAtVisualColumn(ta: HTMLTextAreaElement, text: string, column: number, which: "first" | "last"): number {
  return measureWrap(ta, text, (topAt) => {
    const [start, end] = visualLineRange(topAt, text, which === "first" ? 0 : text.length);
    return start + Math.min(column, end - start);
  });
}
