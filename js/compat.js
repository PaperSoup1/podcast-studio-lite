// Opening projects saved by earlier builds. Pure functions (unit-tested).

const KEYS = new Set(["uploaded", "local"]);

/**
 * The earliest builds stored the imported transcript under another name. Any transcript name that isn't one of
 * today's ("uploaded", "local") is that one: it's renamed everywhere it appears (the transcripts, the open tab,
 * spelling fixes, cuts and suggestion decisions), so those edits open with everything still linked.
 */
export function renameOldTranscriptKey(S) {
  if (!S) return;
  const E = S.edit || {};
  const named = new Set([
    ...Object.keys(S.transcripts || {}), S.activeT,
    ...(E.fixes || []).map((f) => f.t),
    ...(E.cuts || []).flatMap((c) => [c.src?.t, c.sid?.split(":")[0]]),
    ...Object.keys(E.sugg || {}).map((k) => k.split(":")[0]),
  ]);
  const NEW = "uploaded";
  for (const OLD of [...named].filter((k) => k && !KEYS.has(k))) {
    if (S.transcripts?.[OLD] && !S.transcripts[NEW]) S.transcripts[NEW] = S.transcripts[OLD];
    if (S.transcripts) delete S.transcripts[OLD];
    if (S.activeT === OLD) S.activeT = NEW;
    for (const f of E.fixes || []) if (f.t === OLD) f.t = NEW;
    for (const c of E.cuts || []) {
      if (c.src?.t === OLD) c.src.t = NEW;
      if (c.sid?.startsWith(OLD + ":")) c.sid = NEW + c.sid.slice(OLD.length);
    }
    if (E.sugg) for (const k of Object.keys(E.sugg)) if (k.startsWith(OLD + ":")) { E.sugg[NEW + k.slice(OLD.length)] = E.sugg[k]; delete E.sugg[k]; }
  }
}

/** the imported transcript in a project file's data, wherever an earlier build put it */
export function uploadedOf(transcripts) {
  const T = transcripts || {};
  if (T.uploaded) return T.uploaded;
  for (const [k, v] of Object.entries(T)) if (!KEYS.has(k) && v?.words) return v;
  return null;
}
