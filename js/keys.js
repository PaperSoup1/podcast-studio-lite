// Keyboard shortcuts: every action has default keys, and anyone can change them (kept in this browser).
import { h } from "./util.js";
import { icon } from "./icons.js";

export const IS_MAC = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform || globalThis.navigator?.userAgent || "");

/** [id, label, group, default keys]; "Mod" = ⌘ on a Mac, Ctrl elsewhere */
export const KEY_ACTIONS = [
  ["play", "Play / pause", "Playback", ["Space", "K"]],
  ["back5", "Back 5 seconds", "Playback", ["J"]],
  ["fwd5", "Forward 5 seconds", "Playback", ["L"]],
  ["stepBack", "Back one frame", "Playback", ["ArrowLeft"]],
  ["stepFwd", "Forward one frame", "Playback", ["ArrowRight"]],
  ["back1", "Back 1 second", "Playback", ["Shift+ArrowLeft"]],
  ["fwd1", "Forward 1 second", "Playback", ["Shift+ArrowRight"]],
  ["backFine", "Back 10 ms", "Playback", ["Alt+ArrowLeft"]],
  ["fwdFine", "Forward 10 ms", "Playback", ["Alt+ArrowRight"]],
  ["prevCut", "Go to the previous cut", "Playback", ["ArrowUp"]],
  ["nextCut", "Go to the next cut", "Playback", ["ArrowDown"]],
  ["playSel", "Play the selection", "Playback", ["P"]],
  ["skipCuts", "Skip cuts on / off", "Playback", ["\\"]],
  ["cut", "Cut the selection", "Editing", ["Backspace", "Delete"]],
  ["restore", "Bring back the selection", "Editing", ["Shift+Backspace", "Shift+Delete"]],
  ["markIn", "Start the selection at the playhead", "Editing", ["I"]],
  ["markOut", "End the selection at the playhead", "Editing", ["O"]],
  ["split", "Split at the playhead", "Editing", ["B"]],
  ["fineTune", "Fine-tune the nearest cut", "Editing", ["R"]],
  ["muteMic", "Mute one mic in the selection", "Editing", ["M"]],
  ["fix", "Fix the spelling of the selected words", "Editing", ["E"]],
  ["note", "Add a note", "Editing", ["N"]],
  ["undo", "Undo", "Editing", ["Mod+Z"]],
  ["redo", "Redo", "Editing", ["Mod+Shift+Z", "Mod+Y"]],
  ["zoomIn", "Zoom in", "View", ["=", "+"]],
  ["zoomOut", "Zoom out", "View", ["-", "_"]],
  ["zoomFit", "Show the whole timeline", "View", ["0"]],
  ["timelineView", "Timeline: show cuts / hide cuts", "View", ["X"]],
  ["follow", "Timeline follows the playhead", "View", ["F"]],
  ["captions", "Captions on / off", "View", ["C"]],
  ["camAuto", "Camera: automatic", "View", ["1"]],
  ["camBoth", "Camera: side by side", "View", ["2"]],
  ["cam1", "Camera: first person", "View", ["3"]],
  ["cam2", "Camera: second person", "View", ["4"]],
  ["cam3", "Camera: third person", "View", ["5"]],
  ["cam4", "Camera: fourth person", "View", ["6"]],
  ["find", "Find in the transcript", "Other", ["Mod+F"]],
  ["export", "Export", "Other", ["Mod+E"]],
  ["save", "Save now", "Other", ["Mod+S"]],
  ["help", "Help", "Other", ["?"]],
  ["escape", "Clear the selection", "Other", ["Escape"]],
].map(([id, label, group, keys]) => ({ id, label, group, keys }));

const NAMED = new Set(["Space", "Backspace", "Delete", "Escape", "Enter", "Tab", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"]);

/** a key event -> "Mod+Shift+Z" style text, or null for a lone modifier */
export function comboOf(e) {
  let k = e.key;
  if (["Shift", "Control", "Alt", "Meta", "CapsLock", "Dead", "Unidentified"].includes(k)) return null;
  if (k === " ") k = "Space";
  const letter = /^[a-z]$/i.test(k);
  const digit = /^[0-9]$/.test(k);
  // Alt changes the character on a Mac (⌥E = ´): use the physical key for letters and digits instead
  if (e.altKey && /^Key[A-Z]$/.test(e.code)) k = e.code.slice(3);
  else if (e.altKey && /^Digit[0-9]$/.test(e.code)) k = e.code.slice(5);
  else if (letter) k = k.toUpperCase();
  const parts = [];
  if (IS_MAC ? e.metaKey : e.ctrlKey) parts.push("Mod");
  if (IS_MAC && e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  // Shift counts for letters, digits and named keys; for symbols it's already in the character ("?" not "Shift+/")
  if (e.shiftKey && (letter || digit || NAMED.has(k) || /^Key|^Digit/.test(e.code) && e.altKey)) parts.push("Shift");
  parts.push(k);
  return parts.join("+");
}

const SYM = IS_MAC
  ? { Mod: "⌘", Ctrl: "⌃", Alt: "⌥", Shift: "⇧", Backspace: "⌫", Delete: "⌦", Escape: "Esc", Enter: "↩", ArrowLeft: "←", ArrowRight: "→", ArrowUp: "↑", ArrowDown: "↓", Space: "Space", Tab: "Tab" }
  : { Mod: "Ctrl", Ctrl: "Ctrl", Alt: "Alt", Shift: "Shift", Backspace: "Backspace", Delete: "Del", Escape: "Esc", Enter: "Enter", ArrowLeft: "←", ArrowRight: "→", ArrowUp: "↑", ArrowDown: "↓", Space: "Space", Tab: "Tab" };

/** "Mod+Shift+Z" -> "⇧⌘Z" (Mac) or "Ctrl+Shift+Z" */
export function comboLabel(c) {
  if (!c) return "";
  let key, mods;
  if (c === "+") { key = "+"; mods = []; }
  else if (c.endsWith("++")) { key = "+"; mods = c.slice(0, -2).split("+"); }
  else { const p = c.split("+"); key = p.pop(); mods = p; }
  mods = mods.map((m) => SYM[m] || m);
  const k = SYM[key] || key;
  if (IS_MAC) {
    const order = ["⌃", "⌥", "⇧", "⌘"];
    return mods.sort((a, b) => order.indexOf(a) - order.indexOf(b)).join("") + k;
  }
  return [...mods, k].join("+");
}

export class Keymap {
  constructor() { this.load(); }

  load() {
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem("psl.keys") || "{}"); } catch { saved = {}; }
    this.map = {};
    for (const a of KEY_ACTIONS) this.map[a.id] = Array.isArray(saved[a.id]) ? saved[a.id].filter((x) => typeof x === "string") : a.keys.slice();
    this.index();
  }

  index() {
    this.by = new Map();
    for (const a of KEY_ACTIONS) for (const k of this.map[a.id]) if (!this.by.has(k)) this.by.set(k, a.id);
  }

  save() {
    const diff = {};
    for (const a of KEY_ACTIONS) if (this.map[a.id].join("|") !== a.keys.join("|")) diff[a.id] = this.map[a.id];
    localStorage.setItem("psl.keys", JSON.stringify(diff));
    this.index();
  }

  action(combo) { return combo ? this.by.get(combo) || null : null; }
  keys(id) { return this.map[id] || []; }
  label(id) { return comboLabel(this.keys(id)[0]); }
  isDefault(id) { return this.map[id].join("|") === KEY_ACTIONS.find((a) => a.id === id).keys.join("|"); }

  /** give `combo` to action id (only key of that action); returns the action that had it before, if any */
  assign(id, combo) {
    const prev = this.action(combo);
    if (prev && prev !== id) this.map[prev] = this.map[prev].filter((k) => k !== combo);
    this.map[id] = [combo];
    this.save();
    return prev && prev !== id ? prev : null;
  }
  clear(id) { this.map[id] = []; this.save(); }
  reset(id) { this.map[id] = KEY_ACTIONS.find((a) => a.id === id).keys.slice(); for (const k of this.map[id]) { const p = this.by.get(k); if (p && p !== id) this.map[p] = this.map[p].filter((x) => x !== k); } this.save(); }
  resetAll() { localStorage.removeItem("psl.keys"); this.load(); }
}

/** the shortcut editor; onChange(id, keys) after every change */
export function keysDialog(km, { onChange, labels = {} } = {}) {
  let capture = null;                       // {id, row}
  const note = h("div.keys-note.dim", "Click a shortcut to change it, then press the new key.");
  const body = h("div.keys-groups");
  const render = () => {
    const groups = [...new Set(KEY_ACTIONS.map((a) => a.group))];
    body.replaceChildren(...groups.map((g) => h("div.keys-group", h("h4", g),
      ...KEY_ACTIONS.filter((a) => a.group === g).map((a) => {
        const ks = km.keys(a.id);
        const btn = h("button.key-btn" + (capture?.id === a.id ? ".capturing" : ""), {
          title: "Change this shortcut",
          onclick: () => { capture = { id: a.id }; note.textContent = `Press the new key for “${labels[a.id] || a.label}” (Esc to cancel).`; render(); },
        }, capture?.id === a.id ? "Press a key…" : ks.length ? ks.map((k) => h("kbd", comboLabel(k))) : h("span.dim", "none"));
        return h("div.key-row", h("span.key-label", labels[a.id] || a.label), btn,
          km.isDefault(a.id) ? h("span.key-reset") : h("button.icon.ghost.key-reset", { title: "Back to the default", onclick: () => { km.reset(a.id); onChange?.(a.id); render(); } }, icon("back", 13)));
      }))));
  };
  const onKey = (e) => {
    if (!capture) { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); } return; }
    e.preventDefault(); e.stopPropagation();
    if (e.key === "Escape") { capture = null; note.textContent = "Click a shortcut to change it, then press the new key."; render(); return; }
    const c = comboOf(e);
    if (!c) return;
    const id = capture.id;
    const prev = km.assign(id, c);
    capture = null;
    const name = (x) => labels[x] || KEY_ACTIONS.find((a) => a.id === x).label;
    const left = prev ? km.keys(prev) : [];
    note.textContent = !prev ? `${comboLabel(c)} saved.`
      : `${comboLabel(c)} now does “${name(id)}”. It was used for “${name(prev)}”, ${left.length ? `which still has ${left.map(comboLabel).join(" and ")}` : "which has no key now"}.`;
    onChange?.(id);
    render();
  };
  const close = () => { document.removeEventListener("keydown", onKey, true); bg.remove(); };
  const bg = h("div.modal-bg", { onpointerdown: (e) => { if (e.target === bg) close(); } },
    h("div.modal.wide.keys-modal",
      h("div.ex-head", h("h2", "Keyboard shortcuts"), h("button.icon.ghost", { title: "Close", onclick: close }, icon("x"))),
      note, body,
      h("div.modal-btns", h("button", { onclick: () => { km.resetAll(); onChange?.(null); note.textContent = "All shortcuts are back to the defaults."; render(); } }, "Reset all"), h("div.spacer"), h("button.primary", { onclick: close }, "Done"))));
  document.addEventListener("keydown", onKey, true);
  document.body.append(bg);
  render();
}
