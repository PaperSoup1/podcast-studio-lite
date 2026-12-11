// Saving in the browser (IndexedDB): projects (edit + log + transcripts), waveform caches, and - where the
// browser allows it - handles to the media files so a project can be reopened without dropping them again.
// Nothing leaves the computer.

const DB = "podcast-studio-lite", VER = 1;
let dbp = null;

function db() {
  dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open(DB, VER);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains("projects")) d.createObjectStore("projects", { keyPath: "id" });
      if (!d.objectStoreNames.contains("peaks")) d.createObjectStore("peaks");
      if (!d.objectStoreNames.contains("handles")) d.createObjectStore("handles");
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
    r.onblocked = () => rej(new Error("storage blocked (another tab open?)"));
  });
  return dbp;
}

function req(store, mode, fn) {
  return db().then((d) => new Promise((res, rej) => {
    const tx = d.transaction(store, mode);
    const st = tx.objectStore(store);
    let out;
    const r = fn(st);
    if (r) r.onsuccess = () => { out = r.result; };
    tx.oncomplete = () => res(out);
    tx.onerror = () => rej(tx.error);
    tx.onabort = () => rej(tx.error || new Error("aborted"));
  }));
}

export const store = {
  async saveProject(p) { return req("projects", "readwrite", (s) => s.put(p)); },
  async loadProject(id) { return req("projects", "readonly", (s) => s.get(id)); },
  async listProjects() {
    const all = (await req("projects", "readonly", (s) => s.getAll())) || [];
    return all.map((p) => ({ id: p.id, name: p.name, editor: p.editor, updated: p.updated, created: p.created, duration: p.duration, files: p.files, cuts: p.edit?.cuts?.length || 0 }))
      .sort((a, b) => (b.updated || 0) - (a.updated || 0));
  },
  async deleteProject(id) { await req("handles", "readwrite", (s) => s.delete(id)); return req("projects", "readwrite", (s) => s.delete(id)); },
  async getPeaks(sig) { try { return await req("peaks", "readonly", (s) => s.get(sig)); } catch { return null; } },
  async putPeaks(sig, pk) { try { return await req("peaks", "readwrite", (s) => s.put(pk, sig)); } catch (e) { console.warn("peaks cache", e); } },
  async saveHandles(id, list) { try { return await req("handles", "readwrite", (s) => s.put(list, id)); } catch (e) { console.warn("handles", e); } },
  async getHandles(id) { try { return await req("handles", "readonly", (s) => s.get(id)); } catch { return null; } },
  /** ask the browser to keep this storage (not wiped when the disk gets full) */
  async persist() { try { return await navigator.storage?.persist?.(); } catch { return false; } },
  async usage() { try { return await navigator.storage?.estimate?.(); } catch { return null; } },
};

/** stable id for a media file (name + size + date) */
export const fileSig = (f) => `${f.name}|${f.size}|${f.lastModified || 0}`;
