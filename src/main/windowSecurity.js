/**
 * Renderer navigation and external-open policy for Electron windows (H-09).
 * In-window navigation stays on the app origin; window.open and shell.openExternal accept https only.
 */

const DEV_RENDERER_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1):4030([/?#]|$)/i;

function isAllowedExternalUrl(url) {
  try {
    const parsed = new URL(String(url || "").trim());
    if (parsed.username || parsed.password) return false;
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function isAllowedRendererUrl(url, { isDev = false } = {}) {
  const candidate = String(url || "").trim();
  if (!candidate) return false;
  if (candidate.startsWith("app:")) return true;
  if (isDev && DEV_RENDERER_ORIGIN.test(candidate)) return true;
  return false;
}

/**
 * Deny navigation away from the renderer origin and never create in-app child windows.
 * Approved https URLs are opened in the system browser instead.
 * @param {import("electron").WebContents} contents
 * @param {{ isDev?: boolean, openExternal?: (url: string) => unknown }} [options]
 */
function attachWebContentsSecurity(contents, options = {}) {
  const { isDev = false, openExternal = null } = options;

  contents.setWindowOpenHandler(({ url }) => {
    if (openExternal && isAllowedExternalUrl(url)) {
      setImmediate(() => {
        try {
          openExternal(url);
        } catch {
          /* ignore */
        }
      });
    }
    return { action: "deny" };
  });

  contents.on("will-navigate", (event, url) => {
    if (!isAllowedRendererUrl(url, { isDev })) event.preventDefault();
  });
}

function attachWindowSecurity(win, options) {
  if (!win || !win.webContents) return;
  attachWebContentsSecurity(win.webContents, options);
}

module.exports = {
  isAllowedExternalUrl,
  isAllowedRendererUrl,
  attachWebContentsSecurity,
  attachWindowSecurity,
};
