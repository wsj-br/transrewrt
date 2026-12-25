if (typeof global === "undefined") {
  window.global = window;
}
(function bootTheme() {
  var dark = false;
  try {
    if (window.electronAPI && typeof window.electronAPI.getSystemPrefersDark === "function") {
      dark = window.electronAPI.getSystemPrefersDark();
    } else if (window.matchMedia) {
      dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    }
  } catch {
    /* keep light */
  }
  document.body.className = dark ? "dark" : "light";
})();
