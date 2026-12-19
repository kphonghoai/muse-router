import { REDACTED_VALUE, SecretRedactor } from '../logger.ts';
import { extractCookieSecretValues } from '../pool/cookie-parser.ts';
import type { AccountCookies, AccountRecord } from '../pool/types.ts';
import {
  type UpstreamClient,
  createSessionPingerFromUpstream,
} from '../upstream/upstream-client.ts';
import type { KeepAlivePingResult, SessionPinger } from './session-pinger.ts';

/** Configuration options accepted by {@link MuseSessionPinger}. */
export interface MuseSessionPingerOptions {
  readonly upstreamClient: UpstreamClient;
  readonly redactor?: SecretRedactor;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scrubPingMessage(
  rawMessage: string,
  redactor: SecretRedactor,
  cookies: AccountCookies,
): string {
  let scrubbed = redactor.redactString(rawMessage);
  const secrets = extractCookieSecretValues(cookies).sort(
    (left, right) => right.length - left.length,
  );

  for (const secret of secrets) {
    scrubbed = scrubbed.replace(new RegExp(escapeRegExp(secret), 'g'), REDACTED_VALUE);
  }
  return scrubbed;
}

/**
 * Production {@link SessionPinger} backed by {@link UpstreamClient.pingSession}
 * (via {@link createSessionPingerFromUpstream}) with defensive secret redaction
 * and safe error normalization so a single misconfigured account never aborts a cycle.
 */
export class MuseSessionPinger implements SessionPinger {
  private readonly delegate: SessionPinger;
  private readonly redactor: SecretRedactor;

  constructor(options: MuseSessionPingerOptions) {
    this.delegate = createSessionPingerFromUpstream(options.upstreamClient);
    this.redactor = options.redactor ?? new SecretRedactor();
  }

  /** Pings the target account's upstream session through its configured `proxyId` route. */
  async ping(account: AccountRecord): Promise<KeepAlivePingResult> {
    try {
      const result = await this.delegate.ping(account);
      if (result.message === undefined) {
        return result;
      }
      return {
        ...result,
        message: scrubPingMessage(result.message, this.redactor, account.cookies),
      };
    } catch (error: unknown) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      return {
        status: 'error',
        message: scrubPingMessage(rawMessage, this.redactor, account.cookies),
      };
    }
  }
}

/**
 * Creates a {@link MuseSessionPinger} backed by the given {@link UpstreamClient}.
 */
export function createMuseSessionPinger(
  upstreamClient: UpstreamClient,
  redactor?: SecretRedactor,
): MuseSessionPinger {
  return new MuseSessionPinger({
    upstreamClient,
    redactor,
  });
}
