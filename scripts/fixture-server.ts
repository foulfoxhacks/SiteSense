/** Serves the deliberately flawed test website on 127.0.0.1:<port> for manual CLI/UI testing. */
import { startFixtureSite } from "../tests/fixtures/site";
const site = await startFixtureSite();
console.log(`fixture site: ${site.origin}`);
