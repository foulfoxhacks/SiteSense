/**
 * Runs the local Mastodon mock for trying PublishPilot without a real account. Connect it on the
 * PublishPilot page with "on my own network" ticked. Posts it receives are printed; nothing reaches a
 * real instance.
 */
import { MASTODON_TOKEN, startMastodonMock } from "../tests/fixtures/mastodon-mock";

const m = await startMastodonMock();
let seen = 0;
setInterval(() => { for (const s of m.statuses.slice(seen)) console.log(`POST status ${s.id} (${s.visibility}, key ${s.idempotencyKey}): ${s.status}`); seen = m.statuses.length; }, 500);
console.log(`READY instance ${m.origin}`);
console.log(`Access token ${MASTODON_TOKEN}`);
