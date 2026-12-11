// The app's name and version: shown on screen and written into every file the app exports.
export const APP_NAME = "Podcast Studio Lite";
export const APP_VERSION = "1.0.0";

/** an anonymous id for this browser (no name, no address): tells two people's project files apart */
export function deviceId() {
  let id = "";
  try { id = localStorage.getItem("psl.device") || ""; } catch { /* storage off */ }
  if (!/^[0-9A-F]{8}$/.test(id)) {
    id = Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
    try { localStorage.setItem("psl.device", id); } catch { /* storage off */ }
  }
  return id;
}
