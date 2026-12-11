// Toasts, menus, small dialogs.
import { h } from "./util.js";

let toastBox = null;
const liveToasts = new Map();   // key -> {el, timer}: messages of one kind (e.g. "undo") replace each other
function dismissToast(el, key) {
  el.classList.remove("in");
  setTimeout(() => el.remove(), 300);
  if (key && liveToasts.get(key)?.el === el) liveToasts.delete(key);
}
/** a short message at the bottom. `key`: a newer message with the same key updates this one instead of stacking */
export function toast(msg, { kind = "info", ms = 2600, action = null, key = null } = {}) {
  toastBox ||= document.getElementById("toasts");
  const actBtn = (el) => action && h("button.link", { onclick: () => { action.run(); dismissToast(el, key); } }, action.label);
  const old = key && liveToasts.get(key);
  if (old && old.el.isConnected) {
    clearTimeout(old.timer);
    old.el.className = `toast ${kind} in`;
    old.el.replaceChildren(...[h("span", msg), actBtn(old.el)].filter(Boolean));
    old.timer = setTimeout(() => dismissToast(old.el, key), ms);
    return old.el;
  }
  const el = h("div.toast." + kind, h("span", msg));
  const btn = actBtn(el);
  if (btn) el.append(btn);
  toastBox.append(el);
  while (toastBox.children.length > 3) toastBox.firstElementChild.remove();
  requestAnimationFrame(() => el.classList.add("in"));
  const timer = setTimeout(() => dismissToast(el, key), ms);
  if (key) liveToasts.set(key, { el, timer });
  return el;
}

let openMenu = null;
export function closeMenu() { openMenu?.remove(); openMenu = null; }

/**
 * items: [{label, hint, run, disabled, danger} | "-" | {header}]
 * at: {x, y} (client coords) or an element to anchor below
 */
export function menu(at, items) {
  closeMenu();
  const m = h("div.menu");
  for (const it of items) {
    if (it === "-") { m.append(h("div.menu-sep")); continue; }
    if (it.header) { m.append(h("div.menu-head", it.header)); continue; }
    const b = h("button.menu-item" + (it.danger ? ".danger" : "") + (it.checked ? ".checked" : ""),
      { disabled: !!it.disabled, onclick: (e) => { e.stopPropagation(); closeMenu(); it.run?.(); } },
      h("span.menu-label", it.label), it.hint ? h("span.menu-hint", it.hint) : null);
    m.append(b);
  }
  document.body.append(m);
  let x, y;
  if (at instanceof Element) { const r = at.getBoundingClientRect(); x = r.left; y = r.bottom + 4; }
  else { x = at.x; y = at.y; }
  const r = m.getBoundingClientRect();
  m.style.left = Math.min(x, innerWidth - r.width - 8) + "px";
  m.style.top = (y + r.height > innerHeight - 8 ? Math.max(8, y - r.height - (at instanceof Element ? 36 : 0)) : y) + "px";
  openMenu = m;
  setTimeout(() => {
    const off = (e) => { if (!m.contains(e.target)) { closeMenu(); document.removeEventListener("pointerdown", off, true); } };
    document.addEventListener("pointerdown", off, true);
  }, 0);
  return m;
}

/** modal dialog -> Promise<value of the pressed button | null> */
export function dialog({ title, body, buttons = [{ label: "OK", value: true, primary: true }], wide = false, setup = null }) {
  return new Promise((resolve) => {
    const close = (v) => { bg.remove(); document.removeEventListener("keydown", onKey, true); resolve(v); };
    const onKey = (e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(null); }
      if (e.key === "Enter" && !(e.target instanceof HTMLTextAreaElement)) {
        const p = buttons.find((b) => b.primary);
        if (p) { e.preventDefault(); e.stopPropagation(); close(typeof p.value === "function" ? p.value() : p.value); }
      }
    };
    const bg = h("div.modal-bg", { onpointerdown: (e) => { if (e.target === bg) close(null); } },
      h("div.modal" + (wide ? ".wide" : ""),
        title ? h("h2", title) : null,
        h("div.modal-body", body),
        h("div.modal-btns", buttons.map((b) => h("button" + (b.primary ? ".primary" : "") + (b.danger ? ".danger" : ""),
          { onclick: () => close(typeof b.value === "function" ? b.value() : b.value) }, b.label)))));
    document.body.append(bg);
    document.addEventListener("keydown", onKey, true);
    setup?.({ close });
    setTimeout(() => bg.querySelector("input, textarea, button.primary")?.focus(), 30);
  });
}

export async function prompt(title, { value = "", placeholder = "", multiline = false, help = "" } = {}) {
  const input = multiline ? h("textarea.input", { rows: 4, placeholder }) : h("input.input", { type: "text", placeholder });
  input.value = value;
  const r = await dialog({
    title, body: [help ? h("p.dim", help) : null, input],
    buttons: [{ label: "Cancel", value: null }, { label: "OK", value: () => input.value, primary: true }],
  });
  return r === null ? null : String(r);
}

export function isTyping(e) {
  const t = e.target;
  return t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement || t?.isContentEditable;
}
