"use client";
/** Submits on change; the plain Switch button remains for no-JS use via <noscript>. */
export function WorkspaceSelect({ current, workspaces }: { current: string; workspaces: Array<{ id: string; name: string }> }) {
  return (
    <>
      <label htmlFor="ws" className="sr-only">Workspace</label>
      <select id="ws" name="workspaceId" defaultValue={current} onChange={(e) => e.currentTarget.form?.requestSubmit()}
        className="h-8 max-w-[110px] rounded border border-line bg-surface px-2 text-[13px] sm:max-w-[180px]">
        {workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
      </select>
    </>
  );
}
