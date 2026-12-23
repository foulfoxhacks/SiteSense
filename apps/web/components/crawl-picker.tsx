import { shortUrl } from "@/lib/format";

/** GET form: works without JavaScript. */
export function CrawlPicker({ crawls, current, path, keep = {} }: { crawls: Array<{ id: string; startUrl: string; createdAt: Date; pagesCrawled: number }>; current: string; path: string; keep?: Record<string, string | undefined> }) {
  return (
    <form action={path} className="flex w-full min-w-0 items-center gap-2 sm:w-auto">
      {Object.entries(keep).map(([k, v]) => v && <input key={k} type="hidden" name={k} value={v} />)}
      <label htmlFor="crawl" className="text-[12px] text-muted">Crawl</label>
      <select id="crawl" name="crawl" defaultValue={current} className="h-8 w-0 min-w-0 flex-1 rounded sm:w-[340px] sm:flex-none border border-line-strong bg-surface px-2 text-[12.5px]">
        {crawls.map((c) => <option key={c.id} value={c.id}>{shortUrl(c.startUrl)}, {c.createdAt.toLocaleString()}, {c.pagesCrawled} pages</option>)}
      </select>
      <button type="submit" className="h-8 rounded border border-line-strong px-2 text-[12px] hover:bg-raised">Show</button>
    </form>
  );
}
