import { createHmac } from 'node:crypto';

/**
 * The caller's address, signed for the API (its unknown-key limiter counts the caller, not this layer: through the
 * private binding the API cannot see the caller). A purpose key derived from the deployment's signing secret, over
 * "address|unix minute" (service/accounts/apikeys.py signed_sender checks it, within two minutes). No secret (a local
 * layer): no header, and the API falls back to what it sees.
 */
export function senderHeaders(address: string | undefined, secret = process.env.VISION_INTERNAL_SECRET,
                              now = Date.now()): Record<string, string> {
  if (!address || !secret) return {};
  const key = createHmac('sha256', secret).update('heatshot-sender-v1').digest();
  const value = `${address}|${Math.floor(now / 60_000)}`;
  return { 'x-heatshot-sender': value, 'x-heatshot-sender-sig': createHmac('sha256', key).update(value).digest('hex') };
}
