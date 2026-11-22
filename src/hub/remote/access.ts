import crypto from 'node:crypto';

/**
 * Checks Cloudflare Access's proof of login.
 *
 * When the phone reaches the hub through the Cloudflare Tunnel, Cloudflare Access has already
 * made the user sign in, and it adds a signed token (a JWT) to every request in the
 * `Cf-Access-Jwt-Assertion` header. The hub does not take the tunnel's word for it: it checks
 * the token's RS256 signature against the team's public keys
 * (`https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`), and that the token was made
 * for this application (`aud`), by this team (`iss`), and is still valid. Only then does it
 * look at who signed in.
 */

export const ACCESS_HEADER = 'cf-access-jwt-assertion';

/** Cloudflare Access settings of the application in front of the phone door. */
export interface AccessSettings {
  /** The team's Access domain, such as `yourteam.cloudflareaccess.com`. */
  teamDomain: string;
  /** The application's audience tag (AUD), from the Access application's settings. */
  audience: string;
}

/** Who signed in, according to a valid token. */
export interface AccessIdentity {
  email: string;
  subject: string;
  /** When the login token stops being valid, in milliseconds since 1970. */
  expiresAt: number;
}

/** The parts of a public key in JWK form that are used. */
export interface AccessKey {
  kid?: string;
  kty?: string;
  n?: string;
  e?: string;
}

/** Allowed difference between this computer's clock and Cloudflare's. */
const CLOCK_SKEW_S = 60;
const MAX_TOKEN_LENGTH = 8192;
/** Public keys are fetched again after this long, or sooner when a token names an unknown key. */
const KEYS_MAX_AGE_MS = 60 * 60 * 1000;
/** Never fetch the keys more often than this, whatever tokens arrive. */
const KEYS_MIN_INTERVAL_MS = 60 * 1000;

function decodePart(part: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The key id a token says it was signed with, or undefined for a malformed token. */
export function tokenKeyId(token: string): string | undefined {
  const kid = decodePart(token.split('.')[0] ?? '')?.kid;
  return typeof kid === 'string' ? kid : undefined;
}

/**
 * Checks one token against known public keys. Pure apart from the signature check.
 * @returns who signed in, or undefined when anything about the token is wrong
 */
export function verifyAccessToken(token: unknown, keys: readonly AccessKey[], settings: AccessSettings, now: number): AccessIdentity | undefined {
  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return undefined;
  const parts = token.split('.');
  if (parts.length !== 3) return undefined;
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  const header = decodePart(headerPart);
  // Only RS256 is accepted, so a token cannot pick a weaker method (or "none") for itself.
  if (!header || header.alg !== 'RS256' || typeof header.kid !== 'string') return undefined;
  const jwk = keys.find((key) => key.kid === header.kid && key.kty === 'RSA' && typeof key.n === 'string' && typeof key.e === 'string');
  if (!jwk) return undefined;

  let valid = false;
  try {
    const publicKey = crypto.createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' });
    valid = crypto.verify('RSA-SHA256', Buffer.from(`${headerPart}.${payloadPart}`), publicKey, Buffer.from(signaturePart, 'base64url'));
  } catch {
    valid = false;
  }
  if (!valid) return undefined;

  const claims = decodePart(payloadPart);
  if (!claims) return undefined;
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(settings.audience)) return undefined;
  if (claims.iss !== `https://${settings.teamDomain}`) return undefined;
  const seconds = now / 1000;
  if (typeof claims.exp !== 'number' || claims.exp < seconds - CLOCK_SKEW_S) return undefined;
  if (typeof claims.nbf === 'number' && claims.nbf > seconds + CLOCK_SKEW_S) return undefined;
  if (typeof claims.iat === 'number' && claims.iat > seconds + CLOCK_SKEW_S) return undefined;
  // A person signs in here. Service tokens, which have no email, are not accepted.
  const email = claims.email;
  if (typeof email !== 'string' || email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(email)) return undefined;
  return { email: email.toLowerCase(), subject: typeof claims.sub === 'string' ? claims.sub.slice(0, 200) : '', expiresAt: claims.exp * 1000 };
}

/**
 * Checks tokens, keeping the team's public keys up to date.
 */
export class AccessVerifier {
  private keys: AccessKey[] = [];
  private fetchedAt = 0;
  private lastAttempt = 0;
  private loading: Promise<void> | undefined;

  constructor(
    private readonly settings: AccessSettings,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
    private readonly log: (message: string) => void = () => undefined,
  ) {}

  /** Where the team publishes its public keys. */
  get certsUrl(): string {
    return `https://${this.settings.teamDomain}/cdn-cgi/access/certs`;
  }

  /** Checks the token from a request header. Never throws. */
  async verify(token: string | undefined): Promise<AccessIdentity | undefined> {
    if (!token || token.length > MAX_TOKEN_LENGTH) return undefined;
    const now = this.now();
    if (this.keys.length === 0 || now - this.fetchedAt > KEYS_MAX_AGE_MS) await this.refresh();
    const kid = tokenKeyId(token);
    // Cloudflare rotates its keys: a token signed with a key not seen yet triggers one refresh.
    if (kid && !this.keys.some((key) => key.kid === kid)) await this.refresh();
    return verifyAccessToken(token, this.keys, this.settings, this.now());
  }

  private refresh(): Promise<void> {
    if (this.loading) return this.loading;
    if (this.now() - this.lastAttempt < KEYS_MIN_INTERVAL_MS) return Promise.resolve();
    this.lastAttempt = this.now();
    this.loading = (async () => {
      try {
        // Only Cloudflare's own answer counts: a redirect elsewhere is an error, not a new source of keys.
        const response = await this.fetchImpl(this.certsUrl, { signal: AbortSignal.timeout(5000), redirect: 'error' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const text = await response.text();
        if (text.length > 64 * 1024) throw new Error('answer too large');
        const data = JSON.parse(text) as { keys?: unknown };
        const keys = (Array.isArray(data.keys) ? data.keys : [])
          .filter((key): key is AccessKey => Boolean(key) && typeof key === 'object' && (key as AccessKey).kty === 'RSA' && typeof (key as AccessKey).kid === 'string')
          .slice(0, 10);
        if (keys.length === 0) throw new Error('no RSA keys');
        this.keys = keys;
        this.fetchedAt = this.now();
      } catch (error) {
        this.log(`could not read the Cloudflare Access keys: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        this.loading = undefined;
      }
    })();
    return this.loading;
  }
}
