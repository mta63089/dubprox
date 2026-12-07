export type Quality = "economy" | "balanced" | "sharp";
export type DisplayRequest = {
  width?: unknown;
  height?: unknown;
  dpr?: unknown;
  quality?: unknown;
};
export const desktop = { width: 1366, height: 768 };
export const mobileSize = { width: 390, height: 844 };
const MAX_PIXELS = 4_200_000;
function finite(value: unknown, fallback: number) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}
export function normalizeDisplay(request: DisplayRequest = {}, mobile = false) {
  const quality: Quality =
    request.quality === "economy" || request.quality === "sharp"
      ? request.quality
      : "balanced";
  const w = mobile
    ? mobileSize.width
    : Math.max(320, finite(request.width, desktop.width));
  const h = mobile
    ? mobileSize.height
    : Math.max(240, finite(request.height, desktop.height));
  const scale = Math.min(1, 2560 / w, 1600 / h);
  const width = Math.max(1, Math.round(w * scale)),
    height = Math.max(1, Math.round(h * scale));
  const requestedDpr = Math.min(2, Math.max(1, finite(request.dpr, 1)));
  const dpr = Math.max(
    1,
    Math.floor(
      Math.min(
        quality === "economy" ? 1 : requestedDpr,
        Math.sqrt(MAX_PIXELS / (width * height)),
      ) * 100,
    ) / 100,
  );
  return {
    width,
    height,
    dpr,
    quality,
    pixelWidth: Math.floor(width * dpr),
    pixelHeight: Math.floor(height * dpr),
  };
}
export function castOptions(display: ReturnType<typeof normalizeDisplay>) {
  return {
    format: "jpeg",
    quality:
      display.quality === "sharp"
        ? 96
        : display.quality === "economy"
          ? 72
          : 90,
    maxWidth: display.pixelWidth,
    maxHeight: display.pixelHeight,
    everyNthFrame: display.quality === "economy" ? 2 : 1,
  };
}
