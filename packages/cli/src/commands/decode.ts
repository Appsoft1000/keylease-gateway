import { renderError } from '../error-renderer.js';
import type { CliIo } from '../index.js';
import { parseSessionToken, TokenVerificationError } from '../token.js';

export interface DecodeArgs {
  /** Raw `kls1` session bearer token passed as a positional argument. */
  token: string;
  json: boolean;
}

function formatTime(unixSeconds: number): string {
  const date = new Date(unixSeconds * 1000);
  return Number.isNaN(date.getTime()) ? String(unixSeconds) : date.toISOString();
}

/**
 * `keylease decode-token <token> [--json]`
 *
 * Prints the payload claims of a `kls1` session token **without** verifying
 * its signature, so developers debugging a 401 can see the lease id and
 * expiry offline. Every output is labelled as unverified, and the signature
 * segment and the raw token are never printed.
 */
export async function decodeCommand(args: DecodeArgs, io: CliIo): Promise<number> {
  let payload: ReturnType<typeof parseSessionToken>['payload'];
  try {
    payload = parseSessionToken(args.token).payload;
  } catch (error) {
    if (error instanceof TokenVerificationError) {
      renderError(error, io, args.json);
      return 1;
    }
    throw error;
  }

  if (args.json) {
    io.out(JSON.stringify({ unverified: true, claims: payload }, null, 2));
    return 0;
  }

  io.out('Unverified session token claims (signature NOT verified)');
  io.out(`  lease id   : ${payload.lease_id}`);
  io.out(`  consumer   : ${payload.consumer}`);
  if (payload.service !== undefined) io.out(`  service    : ${payload.service}`);
  io.out(`  issued at  : ${formatTime(payload.iat)}`);
  io.out(`  expires at : ${formatTime(payload.exp)}`);
  return 0;
}
