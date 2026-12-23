/**
 * Runs tests/fixtures/anthropic-mock.ts as a standalone local server, for trying the AI settings
 * page without an Anthropic account: start it, then start SiteSense with
 * SITESENSE_ANTHROPIC_BASE_URL=<printed origin>. Accepts one key, given as --key (default: the
 * test key). Development only; it never contacts Anthropic.
 *
 *   node --import tsx scripts/anthropic-mock-server.ts [--key sk-ant-...]
 */
import { startAnthropicMock } from "../tests/fixtures/anthropic-mock";

const i = process.argv.indexOf("--key");
const m = await startAnthropicMock(i > 0 ? { key: process.argv[i + 1] } : {});
console.log(`READY ${m.origin}`);
const stop = async () => { await m.close(); process.exit(0); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
