/**
 * DuplicateSense — exact and near-duplicate content analysis.
 *
 * 1. Boilerplate exclusion: text blocks repeated on many pages (navigation
 *    remnants, footers, cookie notices) are excluded before comparison, so shared
 *    site chrome is not reported as duplication.
 * 2. Exact duplicates: SHA-256 of normalized main-content text.
 * 3. Per-page duplicate %: share of a page's words covered by 5-word shingles
 *    that also occur on another page (Siteliner-style "match words").
 * 4. Near duplicates: MinHash (128 permutations) + LSH banding for candidates,
 *    then verified with exact Jaccard similarity of shingle sets.
 * 5. Clusters via union-find, with a canonical candidate chosen by internal
 *    page power (PageRank over the internal link graph).
 */
import { createHash } from "node:crypto";

export interface DupPageInput {
  url: string;
  blocks: string[];
  /** URL this page declares as canonical, if any. */
  canonical?: string | null;
}

export interface DupOptions {
  shingleSize?: number;
  nearThreshold?: number;
  /** A block on at least this share of pages (and >= 3 pages) is boilerplate. */
  boilerplateShare?: number;
  minWords?: number;
}

export interface PageDupStats {
  url: string;
  contentWords: number;
  matchedWords: number;
  duplicatePercent: number;
  fingerprint: string;
  skipped: string | null;
}

export interface DupPair {
  a: string;
  b: string;
  similarity: number;
  matchedWords: number;
  kind: "exact" | "near";
}

export interface DupCluster {
  id: string;
  urls: string[];
  kind: "exact" | "near";
  maxSimilarity: number;
  canonicalCandidate: string;
  canonicalReason: string;
}

export interface DupReport {
  pages: PageDupStats[];
  pairs: DupPair[];
  clusters: DupCluster[];
  boilerplateBlocks: number;
  pageRank: Record<string, number>;
}

const fnv1a = (s: string): number => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
};

export const normalizeText = (s: string) => s.toLowerCase().normalize("NFKC").replace(/[^\p{L}\p{N}\s]+/gu, " ").replace(/\s+/g, " ").trim();

export function shingles(words: string[], k: number): number[] {
  if (words.length < k) return words.length ? [fnv1a(words.join(" "))] : [];
  const out: number[] = [];
  for (let i = 0; i + k <= words.length; i++) out.push(fnv1a(words.slice(i, i + k).join(" ")));
  return out;
}

const PERMS = 128;
const BANDS = 32; // 4 rows per band: detects Jaccard >= ~0.55 with high probability
const ROWS = PERMS / BANDS;
const PRIME = 4294967311; // > 2^32
const coeffs = Array.from({ length: PERMS }, (_, i) => [fnv1a(`a${i}`) | 1, fnv1a(`b${i}`)] as const);

export function minhash(set: Set<number>): Uint32Array {
  const sig = new Uint32Array(PERMS).fill(0xffffffff);
  for (const x of set) {
    for (let i = 0; i < PERMS; i++) {
      const [a, b] = coeffs[i]!;
      // (a*x + b) mod p, computed with BigInt to stay exact beyond 2^53.
      const v = Number((BigInt(a) * BigInt(x) + BigInt(b)) % BigInt(PRIME)) >>> 0;
      if (v < sig[i]!) sig[i] = v;
    }
  }
  return sig;
}

export function jaccard(a: Set<number>, b: Set<number>): number {
  if (!a.size && !b.size) return 1;
  let inter = 0;
  const [small, big] = a.size < b.size ? [a, b] : [b, a];
  for (const x of small) if (big.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

export function pageRank(nodes: string[], edges: Array<[string, string]>, damping = 0.85, iterations = 40): Record<string, number> {
  const idx = new Map(nodes.map((n, i) => [n, i]));
  const n = nodes.length;
  if (!n) return {};
  const out: number[][] = nodes.map(() => []);
  for (const [f, t] of edges) {
    const fi = idx.get(f), ti = idx.get(t);
    if (fi !== undefined && ti !== undefined && fi !== ti) out[fi]!.push(ti);
  }
  let pr = new Array<number>(n).fill(1 / n);
  for (let it = 0; it < iterations; it++) {
    const next = new Array<number>(n).fill((1 - damping) / n);
    let dangling = 0;
    for (let i = 0; i < n; i++) {
      const o = out[i]!;
      if (!o.length) dangling += pr[i]!;
      else for (const j of o) next[j]! += (damping * pr[i]!) / o.length;
    }
    for (let i = 0; i < n; i++) next[i]! += (damping * dangling) / n;
    pr = next;
  }
  // Scale so the strongest page is 100, like a familiar "page power" score.
  const max = Math.max(...pr);
  return Object.fromEntries(nodes.map((nd, i) => [nd, Math.round((pr[i]! / max) * 1000) / 10]));
}

export function analyzeDuplicates(pages: DupPageInput[], linkEdges: Array<[string, string]> = [], opts: DupOptions = {}): DupReport {
  const k = opts.shingleSize ?? 5;
  const threshold = opts.nearThreshold ?? 0.8;
  const minWords = opts.minWords ?? 30;

  // Boilerplate detection by normalized block frequency.
  const blockFreq = new Map<string, number>();
  for (const p of pages) for (const b of new Set(p.blocks.map(normalizeText))) if (b) blockFreq.set(b, (blockFreq.get(b) ?? 0) + 1);
  const cutoff = Math.max(3, Math.ceil(pages.length * (opts.boilerplateShare ?? 0.4)));
  const boilerplate = new Set([...blockFreq].filter(([, c]) => c >= cutoff).map(([b]) => b));

  const prepared = pages.map((p) => {
    const text = p.blocks.map(normalizeText).filter((b) => b && !boilerplate.has(b)).join(" ");
    const words = text ? text.split(" ") : [];
    const sh = shingles(words, k);
    return { url: p.url, canonical: p.canonical, words, sh, set: new Set(sh), fingerprint: createHash("sha256").update(text).digest("hex") };
  });

  // Shingle -> number of distinct pages containing it.
  const shCount = new Map<number, number>();
  for (const p of prepared) for (const s of p.set) shCount.set(s, (shCount.get(s) ?? 0) + 1);

  const stats: PageDupStats[] = prepared.map((p) => {
    const covered = new Uint8Array(p.words.length);
    p.sh.forEach((s, i) => {
      if ((shCount.get(s) ?? 0) > 1) for (let j = i; j < Math.min(i + k, p.words.length); j++) covered[j] = 1;
    });
    const matched = covered.reduce((a, b) => a + b, 0);
    return {
      url: p.url,
      contentWords: p.words.length,
      matchedWords: matched,
      duplicatePercent: p.words.length ? Math.round((matched / p.words.length) * 1000) / 10 : 0,
      fingerprint: p.fingerprint,
      skipped: p.words.length < minWords ? `Fewer than ${minWords} unique content words` : null,
    };
  });

  const eligible = prepared.filter((p) => p.words.length >= minWords);
  const pairs: DupPair[] = [];
  const pairKey = (a: string, b: string) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);
  const seen = new Set<string>();

  // Exact groups.
  const byFp = new Map<string, typeof eligible>();
  for (const p of eligible) (byFp.get(p.fingerprint) ?? byFp.set(p.fingerprint, []).get(p.fingerprint)!).push(p);
  for (const group of byFp.values()) {
    for (let i = 0; i < group.length; i++)
      for (let j = i + 1; j < group.length; j++) {
        seen.add(pairKey(group[i]!.url, group[j]!.url));
        pairs.push({ a: group[i]!.url, b: group[j]!.url, similarity: 1, matchedWords: group[i]!.words.length, kind: "exact" });
      }
  }

  // LSH candidates for near duplicates.
  const buckets = new Map<string, number[]>();
  const sigs = eligible.map((p) => minhash(p.set));
  sigs.forEach((sig, idx) => {
    for (let b = 0; b < BANDS; b++) {
      const key = `${b}:${Array.from(sig.subarray(b * ROWS, b * ROWS + ROWS)).join(",")}`;
      (buckets.get(key) ?? buckets.set(key, []).get(key)!).push(idx);
    }
  });
  for (const members of buckets.values()) {
    if (members.length < 2 || members.length > 200) continue;
    for (let i = 0; i < members.length; i++)
      for (let j = i + 1; j < members.length; j++) {
        const A = eligible[members[i]!]!, B = eligible[members[j]!]!;
        const key = pairKey(A.url, B.url);
        if (seen.has(key)) continue;
        seen.add(key);
        const sim = jaccard(A.set, B.set);
        if (sim >= threshold) {
          let inter = 0;
          for (const s of A.set) if (B.set.has(s)) inter++;
          pairs.push({ a: A.url, b: B.url, similarity: Math.round(sim * 1000) / 1000, matchedWords: inter + k - 1, kind: "near" });
        }
      }
  }

  const pr = pageRank(pages.map((p) => p.url), linkEdges);

  // Union-find clustering.
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    const p = parent.get(x) ?? x;
    if (p === x) return x;
    const r = find(p);
    parent.set(x, r);
    return r;
  };
  for (const pr2 of pairs) parent.set(find(pr2.a), find(pr2.b));
  const groups = new Map<string, Set<string>>();
  for (const pr2 of pairs) for (const u of [pr2.a, pr2.b]) (groups.get(find(u)) ?? groups.set(find(u), new Set()).get(find(u))!).add(u);

  const canonicalOf = new Map(pages.map((p) => [p.url, p.canonical ?? null]));
  const clusters: DupCluster[] = [...groups.values()].map((set) => {
    const urls = [...set].sort();
    const inner = pairs.filter((p) => set.has(p.a));
    // Prefer a URL the cluster members already declare canonical; else highest page power; else shortest URL.
    const declared = urls.map((u) => canonicalOf.get(u)).filter((c): c is string => !!c && set.has(c));
    let candidate: string;
    let reason: string;
    if (declared.length) {
      candidate = declared.sort((a, b) => declared.filter((x) => x === b).length - declared.filter((x) => x === a).length)[0]!;
      reason = "Declared canonical by cluster members";
    } else {
      candidate = [...urls].sort((a, b) => (pr[b] ?? 0) - (pr[a] ?? 0) || a.length - b.length)[0]!;
      reason = "Highest internal page power (no canonical declared)";
    }
    return {
      id: createHash("sha1").update(urls.join("|")).digest("hex").slice(0, 12),
      urls,
      kind: inner.every((p) => p.kind === "exact") ? "exact" : "near",
      maxSimilarity: Math.max(...inner.map((p) => p.similarity)),
      canonicalCandidate: candidate,
      canonicalReason: reason,
    };
  });

  return { pages: stats, pairs, clusters, boilerplateBlocks: boilerplate.size, pageRank: pr };
}
