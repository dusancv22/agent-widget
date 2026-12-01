/** Longest web address offered as a link. */
const MAX_ADDRESS_CHARS = 2000;

/**
 * A web address that may be opened from a screen, in its normal form, or undefined.
 *
 * Addresses come from what an agent wrote, so they are untrusted. Only `http` and `https` pass:
 * other kinds (`file:`, `vscode:`, `javascript:`) could start programs or run code. An address
 * with a user name or password is refused too, because `https://bank.com@evil.com` goes to
 * evil.com. The page uses this to decide what is a link, and the desktop shell checks again
 * before opening one. Pure.
 */
export function webAddress(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > MAX_ADDRESS_CHARS || !/^https?:\/\//i.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    if (url.username || url.password) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}
