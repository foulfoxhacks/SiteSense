/** A small line diff for showing a remediation's edits: hunks with context lines around each change. */
export type DiffLine = { kind: "same" | "add" | "del"; text: string; oldNo?: number; newNo?: number };
export type Hunk = { lines: DiffLine[] };

const MAX_CELLS = 4_000_000;

export function lineDiff(before: string | null, after: string | null): DiffLine[] {
  const a = before === null ? [] : before.split("\n");
  const b = after === null ? [] : after.split("\n");
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const am = a.slice(p, a.length - s), bm = b.slice(p, b.length - s);
  const mid: DiffLine[] = [];
  if (am.length * bm.length <= MAX_CELLS) {
    // Longest common subsequence over the changed middle.
    const w = bm.length + 1;
    const L = new Uint32Array((am.length + 1) * w);
    for (let i = am.length - 1; i >= 0; i--) for (let j = bm.length - 1; j >= 0; j--) L[i * w + j] = am[i] === bm[j] ? L[(i + 1) * w + j + 1]! + 1 : Math.max(L[(i + 1) * w + j]!, L[i * w + j + 1]!);
    let i = 0, j = 0;
    while (i < am.length || j < bm.length) {
      if (i < am.length && j < bm.length && am[i] === bm[j]) { mid.push({ kind: "same", text: am[i]! }); i++; j++; }
      else if (j < bm.length && (i >= am.length || L[i * w + j + 1]! > L[(i + 1) * w + j]!)) mid.push({ kind: "add", text: bm[j++]! });
      else mid.push({ kind: "del", text: am[i++]! });
    }
  } else {
    for (const t of am) mid.push({ kind: "del", text: t });
    for (const t of bm) mid.push({ kind: "add", text: t });
  }
  const out: DiffLine[] = [...a.slice(0, p).map((text) => ({ kind: "same" as const, text })), ...mid, ...a.slice(a.length - s).map((text) => ({ kind: "same" as const, text }))];
  let o = 1, n = 1;
  for (const l of out) {
    if (l.kind !== "add") l.oldNo = o++;
    if (l.kind !== "del") l.newNo = n++;
  }
  return out;
}

export function hunks(lines: DiffLine[], context = 3): Hunk[] {
  const keep = new Set<number>();
  lines.forEach((l, i) => { if (l.kind !== "same") for (let k = Math.max(0, i - context); k <= Math.min(lines.length - 1, i + context); k++) keep.add(k); });
  const out: Hunk[] = [];
  let cur: DiffLine[] | null = null;
  lines.forEach((l, i) => {
    if (!keep.has(i)) { cur = null; return; }
    if (!cur) { cur = []; out.push({ lines: cur }); }
    cur.push(l);
  });
  return out;
}
