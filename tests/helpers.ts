import { bootstrap, createProject, createWebsite, migrate, openDatabase, type DbHandle } from "@sitesense/database";

export async function freshDb(): Promise<DbHandle> {
  const h = await openDatabase("memory://");
  await migrate(h.db);
  return h;
}

export async function seedWorkspace(h: DbHandle, email = `owner-${Math.random().toString(36).slice(2)}@example.test`) {
  const b = await bootstrap(h.db, { organization: "Org", workspace: "Main", email, name: "Owner", password: "correct horse battery" });
  const project = await createProject(h.db, b.workspace.id, "Site");
  return { ...b, project };
}

export { createWebsite };
