// The transcript panel: switch between the imported and the automatic transcript, cut by selecting words,
// fix spellings, review suggestions. Every action goes through app.cmd (edit + history).
import { h, fmtTime, clamp, normWord, fmtDur, escapeHtml } from "./util.js";
import { REASON_LABEL } from "./suggest.js";
import { menu } from "./ui.js";
import { icon } from "./icons.js";

export class TranscriptView {
  constructor(app, root) {
    this.app = app;
    this.root = root;
    this.els = [];
    this.cur = -1;
    this.sel = null;          // [i0, i1]
    this.hits = [];
    this.hitIdx = -1;
    this.follow = true;
    this.userScrollAt = 0;
    this.size = parseFloat(localStorage.getItem("psl.txSize") || "15");
    this.build();
  }

  build() {
    this.tabs = h("div.tx-tabs", { role: "tablist" });
    this.search = h("input.tx-search", { type: "search", placeholder: "Find", "aria-label": "Find in the transcript", spellcheck: false });
    this.search.addEventListener("input", () => this.find(this.search.value));
    this.search.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); this.nextHit(e.shiftKey ? -1 : 1); }
      if (e.key === "Escape") { this.search.value = ""; this.find(""); this.search.blur(); }
    });
    this.sugBtn = h("button.tool.sug-btn", { title: "Possible cuts: filler words, repeats and long pauses. You decide each one.", onclick: () => this.toggleSuggestions() }, icon("list", 15), h("span", "Suggestions"), h("span.badge", "0"));
    this.followBtn = h("button.toggle.on", { title: "Scroll along with the playback", onclick: () => { this.follow = !this.follow; this.followBtn.classList.toggle("on", this.follow); } }, icon("follow", 14), h("span", "Follow"));
    const sz = (d) => () => { this.size = clamp(this.size + d, 11, 24); localStorage.setItem("psl.txSize", this.size); this.body.style.setProperty("--tx-size", this.size + "px"); };
    this.tools = h("div.tx-tools", h("div.tx-find", icon("search", 14), this.search), this.sugBtn, this.followBtn,
      h("div.tx-size", h("button.icon.ghost", { title: "Smaller text", "aria-label": "Smaller text", onclick: sz(-1) }, h("span.sz-s", "A")), h("button.icon.ghost", { title: "Bigger text", "aria-label": "Bigger text", onclick: sz(1) }, h("span.sz-l", "A"))));
    this.body = h("div.tx-body", { tabindex: "-1" });
    this.body.style.setProperty("--tx-size", this.size + "px");
    this.bar = h("div.tx-bar.hidden");
    this.pop = h("div.tx-pop.hidden");
    this.sugPanel = h("div.sug-panel.hidden");
    this.hint = h("div.tx-hint");
    this.renderHint();
    this.root.append(this.tabs, this.tools, h("div.tx-main", h("div.tx-wrap", this.body, this.bar, this.pop), this.sugPanel), this.hint);
    this.body.addEventListener("scroll", () => { if (!this._autoScrolling) this.userScrollAt = performance.now(); this.hidePop(); });
    this.bindMouse();
  }

  /** the key hints under the transcript follow the person's own shortcuts */
  renderHint() {
    const km = this.app.keymap;
    const k = (id) => { const l = km?.label(id); return l ? h("kbd", l) : null; };
    this.hint.replaceChildren(...["Select words, then ", k("cut"), " cut · ", k("restore"), " bring back · double-click a word to fix it · click a word to jump there"].filter(Boolean));
  }

  // ------------------------------------------------------------ tabs

  renderTabs() {
    const A = this.app;
    const tab = (key, label, info, tip) => h("button.tx-tab" + (A.activeT === key ? ".on" : ""), { role: "tab", "aria-selected": String(A.activeT === key), title: tip, onclick: () => A.setActiveTranscript(key) }, h("span", label), h("small", info));
    const T = A.project.transcripts;
    const r = T.uploaded, l = T.local;
    const pct = (x) => `${Math.round((x / Math.max(1, A.duration)) * 100)}%`;
    this.tabs.replaceChildren(
      tab("uploaded", "Imported", r ? `${r.words.length.toLocaleString()} words` : "none yet", r ? `From “${r.name}”` : "A transcript file you import (.srt, .vtt, .txt, .json…)"),
      tab("local", "Automatic", l?.done ? `${l.words.length.toLocaleString()} words` : A.localJob?.running ? `transcribing… ${pct(A.localProgress?.done || 0)}` : l?.words?.length ? `${pct(l.next || 0)} done` : "optional", "Made by this app on your computer, with exact word timing"));
  }

  // ------------------------------------------------------------ rendering

  render() {
    const A = this.app;
    this.renderTabs();
    const W = A.words();
    // each tab keeps its own scroll position
    (this.scrollMem ||= {})[this.shownT ?? A.activeT] = this.body.scrollTop;
    const keepScroll = this.shownT === A.activeT ? this.body.scrollTop : this.scrollMem[A.activeT] || 0;
    this.shownT = A.activeT;
    this.body.replaceChildren();
    this.els = new Array(W.length);
    this.cur = -1;
    this.quietCur = true;
    if (!W.length) { this.body.append(this.emptyState()); this.body.scrollTop = 0; this.updateSugBadge(); return; }
    requestAnimationFrame(() => { this.body.scrollTop = keepScroll; });
    const banner = A.transcriptBanner?.();
    if (banner) this.body.append(banner);
    const fx = A.fixMap();
    const frag = document.createDocumentFragment();
    let para = null, p = null, lastSpk = null;
    const people = A.people;
    for (let i = 0; i < W.length; i++) {
      const w = W[i];
      const gap = i > 0 ? w.s - W[i - 1].e : 0;
      const sentEnd = i > 0 && /[.!?]["')\]]*$/.test(W[i - 1].w);
      const spk = w.spk ?? 0;
      if (!para || spk !== lastSpk || (sentEnd && gap > 1.6) || (sentEnd && p.childElementCount > 90)) {
        const person = people[spk] || people[0] || { name: "Speaker", color: "#8b8f98" };
        p = h("p");
        para = h("div.para", { style: { "--c": person.color } },
          h("div.para-head", h("span.spk", person.name), h("span.stamp", { "data-t": w.s, title: "Jump here" }, fmtTime(w.s, { dec: 0 }))), p);
        frag.append(para);
        lastSpk = spk;
      } else p.append(" ");
      if (i > 0 && gap >= (A.settings.pauseShow || 0.9) && para.contains(p) && p.childElementCount) {
        p.append(h("span.pz", { "data-p": i - 1, title: "A pause. Click to shorten or cut it." }, `${gap.toFixed(1)}s`), " ");
      }
      const f = fx.get(i);
      if (f) {
        const el = h("span.w.fx", { "data-i": i, "data-i1": f.i1, title: `Fixed (was “${f.from}”)` }, f.to);
        p.append(el);
        for (let k = i; k <= f.i1; k++) this.els[k] = el;
        i = f.i1;
        continue;
      }
      const el = h("span.w", { "data-i": i }, w.w);
      this.els[i] = el;
      p.append(el);
    }
    this.body.append(frag);
    this.refreshStates();
    this.updateSugBadge();
    if (this.sel) this.paintSel();
  }

  emptyState() {
    const A = this.app;
    if (A.activeT === "local") return A.localPanel();
    return h("div.empty",
      h("div.empty-ic", icon("doc", 28)),
      h("h3", "No transcript yet"),
      h("p", "Import the transcript from your recording app (subtitles such as .srt or .vtt, or a .txt or .json transcript with times in it), or let this app transcribe the recording for you."),
      h("div.row.center",
        h("button.primary", { onclick: () => A.pickTranscriptFile() }, icon("upload", 15), " Import transcript…"),
        h("button", { onclick: () => A.setActiveTranscript("local") }, "Transcribe automatically")),
      h("p.dim.small", "You can also drop the file anywhere on this window."));
  }

  /** cut / partly cut / suggestion classes (cheap; after every edit) */
  refreshStates() {
    const A = this.app, st = A.wordStates, sg = A.suggByWord(), dec = A.edit.sugg;
    for (let i = 0; i < this.els.length; i++) {
      const el = this.els[i];
      if (!el || (el.dataset.i !== String(i))) continue;
      const i1 = el.dataset.i1 ? +el.dataset.i1 : i;
      let s = 0;
      for (let k = i; k <= i1; k++) s = Math.max(s, st[k] === 1 ? 1 : st[k] === 2 ? 2 : 0);
      el.classList.toggle("cut", s === 1);
      el.classList.toggle("part", s === 2);
      const g = sg.get(i);
      const d = g ? dec[g.sid]?.d : null;
      el.classList.toggle("sg", !!g && !d && s !== 1);
      el.classList.toggle("sgk", !!g && d === "keep");
      if (g) el.dataset.reason = g.reason; else delete el.dataset.reason;
    }
    for (const pz of this.body.querySelectorAll(".pz")) {
      const i = +pz.dataset.p, W = A.words();
      const a = W[i].e, b = W[i + 1].s;
      let ov = 0;
      for (const c of A.edit.cuts) ov += Math.max(0, Math.min(b, c.b) - Math.max(a, c.a));
      pz.classList.toggle("cut", ov > (b - a) * 0.6);
      pz.classList.toggle("part", ov > 0.05 && ov <= (b - a) * 0.6);
    }
  }

  updateSugBadge() {
    const A = this.app, S = A.suggestions();
    const open = S.filter((s) => !A.edit.sugg[s.sid] && !A.suggCut(s)).length;
    this.sugBtn.querySelector(".badge").textContent = String(open);
    this.sugBtn.classList.toggle("has", open > 0);
    if (!this.sugPanel.classList.contains("hidden")) this.renderSuggestions();
  }

  /** playing word */
  setCurrent(i) {
    if (i === this.cur) return;
    // the first highlight after a redraw only marks the word: a redraw (a fix, a tab switch) must not yank the view
    const quiet = this.quietCur;
    this.quietCur = false;
    this.els[this.cur]?.classList.remove("cur");
    this.cur = i;
    const el = this.els[i];
    if (!el) return;
    el.classList.add("cur");
    if (!quiet && this.follow && performance.now() - this.userScrollAt > 2500 && !this.editing) {
      const b = this.body.getBoundingClientRect(), r = el.getBoundingClientRect();
      if (r.top < b.top + 40 || r.bottom > b.bottom - 60) {
        this._autoScrolling = true;
        this.body.scrollTop += r.top - b.top - b.height * 0.35;
        setTimeout(() => (this._autoScrolling = false), 50);
      }
    }
  }

  scrollToWord(i) {
    const el = this.els[i];
    if (!el) return;
    const b = this.body.getBoundingClientRect(), r = el.getBoundingClientRect();
    if (r.top < b.top + 30 || r.bottom > b.bottom - 30) { this._autoScrolling = true; this.body.scrollTop += r.top - b.top - b.height * 0.35; setTimeout(() => (this._autoScrolling = false), 50); }
  }

  // ------------------------------------------------------------ selection

  setSelection(i0, i1) {
    this.sel = i0 === null || i0 === undefined ? null : [Math.min(i0, i1), Math.max(i0, i1)];
    this.paintSel();
    if (this.sel) this.showBar(); else this.hideBar();
  }

  paintSel() {
    for (const el of this.body.querySelectorAll(".w.sel")) el.classList.remove("sel");
    if (!this.sel) return;
    for (let k = this.sel[0]; k <= this.sel[1]; k++) this.els[k]?.classList.add("sel");
  }

  /** soft highlight for a timeline selection */
  softSelect(a, b) {
    for (const el of this.body.querySelectorAll(".w.soft")) el.classList.remove("soft");
    if (a === null) return;
    const W = this.app.words();
    for (let i = 0; i < W.length; i++) if (W[i].s >= a - 0.02 && W[i].e <= b + 0.02) this.els[i]?.classList.add("soft");
  }

  showBar() {
    const A = this.app;
    if (!this.sel) return;
    const [i0, i1] = this.sel;
    const st = A.wordStates;
    let anyCut = false, allCut = true;
    for (let k = i0; k <= i1; k++) { if (st[k]) anyCut = true; if (st[k] !== 1) allCut = false; }
    const n = i1 - i0 + 1;
    const W = A.words();
    const km = A.keymap;
    const b = (ic, label, key, title, fn, cls = "") => { const kl = key ? km.label(key) : ""; return h("button" + cls, { title: kl ? `${title} (${kl})` : title, onclick: (e) => { e.stopPropagation(); fn(); } }, icon(ic, 14), h("span", label)); };
    this.bar.replaceChildren(...[
      h("span.bar-info", `${n} word${n > 1 ? "s" : ""} · ${fmtDur(W[i1].e - W[i0].s)}`),
      !allCut ? b("scissors", "Cut", "cut", "Cut these words", () => A.cmd.cutWords(A.activeT, i0, i1, "text"), ".danger") : null,
      anyCut ? b("restore", "Bring back", "restore", "Bring these words back", () => A.cmd.restoreWords(A.activeT, i0, i1, "text")) : null,
      b("pen", "Fix", "fix", "Fix the spelling (the captions follow)", () => A.cmd.fixWords(A.activeT, i0, i1, "text")),
      b("play", "Play", "playSel", "Play these words, with a moment before and after", () => A.cmd.playWords(A.activeT, i0, i1)),
      b("note", "Note", "note", "Write a note about this spot", () => A.cmd.addNote("text", W[i0].s))].filter(Boolean));
    this.bar.classList.remove("hidden");
    const last = this.els[i1];
    if (!last) return;
    const wr = this.bar.parentElement.getBoundingClientRect(), r = last.getBoundingClientRect();
    const bw = this.bar.offsetWidth;
    let top = r.bottom - wr.top + 8;
    if (top + 44 > wr.height) top = this.els[i0].getBoundingClientRect().top - wr.top - 46;
    this.bar.style.top = Math.max(4, top) + "px";
    this.bar.style.left = clamp(r.left - wr.left - bw / 2, 6, wr.width - bw - 6) + "px";
  }
  hideBar() { this.bar.classList.add("hidden"); }
  hidePop() { this.pop.classList.add("hidden"); this.hideBar(); if (this.sel) requestAnimationFrame(() => this.sel && this.showBar()); }

  // ------------------------------------------------------------ mouse

  bindMouse() {
    const A = this.app;
    const idx = (t) => { const w = t.closest?.(".w"); return w ? +w.dataset.i : null; };
    let anchor = null, moved = false, downI = null;
    this.body.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || this.editing) return;
      const st = e.target.closest(".stamp");
      if (st) { A.seek(+st.dataset.t, "transcript-stamp"); return; }
      const pz = e.target.closest(".pz");
      if (pz) { this.selectPause(+pz.dataset.p); return; }
      const i = idx(e.target);
      this.pop.classList.add("hidden");
      if (i === null) { A.setSel(null); return; }
      e.preventDefault();
      this.body.focus({ preventScroll: true });
      moved = false; downI = i;
      if (e.shiftKey && this.sel) { anchor = this.sel[0] <= i ? this.sel[0] : this.sel[1]; A.selectWords(A.activeT, anchor, i, "text-shift"); moved = true; }
      else anchor = i;
      const mv = (ev) => {
        const el = document.elementFromPoint(ev.clientX, ev.clientY);
        const j = el && this.body.contains(el) ? idx(el) : null;
        if (j === null || (j === downI && !moved)) return;
        moved = true;
        const i1 = this.els[j]?.dataset.i1 ? +this.els[j].dataset.i1 : j;
        A.selectWords(A.activeT, Math.min(anchor, j), Math.max(anchor, i1 >= anchor ? i1 : j), "text-drag", true);
        const b = this.body.getBoundingClientRect();
        if (ev.clientY < b.top + 20) this.body.scrollTop -= 12; else if (ev.clientY > b.bottom - 20) this.body.scrollTop += 12;
      };
      const up = () => {
        removeEventListener("pointermove", mv); removeEventListener("pointerup", up);
        if (!moved) this.clickWord(downI, e);
        else A.selectionDone("text");
      };
      addEventListener("pointermove", mv); addEventListener("pointerup", up);
    });
    this.body.addEventListener("dblclick", (e) => {
      const i = idx(e.target);
      if (i === null) return;
      const i1 = this.els[i]?.dataset.i1 ? +this.els[i].dataset.i1 : i;
      A.cmd.fixWords(A.activeT, i, i1, "text-dblclick");
    });
    this.body.addEventListener("contextmenu", (e) => {
      const i = idx(e.target);
      if (i === null) return;
      e.preventDefault();
      if (!this.sel || i < this.sel[0] || i > this.sel[1]) A.selectWords(A.activeT, i, this.els[i]?.dataset.i1 ? +this.els[i].dataset.i1 : i, "text-menu");
      const [i0, i1] = this.sel;
      const g = A.suggByWord().get(i);
      const key = (id) => A.keymap.label(id);
      const near = A.cutNear(A.words()[i0].s, 0.5);
      menu({ x: e.clientX, y: e.clientY }, [
        { label: "Cut", hint: key("cut"), run: () => A.cmd.cutWords(A.activeT, i0, i1, "text-menu") },
        { label: "Bring back", hint: key("restore"), run: () => A.cmd.restoreWords(A.activeT, i0, i1, "text-menu") },
        { label: "Fix spelling…", hint: key("fix"), run: () => A.cmd.fixWords(A.activeT, i0, i1, "text-menu") },
        { label: "Play", hint: key("playSel"), run: () => A.cmd.playWords(A.activeT, i0, i1) },
        { label: "Fine-tune the cut here…", hint: key("fineTune"), disabled: !near, run: () => A.openRefine(near.id, "text-menu") },
        "-",
        g ? { label: `Keep it (not a ${(REASON_LABEL[g.reason] || g.reason).toLowerCase()})`, run: () => A.cmd.decideSugg(g, "keep", "text-menu") } : null,
        { label: "Add a note…", hint: key("note"), run: () => A.cmd.addNote("text-menu", A.words()[i0].s) },
      ].filter(Boolean));
    });
  }

  clickWord(i, e) {
    const A = this.app, W = A.words();
    const i1 = this.els[i]?.dataset.i1 ? +this.els[i].dataset.i1 : i;
    A.selectWords(A.activeT, i, i1, "text-click", true);
    A.seek(W[i].s, "transcript-word");
    const g = A.suggByWord().get(i);
    if (g && !A.edit.sugg[g.sid] && !A.suggCut(g)) this.showSuggPop(g, this.els[i]);
  }

  selectPause(i) {
    const A = this.app, W = A.words();
    A.setSel({ a: W[i].e, b: W[i + 1].s, src: "transcript-pause", pause: i });
    A.seek(W[i].e, "transcript-pause");
    const el = this.body.querySelector(`.pz[data-p="${i}"]`);
    const gap = W[i + 1].s - W[i].e;
    const g = A.suggestions().find((s) => s.reason === "pause" && s.i0 === i);
    this.showPop(el, [
      h("div.pop-title", `Pause ${gap.toFixed(2)} s`),
      h("div.pop-btns",
        h("button.danger", { onclick: () => { A.cmd.shortenPause(i, "pause-pop"); this.pop.classList.add("hidden"); } }, `Shorten to ${A.settings.pauseKeep}s`),
        h("button", { onclick: () => { A.cmd.cutSelection("pause-pop"); this.pop.classList.add("hidden"); } }, "Cut the whole pause"),
        g ? h("button", { onclick: () => { A.cmd.decideSugg(g, "keep", "pause-pop"); this.pop.classList.add("hidden"); } }, "Keep") : null,
        h("button.icon", { title: "Listen", "aria-label": "Listen", onclick: () => A.cmd.playAround(W[i].e, W[i + 1].s) }, icon("play", 13)))]);
  }

  showSuggPop(g, el) {
    const A = this.app;
    this.showPop(el, [
      h("div.pop-title", REASON_LABEL[g.reason] || g.reason),
      h("div.pop-btns",
        h("button.danger", { onclick: () => { A.cmd.decideSugg(g, "cut", "pop"); this.pop.classList.add("hidden"); } }, icon("scissors", 13), " Cut"),
        h("button", { onclick: () => { A.cmd.decideSugg(g, "keep", "pop"); this.pop.classList.add("hidden"); } }, "Keep"),
        h("button.icon", { title: "Listen", "aria-label": "Listen", onclick: () => A.cmd.playAround(g.a, g.b) }, icon("play", 13)))]);
    this.popSugg = g;
  }

  showPop(anchor, kids) {
    if (!anchor) return;
    this.hideBar();
    this.pop.replaceChildren(...kids);
    this.pop.classList.remove("hidden");
    const wr = this.pop.parentElement.getBoundingClientRect(), r = anchor.getBoundingClientRect();
    this.pop.style.top = r.bottom - wr.top + 6 + "px";
    this.pop.style.left = clamp(r.left - wr.left - 20, 6, wr.width - this.pop.offsetWidth - 6) + "px";
  }

  // ------------------------------------------------------------ inline spelling fix

  /** -> Promise<{text, all} | null> */
  editWords(i0, i1, current, others, { allDefault = false, what = current } = {}) {
    return new Promise((resolve) => {
      const anchor = this.els[i0];
      if (!anchor) return resolve(null);
      this.editing = true;
      const input = h("input.fix-input", { type: "text", value: current, spellcheck: true });
      const all = others > 0 ? h("input", { type: "checkbox", id: "fixall", checked: allDefault }) : null;
      const done = (v) => { this.editing = false; this.pop.classList.add("hidden"); document.removeEventListener("pointerdown", away, true); resolve(v); };
      const away = (e) => { if (!this.pop.contains(e.target)) done(null); };
      this.showPop(anchor, [
        h("div.pop-title", "Fix spelling"),
        input,
        all ? h("label.fix-all", all, ` also fix the other ${others} “${what}”`) : null,
        h("div.pop-btns", h("button.primary", { onclick: () => done({ text: input.value.trim(), all: !!all?.checked }) }, "Save"), h("button", { onclick: () => done(null) }, "Cancel")),
      ]);
      input.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.key === "Enter") { e.preventDefault(); done({ text: input.value.trim(), all: !!all?.checked }); }
        if (e.key === "Escape") { e.preventDefault(); done(null); }
      });
      setTimeout(() => { document.addEventListener("pointerdown", away, true); input.focus(); input.select(); }, 0);
    });
  }

  // ------------------------------------------------------------ find

  find(q) {
    for (const el of this.body.querySelectorAll(".w.hit")) el.classList.remove("hit");
    this.hits = [];
    this.hitIdx = -1;
    const toks = q.split(/\s+/).map(normWord).filter(Boolean);
    if (!toks.length) return;
    const W = this.app.words(), fx = this.app.fixMap();
    const N = W.map((w, i) => normWord(fx.get(i)?.to || w.w));
    for (let i = 0; i + toks.length <= N.length; i++) {
      let ok = true;
      for (let k = 0; k < toks.length; k++) { const n = N[i + k]; if (k === toks.length - 1 ? !n.startsWith(toks[k]) : n !== toks[k]) { ok = false; break; } }
      if (ok) { this.hits.push(i); for (let k = 0; k < toks.length; k++) this.els[i + k]?.classList.add("hit"); }
    }
    this.search.classList.toggle("nohit", !this.hits.length);
  }
  nextHit(dir) {
    if (!this.hits.length) return;
    this.hitIdx = (this.hitIdx + dir + this.hits.length) % this.hits.length;
    const i = this.hits[this.hitIdx];
    this.scrollToWord(i);
    this.app.seek(this.app.words()[i].s, "find");
    this.app.logUi("find", { q: this.search.value, n: this.hits.length });
  }
  focusSearch() { this.search.focus(); this.search.select(); }

  // ------------------------------------------------------------ suggestions review

  toggleSuggestions(force) {
    const show = force ?? this.sugPanel.classList.contains("hidden");
    this.sugPanel.classList.toggle("hidden", !show);
    this.sugBtn.classList.toggle("on", show);
    this.hidePop();
    if (show) this.renderSuggestions();
    this.app.logUi("sugg-panel", { open: show });
  }

  renderSuggestions() {
    const A = this.app, S = A.suggestions(), W = A.words();
    const filt = this.sugFilter || "open";
    const counts = { open: 0, cut: 0, keep: 0, all: S.length };
    const state = (s) => (A.suggCut(s) ? "cut" : A.edit.sugg[s.sid]?.d === "keep" ? "keep" : "open");
    for (const s of S) counts[state(s)]++;
    const byReason = {};
    for (const s of S) if (state(s) === "open") byReason[s.reason] = (byReason[s.reason] || 0) + 1;
    const chip = (k, label) => h("button.chip" + (filt === k ? ".on" : ""), { onclick: () => { this.sugFilter = k; this.renderSuggestions(); } }, `${label} ${counts[k]}`);
    const list = h("div.sug-list");
    const shown = S.filter((s) => filt === "all" || state(s) === filt).slice(0, 400);
    for (const s of shown) {
      const st = state(s);
      const before = W.slice(Math.max(0, s.i0 - 5), s.i0).map((w) => w.w).join(" ");
      const mid = s.reason === "pause" ? `[pause ${(s.b - s.a).toFixed(1)}s]` : W.slice(s.i0, s.i1 + 1).map((w) => w.w).join(" ");
      const after = W.slice(s.i1 + 1, s.i1 + 6).map((w) => w.w).join(" ");
      const row = h("div.sug-row." + st, { "data-sid": s.sid },
        h("div.sug-meta", h("span.sug-reason", REASON_LABEL[s.reason] || s.reason), h("span.dim", fmtTime(s.a, { dec: 0 }))),
        h("div.sug-ctx", { html: `${escapeHtml(before)} <b>${escapeHtml(mid)}</b> ${escapeHtml(after)}` }),
        h("div.sug-act",
          h("button.icon", { title: "Listen (Space)", "aria-label": "Listen", onclick: () => { A.cmd.playAround(s.a, s.b); this.markRow(row); } }, icon("play", 13)),
          st !== "cut" ? h("button.danger", { title: "Cut it (C)", onclick: () => decide("cut") }, "Cut") : h("button", { title: "Undecide", onclick: () => decide("reopen") }, "Undo"),
          st !== "keep" ? h("button", { title: "Keep it (K)", onclick: () => decide("keep") }, "Keep") : h("button", { title: "Undecide", onclick: () => decide("reopen") }, "Undo")));
      // the row becomes the list's cursor first, so C / K right after a click carry on from here
      const decide = (d) => { this.markRow(row); A.cmd.decideSugg(s, d, "review"); this.afterDecide(); };
      row.addEventListener("click", (e) => { if (e.target.closest("button")) return; this.markRow(row); A.seek(Math.max(0, s.a - 1.5), "sugg-row"); this.scrollToWord(s.i0); });
      list.append(row);
    }
    if (!shown.length) list.append(h("div.empty.small", filt === "open" ? (S.length ? "All reviewed. Nothing left to decide." : "No suggestions for this transcript.") : "Nothing here."));
    const fillers = S.filter((s) => s.reason === "filler" && state(s) === "open");
    this.sugPanel.replaceChildren(
      h("div.sug-head", h("div", h("b", "Suggestions"), h("div.dim.small", counts.open ? `${counts.open} to review · cut or keep each one` : "Everything is reviewed")),
        h("button.primary.small", { onclick: () => this.toggleSuggestions(false) }, "Done")),
      h("div.sug-chips", chip("open", "To review"), chip("cut", "Cut"), chip("keep", "Kept"), chip("all", "All"),
        fillers.length > 2 ? h("button.chip.bulk", { title: "Cut every filler word (um, uh…) you haven't decided on yet", onclick: () => A.cmd.bulkSugg(fillers, "cut") }, `Cut all ${fillers.length} fillers`) : null),
      h("div.sug-reasons.dim", Object.entries(byReason).map(([r, n]) => `${REASON_LABEL[r] || r} ${n}`).join(" · ")),
      list,
      h("div.sug-keys.dim", "In this list: ", h("kbd", "↑"), h("kbd", "↓"), " move · ", h("kbd", "Space"), " play · ", h("kbd", "C"), " cut · ", h("kbd", "K"), " keep"));
    if (this.sugActive) {
      // the decided row may have left this filter: the cursor moves on to the row that took its place
      const rows = [...list.querySelectorAll(".sug-row")];
      const r = rows.find((x) => x.dataset.sid === this.sugActive) || rows[Math.min(this.sugActiveIdx || 0, rows.length - 1)];
      if (r) { r.classList.add("active"); this.sugActive = r.dataset.sid; }
    }
  }

  markRow(row) {
    for (const r of this.sugPanel.querySelectorAll(".sug-row.active")) r.classList.remove("active");
    row.classList.add("active");
    this.sugActive = row.dataset.sid;
    this.sugActiveIdx = [...this.sugPanel.querySelectorAll(".sug-row")].indexOf(row);
  }

  /** keyboard inside the suggestion list; returns true if handled */
  sugKey(e) {
    if (this.sugPanel.classList.contains("hidden")) return false;
    const A = this.app;
    const rows = [...this.sugPanel.querySelectorAll(".sug-row")];
    if (!rows.length) return false;
    let k = rows.findIndex((r) => r.classList.contains("active"));
    const S = A.suggestions();
    const cur = () => S.find((s) => s.sid === rows[k]?.dataset.sid);
    const go = (nk) => { k = clamp(nk, 0, rows.length - 1); this.markRow(rows[k]); rows[k].scrollIntoView({ block: "nearest" }); const s = cur(); if (s) { this.scrollToWord(s.i0); A.seek(Math.max(0, s.a - 1.5), "sugg-key"); } };
    if (e.key === "ArrowDown") { go(k + 1); return true; }
    if (e.key === "ArrowUp") { go(k - 1); return true; }
    if (k < 0) {
      // nothing picked yet: C / K / Space start at the top row instead of falling through to captions / play
      if (![" ", "c", "k"].includes(e.key.toLowerCase())) return false;
      go(0);
      return true;
    }
    const s = cur();
    if (!s) return false;
    if (e.key === " ") { A.cmd.playAround(s.a, s.b); return true; }
    if (e.key.toLowerCase() === "c") { A.cmd.decideSugg(s, "cut", "review-key"); this.afterDecide(); return true; }
    if (e.key.toLowerCase() === "k") { A.cmd.decideSugg(s, "keep", "review-key"); this.afterDecide(); return true; }
    return false;
  }

  afterDecide() {
    // when filtering "to decide", the row disappears: keep the cursor on the one that took its place
    requestAnimationFrame(() => {
      const rows = [...this.sugPanel.querySelectorAll(".sug-row")];
      const r = rows.find((x) => x.dataset.sid === this.sugActive) || rows[Math.min(this.sugActiveIdx || 0, rows.length - 1)];
      if (r) { this.markRow(r); r.scrollIntoView({ block: "nearest" }); }
    });
  }
}
