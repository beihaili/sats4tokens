// EPay protocol, as spoken by new-api via github.com/Calcium-Ion/go-epay.
//
// Signature: drop `sign`, `sign_type` and empty values → sort keys → "k=v&k=v" (raw values,
// no URL-encoding) → append the merchant key → MD5 hex. Both directions use the same rule:
//   new-api → us:  POST /submit.php   (pid, type, out_trade_no, notify_url, return_url, name, money, device, sign…)
//   us → new-api:  GET notify_url     (pid, trade_no, out_trade_no, type, name, money, trade_status, sign…)
import { createHash, timingSafeEqual } from 'node:crypto';

export type Params = Record<string, string>;

const DISALLOWED_DELIMITER_RE = /[&=\0\r\n]/;

/** The exact string that gets hashed (exported for tests and debugging). Rejects '&', '=', and control-char smuggling. */
export function signingString(params: Params): string {
  const keys = Object.keys(params).sort();
  const pairs: string[] = [];
  for (const k of keys) {
    if (k === 'sign' || k === 'sign_type') continue;
    const v = params[k];
    if (v === '' || v === undefined) continue;
    if (!k) throw new Error('EPay parameter key must not be empty');
    if (typeof v !== 'string') throw new Error('EPay parameter value must be a string');
    if (DISALLOWED_DELIMITER_RE.test(k) || DISALLOWED_DELIMITER_RE.test(v)) {
      throw new Error('EPay parameter keys and values must not contain "&", "=", NUL, CR, or LF delimiters');
    }
    pairs.push(`${k}=${v}`);
  }
  return pairs.join('&');
}

function hasValidKey(key: string): boolean {
  return typeof key === 'string' && key.trim().length > 0;
}

export function sign(params: Params, key: string): string {
  if (!hasValidKey(key)) throw new Error('EPay merchant key must not be empty');
  return createHash('md5').update(signingString(params) + key).digest('hex');
}

/** Returns a copy with `sign` and `sign_type=MD5` added. */
export function signed(params: Params, key: string): Params {
  return { ...params, sign: sign(params, key), sign_type: 'MD5' };
}

/** Constant-time check of `params.sign`. Fails closed (false) on empty key, malformed or delimiter-smuggled params. */
export function verify(params: Params, key: string): boolean {
  if (!hasValidKey(key)) return false;
  if (typeof params.sign !== 'string' || !params.sign) return false;
  let want: Buffer;
  try {
    want = Buffer.from(sign(params, key));
  } catch {
    return false;
  }
  const got = Buffer.from(params.sign.toLowerCase());
  return got.length === want.length && timingSafeEqual(got, want);
}
