/** Client-safe Mastodon text helpers (no server imports). */
export const MASTODON_VISIBILITIES = ["public", "unlisted", "private"] as const;
export type MastodonVisibility = (typeof MASTODON_VISIBILITIES)[number];
export const MASTODON_VISIBILITY_LABELS: Record<MastodonVisibility, string> = { public: "Public", unlisted: "Quiet public (not in public timelines)", private: "Followers only" };

/** Length as Mastodon counts it: code points, with every URL counted as a fixed number of characters. */
export function mastodonLength(text: string, charactersPerUrl = 23) {
  let n = 0;
  for (const part of text.split(/(https?:\/\/\S+)/)) n += /^https?:\/\//.test(part) ? charactersPerUrl : [...part].length;
  return n;
}
