/** External protocols are never executed by Dubprox. Report only the scheme. */
export function externalScheme(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 16384) return;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(value)?.[1]?.toLowerCase();
  if (
    !scheme ||
    scheme.length > 64 ||
    ["http", "https", "about", "data", "blob", "javascript"].includes(scheme)
  )
    return;
  return scheme;
}
// An isolated-world listener prevents ordinary user-activated external links
// from launching applications on the remote host. CDP navigation notifications
// provide a second, best-effort fallback for script-driven navigation.
export const externalLinkGuard = `(() => {
  const handle = (event) => {
    const anchor = event.composedPath().find(node => node instanceof HTMLAnchorElement || node instanceof HTMLAreaElement);
    if (!anchor) return;
    const href = anchor.getAttribute('href') || '';
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(href.trim())?.[1]?.toLowerCase();
    if (!scheme || scheme.length > 64 || ['http','https','about','data','blob','javascript'].includes(scheme)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    globalThis.dubproxExternalNotice(scheme + ':');
  };
  addEventListener('click', handle, true);
  addEventListener('auxclick', handle, true);
})();`;
