/**
 * IPC sender-frame validation. Privileged handlers only run for the app renderer origin.
 */

const DEV_RENDERER_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1):4030([/?#]|$)/i;

function senderUrl(event) {
  return event?.senderFrame?.url || event?.sender?.getURL?.() || "";
}

function isTrustedSender(event, { isDev = false } = {}) {
  const url = senderUrl(event);
  if (!url) return false;
  if (url.startsWith("app:")) return true;
  if (isDev && DEV_RENDERER_ORIGIN.test(url)) return true;
  return false;
}

function assertTrustedSender(event, options) {
  if (!isTrustedSender(event, options)) {
    throw new Error("Untrusted IPC sender");
  }
}

/**
 * Wrap ipcMain.handle and ipcMain.on so every privileged channel checks the sender frame.
 * Install once, before any handlers are registered.
 * @param {import("electron").IpcMain} ipcMain
 * @param {() => boolean} isDev
 */
function installIpcSenderGuard(ipcMain, isDev) {
  const origHandle = ipcMain.handle.bind(ipcMain);
  const origOn = ipcMain.on.bind(ipcMain);

  ipcMain.handle = (channel, listener) =>
    origHandle(channel, (event, ...args) => {
      assertTrustedSender(event, { isDev: isDev() });
      return listener(event, ...args);
    });

  ipcMain.on = (channel, listener) =>
    origOn(channel, (event, ...args) => {
      if (!isTrustedSender(event, { isDev: isDev() })) {
        if (event && Object.prototype.hasOwnProperty.call(event, "returnValue")) {
          event.returnValue = false;
        }
        return undefined;
      }
      return listener(event, ...args);
    });
}

module.exports = {
  senderUrl,
  isTrustedSender,
  assertTrustedSender,
  installIpcSenderGuard,
};
