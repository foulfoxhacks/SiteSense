/**
 * Transports. stdio: one connection, authenticated once with the API key in SITESENSE_API_KEY.
 * HTTP (Streamable HTTP, stateless): every request carries its own Bearer API key; the caller
 * verifies it and passes the result as authInfo, and each request gets its own server instance.
 */
import { createMcpHandler, type AuthInfo } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import type { Transport } from "@modelcontextprotocol/server";
import type { Db } from "@sitesense/database";
import { authenticateApiKey, createSiteSenseMcpServer, type McpAuth } from "./server";

export async function startStdioServer(db: Db, apiKey: string, opts: { secretKey?: string; transport?: Transport } = {}) {
  const auth = await authenticateApiKey(db, apiKey);
  if (!auth) throw new Error("SITESENSE_API_KEY is missing, invalid or revoked.");
  return serveStdio(() => createSiteSenseMcpServer(db, auth, { transport: "stdio", secretKey: opts.secretKey }), { transport: opts.transport });
}

/** authInfo as produced by the HTTP route after verifying the key; the token itself is never kept. */
export const toAuthInfo = (a: McpAuth): AuthInfo => ({ token: "verified", clientId: a.keyId, scopes: a.scopes, extra: { workspaceId: a.workspaceId } });

export function createHttpHandler(getDb: () => Promise<Db>, opts: { secretKey?: string } = {}) {
  return createMcpHandler(async (ctx) => {
    const info = ctx.authInfo;
    const workspaceId = info?.extra?.workspaceId;
    if (!info || typeof workspaceId !== "string") throw new Error("Unauthenticated MCP request reached the server factory");
    return createSiteSenseMcpServer(await getDb(), { workspaceId, keyId: info.clientId, scopes: info.scopes }, { transport: "http", secretKey: opts.secretKey });
  });
}
