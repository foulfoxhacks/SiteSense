import { trackingScriptResponse } from "@sitesense/conversion-pilot/ingest";

/** The ConversionPilot tracking script, loadable from any website (docs/conversions.md). */
export function GET() {
  return trackingScriptResponse();
}
