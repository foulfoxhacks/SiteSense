/**
 * Persists this process's plugin decisions and isolated-plugin health to `plugin_status`, so the app
 * and the API can show them for every process (web, workers, CLI). Health changes are written at most
 * once a second. Also polls `plugin_enable_requests` (every 10 s by default) and re-enables plugins an
 * administrator asked to re-enable, if this process disabled them; requests made before this process
 * started reporting are ignored (it started with every plugin enabled).
 */
import * as repo from "@sitesense/database";
import { enablePlugin, listLoadedPlugins, onPluginHealthChange, pluginStatusRows } from "@sitesense/plugins";

type Db = repo.Db;

export interface PluginStatusReporter {
  /** Writes the current state now. */
  flush(): Promise<void>;
  /** Stops listening; with `clear`, removes this process's rows. */
  stop(clear?: boolean): Promise<void>;
}

export function startPluginStatusReporting(db: Db, processId: string, kind: "web" | "worker" | "cli", onError: (e: Error) => void = () => undefined, o: { pollMs?: number } = {}): PluginStatusReporter {
  let timer: NodeJS.Timeout | null = null;
  let writing: Promise<void> = Promise.resolve();
  // undefined until the first poll has read the newest existing request.
  let seen: Date | null | undefined;
  let polling = false;
  const poll = async () => {
    if (polling) return;
    polling = true;
    try {
      if (seen === undefined) { seen = await repo.latestPluginEnableRequest(db); return; }
      for (const r of await repo.pluginEnableRequestsSince(db, seen)) {
        seen = r.requestedAt;
        const p = listLoadedPlugins().find((x) => x.name === r.name && x.mode === "isolated");
        if (p?.health?.disabled) enablePlugin(r.name);
      }
    } catch (e) { onError(e as Error); } finally { polling = false; }
  };
  void poll();
  const poller = setInterval(() => void poll(), o.pollMs ?? 10_000);
  poller.unref();
  const flush = () => (writing = writing.then(() => repo.reportPluginStatus(db, processId, pluginStatusRows(listLoadedPlugins(), kind))).catch((e: Error) => onError(e)));
  const off = onPluginHealthChange(() => {
    if (timer) return;
    timer = setTimeout(() => { timer = null; void flush(); }, 1000);
    timer.unref();
  });
  return {
    flush,
    async stop(clear = false) {
      off();
      clearInterval(poller);
      if (timer) { clearTimeout(timer); timer = null; }
      await writing;
      if (clear) await repo.clearPluginStatus(db, processId).catch((e: Error) => onError(e));
    },
  };
}
