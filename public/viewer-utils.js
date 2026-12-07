export const engines = {
  duckduckgo: "https://duckduckgo.com/?q=",
  brave: "https://search.brave.com/search?q=",
  google: "https://www.google.com/search?q=",
};
export function destination(raw, engine = "duckduckgo") {
  const text = raw.trim();
  if (!text) return "";
  // Explicit URLs and hostname-looking input always go through server validation.
  if (
    /^[a-z][a-z\d+.-]*:/i.test(text) ||
    /^[^\s/]+\.[^\s/]+(?:\/[^\s]*)?$/i.test(text) ||
    /^localhost(?:\/|$)/i.test(text)
  )
    return text;
  return (engines[engine] ?? engines.duckduckgo) + encodeURIComponent(text);
}
export function qualityFor(preference, connection) {
  if (preference !== "auto")
    return ["economy", "balanced", "sharp"].includes(preference)
      ? preference
      : "balanced";
  if (
    connection?.saveData ||
    ["slow-2g", "2g", "3g"].includes(connection?.effectiveType)
  )
    return "economy";
  return "balanced";
}
export function mapPointer(
  rect,
  bitmapWidth,
  bitmapHeight,
  cssWidth,
  cssHeight,
  x,
  y,
) {
  const scale = Math.min(rect.width / bitmapWidth, rect.height / bitmapHeight);
  const w = bitmapWidth * scale,
    h = bitmapHeight * scale;
  if (!w || !h) return { x: -1, y: -1 };
  return {
    x: ((x - rect.left - (rect.width - w) / 2) / w) * cssWidth,
    y: ((y - rect.top - (rect.height - h) / 2) / h) * cssHeight,
  };
}
