/**
 * Persists this process's plugin decisions and isolated-plugin health to `plugin_status`, so the app
 * and the API can show them for every process (web, workers, CLI). Health changes are written at most
 * once a second.
 */
import * as repo from "@sitesense/database";
import { listLoadedPlugins, onPluginHealthChange, pluginStatusRows } from "@sitesense/plugins";

type Db = repo.Db;

export interface PluginStatusReporter {
  /** Writes the current state now. */
  flush(): Promise<void>;
  /** Stops listening; with `clear`, removes this process's rows. */
  stop(clear?: boolean): Promise<void>;
}

export function startPluginStatusReporting(db: Db, processId: string, kind: "web" | "worker" | "cli", onError: (e: Error) => void = () => undefined): PluginStatusReporter {
  let timer: NodeJS.Timeout | null = null;
  let writing: Promise<void> = Promise.resolve();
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
      if (timer) { clearTimeout(timer); timer = null; }
      await writing;
      if (clear) await repo.clearPluginStatus(db, processId).catch((e: Error) => onError(e));
    },
  };
}
