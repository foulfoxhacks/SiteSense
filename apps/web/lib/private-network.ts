import { instanceAllowsPrivateNetwork } from "@sitesense/core";

/** Refusal for a new private-network opt-in while the server does not allow them; null when allowed or not requested. */
export function privateOptInRefusal(requested: boolean): string | null {
  if (!requested || instanceAllowsPrivateNetwork()) return null;
  return "Private-network targets are turned off on this SiteSense server. The operator can allow them with SITESENSE_ALLOW_PRIVATE_NETWORK=1.";
}

/** How a stored opt-in is shown: it only has an effect while the server allows private networks. */
export function privateNetworkBadge(): string {
  return instanceAllowsPrivateNetwork() ? "private network allowed" : "private network requested (off on this server, so it has no effect)";
}
