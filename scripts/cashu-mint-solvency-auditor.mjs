#!/usr/bin/env node
// Deterministic Offline Cashu Mint Solvency, Double-Spend, and Concentration Auditor.
// Zero external dependencies, ESM Node.js >= 20, exact BigInt satoshi math (zero floats),
// strict O(n) iterative JSON preflight, fail-closed file descriptors, and zero secret echo.

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export const MAX_INPUT_BYTES = 1_048_576;
export const MAX_JSON_DEPTH = 64;
export const CONCENTRATION_FLOOR_SATS = 100_000n;
export const CONCENTRATION_CAP_BPS = 4_000n;
export const BPS_DENOMINATOR = 10_000n;
export const DEFAULT_MAX_HOT_FLOAT_SATS = 500_000n;
export const REQUIRED_HEALTHY_MINT_QUORUM = 2;
export const SCHEMA_VERSION = 1;
export const EXPECTED_BRAND = "sats4tokens.com";
export const MAX_SATOSHI_DIGITS = 64;
export const MAX_ID_LENGTH = 256;
export const MAX_OPAQUE_PROOF_FIELD_BYTES = 16_384;

const SATOSHI_RE = /^(?:0|[1-9][0-9]*)$/;
const HEX4_RE = /^[0-9a-fA-F]{4}$/;
const SINGLE_ESCAPES = new Set(['"', "\\", "/", "b", "f", "n", "r", "t"]);

// Linear-time redaction and forbidden-metadata patterns (zero nested quantifiers).
const CASHU_TOKEN_RE = /cashu[AB][A-Za-z0-9_-]+/;
const URI_SCHEME_RE = /(?:nostr\+walletconnect|walletconnect|nwc|lightning|lndconnect|https?|wss?):\/\//i;
const INVOICE_RE = /\b(?:lnbc|lntb|lnbcrt|lnurl)[0-9a-z]{10,}\b/i;
const MACAROON_PREFIX_RE = /\bmacaroon\b|AgE[A-Za-z0-9+/=_-]{16,}|0201[0-9a-f]{16,}/i;
const HEX_RUN_64_RE = /[0-9a-f]{64,}/gi;
const HEX_ALPHA_RE = /[a-f]/i;
const HEX_Y_POINT_RE = /^(?:0[23][0-9a-fA-F]{64}|04[0-9a-fA-F]{128}|[0-9a-fA-F]{64})$/;
const CJK_OR_FULLWIDTH_RE = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]|\p{Script=Han}/u;
const CURRENCY_TEXT_RE = /\b(?:USD|EUR|GBP|JPY|CHF|CAD|AUD|FIAT|CNY|RMB)\b|[$€£¥]/i;

const MACOS_ROOT_ALIASES = new Map([
  ["/tmp", new Set(["private/tmp", "/private/tmp"])],
  ["/var", new Set(["private/var", "/private/var"])],
  ["/etc", new Set(["private/etc", "/private/etc"])],
]);

function containsMacaroonOrHexSecret(text) {
  if (MACAROON_PREFIX_RE.test(text)) {
    return true;
  }
  HEX_RUN_64_RE.lastIndex = 0;
  let match;
  while ((match = HEX_RUN_64_RE.exec(text)) !== null) {
    if (HEX_ALPHA_RE.test(match[0])) {
      HEX_RUN_64_RE.lastIndex = 0;
      return true;
    }
  }
  HEX_RUN_64_RE.lastIndex = 0;
  return false;
}

function assertValidMaxBytes(maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_INPUT_BYTES) {
    throw new SanitizedAuditError("INVALID_ARGUMENTS");
  }
}

const TOP_LEVEL_KEYS = new Set([
  "schema_version",
  "brand",
  "policy",
  "mints",
  "active_keysets",
  "frozen_keyset_ids",
  "pending_inbound_paid_quotes",
  "pending_outbound_melt_quotes",
  "unspent_proofs",
  "spent_proof_y_points",
]);

const REQUIRED_TOP_LEVEL_KEYS = [
  "schema_version",
  "brand",
  "mints",
  "active_keysets",
  "frozen_keyset_ids",
  "pending_inbound_paid_quotes",
  "pending_outbound_melt_quotes",
  "unspent_proofs",
  "spent_proof_y_points",
];

const POLICY_KEYS = new Set(["max_hot_float_sats"]);

const MINT_KEYS = new Set([
  "mint_id",
  "state",
  "confirmed_proof_balance_sats",
  "customer_change_liabilities_sats",
  "safety_reserve_sats",
  "max_hot_float_sats",
]);

const KEYSET_KEYS = new Set(["keyset_id", "mint_id"]);
const QUOTE_KEYS = new Set(["quote_id", "mint_id", "amount_sats"]);
const PROOF_KEYS = new Set(["secret", "y_point", "amount_sats", "keyset_id", "mint_id"]);

const FORBIDDEN_FIELD_NAMES = new Set([
  "fiat",
  "currency",
  "exchange_rate",
  "price",
  "invoice",
  "bolt11",
  "macaroon",
  "nwc_uri",
  "wallet_uri",
  "token",
  "cashuA",
  "cashuB",
  "email",
  "phone",
  "debug",
]);

export class SanitizedAuditRangeError extends RangeError {
  constructor(code) {
    const safeCode = String(code);
    super(safeCode);
    this.name = "RangeError";
    this.code = safeCode;
    this.exitCode = 2;
  }
}

export class SanitizedAuditError extends Error {
  constructor(code) {
    const safeCode = String(code);
    super(safeCode);
    this.name = "SanitizedAuditError";
    this.code = safeCode;
    this.exitCode = 2;
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertExactAllowedKeys(obj, allowedSet, requiredList = null) {
  const keys = Object.keys(obj);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    if (FORBIDDEN_FIELD_NAMES.has(k)) {
      throw new SanitizedAuditError("FORBIDDEN_FIELD");
    }
    if (!allowedSet.has(k)) {
      throw new SanitizedAuditError("UNKNOWN_FIELD");
    }
  }
  if (requiredList !== null) {
    for (let i = 0; i < requiredList.length; i += 1) {
      if (!Object.hasOwn(obj, requiredList[i])) {
        throw new SanitizedAuditError("MISSING_REQUIRED_FIELD");
      }
    }
  } else if (keys.length !== allowedSet.size) {
    throw new SanitizedAuditError("MISSING_REQUIRED_FIELD");
  }
}

function validateIdentifierString(value, code = "INVALID_IDENTIFIER") {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_ID_LENGTH) {
    throw new SanitizedAuditError(code);
  }
  for (let i = 0; i < value.length; i += 1) {
    const cc = value.charCodeAt(i);
    if (cc < 0x20 || cc === 0x7f || cc > 0x7e) {
      throw new SanitizedAuditError(code);
    }
  }
  if (
    CASHU_TOKEN_RE.test(value) ||
    URI_SCHEME_RE.test(value) ||
    INVOICE_RE.test(value) ||
    containsMacaroonOrHexSecret(value) ||
    CJK_OR_FULLWIDTH_RE.test(value) ||
    CURRENCY_TEXT_RE.test(value)
  ) {
    throw new SanitizedAuditError("FORBIDDEN_DATA_IN_IDENTIFIER");
  }
  return value;
}

function validateOpaqueProofString(value, code = "INVALID_PROOF_FIELD") {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    throw new SanitizedAuditError(code);
  }
  if (Buffer.byteLength(value, "utf8") > MAX_OPAQUE_PROOF_FIELD_BYTES) {
    throw new SanitizedAuditError(code);
  }
  return value;
}

function validateYPointString(value, code = "INVALID_Y_POINT") {
  if (typeof value !== "string" || value.length === 0) {
    throw new SanitizedAuditError(code);
  }
  if (Buffer.byteLength(value, "utf8") > MAX_OPAQUE_PROOF_FIELD_BYTES) {
    throw new SanitizedAuditError(code);
  }
  for (let i = 0; i < value.length; i += 1) {
    const cc = value.charCodeAt(i);
    if (cc < 0x21 || cc > 0x7e) {
      throw new SanitizedAuditError(code);
    }
  }
  return HEX_Y_POINT_RE.test(value) ? value.toLowerCase() : value;
}

export function parseSatoshiString(value) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_SATOSHI_DIGITS ||
    !SATOSHI_RE.test(value)
  ) {
    throw new SanitizedAuditError("INVALID_SATOSHI_AMOUNT");
  }
  return BigInt(value);
}

function decodeJsonStringSlice(slice) {
  const parts = [];
  let start = 0;
  let i = 0;
  const len = slice.length;

  while (i < len) {
    if (slice.charCodeAt(i) !== 0x5c) {
      i += 1;
      continue;
    }
    if (i > start) {
      parts.push(slice.slice(start, i));
    }
    i += 1;
    const esc = slice[i];
    if (esc === '"' || esc === "\\" || esc === "/") {
      parts.push(esc);
      i += 1;
    } else if (esc === "b") {
      parts.push("\b");
      i += 1;
    } else if (esc === "f") {
      parts.push("\f");
      i += 1;
    } else if (esc === "n") {
      parts.push("\n");
      i += 1;
    } else if (esc === "r") {
      parts.push("\r");
      i += 1;
    } else if (esc === "t") {
      parts.push("\t");
      i += 1;
    } else if (esc === "u") {
      const cp = parseInt(slice.slice(i + 1, i + 5), 16);
      parts.push(String.fromCharCode(cp));
      i += 5;
    } else {
      throw new SanitizedAuditError("INVALID_JSON");
    }
    start = i;
  }

  if (start < len) {
    parts.push(slice.slice(start));
  }
  return parts.join("");
}

function assertValidMaxDepth(maxDepth) {
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 1 || maxDepth > MAX_JSON_DEPTH) {
    throw new SanitizedAuditError("INVALID_ARGUMENTS");
  }
}

function assertSafeFilePathNoTraversalOrParentSymlinks(filePath) {
  if (typeof filePath !== "string" || filePath.length === 0 || filePath.includes("\0")) {
    throw new SanitizedAuditError("INVALID_ARGUMENTS");
  }
  const rawSegments = filePath.split(/[\\/]+/);
  for (let i = 0; i < rawSegments.length; i += 1) {
    if (rawSegments[i] === "..") {
      throw new SanitizedAuditError("PATH_TRAVERSAL_FORBIDDEN");
    }
  }
  if (filePath.endsWith("/") || filePath.endsWith("\\")) {
    throw new SanitizedAuditError("NON_REGULAR_FILE");
  }

  const resolvedParent = path.dirname(path.resolve(filePath));
  const parts = resolvedParent.split(path.sep).filter((p) => p.length > 0);
  let current = path.parse(resolvedParent).root || "/";

  for (let i = 0; i < parts.length; i += 1) {
    current = current === path.sep ? `${path.sep}${parts[i]}` : path.join(current, parts[i]);
    let st;
    try {
      st = fs.lstatSync(current);
    } catch {
      throw new SanitizedAuditError("INPUT_READ_ERROR");
    }
    if (st.isSymbolicLink()) {
      const allowedTargets = process.platform === "darwin" ? MACOS_ROOT_ALIASES.get(current) : undefined;
      if (allowedTargets) {
        let target;
        try {
          target = fs.readlinkSync(current);
        } catch {
          throw new SanitizedAuditError("SYMLINK_FORBIDDEN");
        }
        if (allowedTargets.has(target)) {
          const canonicalAlias = target.startsWith("/") ? target : path.join("/", target);
          let targetStat;
          try {
            targetStat = fs.lstatSync(canonicalAlias);
          } catch {
            throw new SanitizedAuditError("SYMLINK_FORBIDDEN");
          }
          if (targetStat.isDirectory() && !targetStat.isSymbolicLink()) {
            continue;
          }
        }
      }
      throw new SanitizedAuditError("SYMLINK_FORBIDDEN");
    }
    if (!st.isDirectory()) {
      throw new SanitizedAuditError("INPUT_READ_ERROR");
    }
  }
}

export function preflightScanJson(rawJson, maxDepth = MAX_JSON_DEPTH) {
  if (typeof rawJson !== "string") {
    throw new SanitizedAuditError("INVALID_JSON");
  }
  assertValidMaxDepth(maxDepth);

  const len = rawJson.length;
  let i = 0;

  const skipWhitespace = () => {
    while (i < len) {
      const c = rawJson.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
        i += 1;
      } else {
        break;
      }
    }
  };

  const scanString = (materialize) => {
    if (rawJson.charCodeAt(i) !== 0x22) {
      throw new SanitizedAuditError("INVALID_JSON");
    }
    i += 1;
    const contentStart = i;
    let hasEscape = false;

    while (i < len) {
      const code = rawJson.charCodeAt(i);
      if (code === 0x22) {
        const contentEnd = i;
        i += 1;
        if (!materialize) {
          return "";
        }
        const slice = rawJson.slice(contentStart, contentEnd);
        return hasEscape ? decodeJsonStringSlice(slice) : slice;
      }

      if (code < 0x20) {
        throw new SanitizedAuditError("INVALID_JSON");
      }

      if (code === 0x5c) {
        hasEscape = true;
        i += 1;
        if (i >= len) {
          throw new SanitizedAuditError("INVALID_JSON");
        }
        const esc = rawJson[i];
        if (SINGLE_ESCAPES.has(esc)) {
          i += 1;
          continue;
        }
        if (esc === "u") {
          const hex = rawJson.slice(i + 1, i + 5);
          if (!HEX4_RE.test(hex)) {
            throw new SanitizedAuditError("INVALID_JSON");
          }
          const cp = parseInt(hex, 16);
          i += 5;

          if (cp >= 0xd800 && cp <= 0xdbff) {
            if (rawJson[i] !== "\\" || rawJson[i + 1] !== "u") {
              throw new SanitizedAuditError("INVALID_JSON");
            }
            const hex2 = rawJson.slice(i + 2, i + 6);
            if (!HEX4_RE.test(hex2)) {
              throw new SanitizedAuditError("INVALID_JSON");
            }
            const cp2 = parseInt(hex2, 16);
            if (cp2 < 0xdc00 || cp2 > 0xdfff) {
              throw new SanitizedAuditError("INVALID_JSON");
            }
            i += 6;
          } else if (cp >= 0xdc00 && cp <= 0xdfff) {
            throw new SanitizedAuditError("INVALID_JSON");
          }
          continue;
        }
        throw new SanitizedAuditError("INVALID_JSON");
      }

      if (code >= 0xd800 && code <= 0xdbff) {
        const nextCode = rawJson.charCodeAt(i + 1);
        if (!(nextCode >= 0xdc00 && nextCode <= 0xdfff)) {
          throw new SanitizedAuditError("INVALID_JSON");
        }
        i += 2;
        continue;
      }

      if (code >= 0xdc00 && code <= 0xdfff) {
        throw new SanitizedAuditError("INVALID_JSON");
      }

      i += 1;
    }

    throw new SanitizedAuditError("INVALID_JSON");
  };

  const scanNumber = () => {
    if (rawJson.charCodeAt(i) === 0x2d) {
      i += 1;
    }
    if (i >= len) {
      throw new SanitizedAuditError("INVALID_JSON");
    }
    const first = rawJson.charCodeAt(i);
    if (!(first >= 0x30 && first <= 0x39)) {
      throw new SanitizedAuditError("INVALID_JSON");
    }
    if (first === 0x30) {
      i += 1;
      const next = rawJson.charCodeAt(i);
      if (next >= 0x30 && next <= 0x39) {
        throw new SanitizedAuditError("INVALID_JSON");
      }
    } else {
      while (i < len) {
        const d = rawJson.charCodeAt(i);
        if (d >= 0x30 && d <= 0x39) {
          i += 1;
        } else {
          break;
        }
      }
    }

    if (i < len && rawJson.charCodeAt(i) === 0x2e) {
      i += 1;
      if (i >= len) {
        throw new SanitizedAuditError("INVALID_JSON");
      }
      const fracFirst = rawJson.charCodeAt(i);
      if (!(fracFirst >= 0x30 && fracFirst <= 0x39)) {
        throw new SanitizedAuditError("INVALID_JSON");
      }
      while (i < len) {
        const d = rawJson.charCodeAt(i);
        if (d >= 0x30 && d <= 0x39) {
          i += 1;
        } else {
          break;
        }
      }
    }

    if (i < len) {
      const exp = rawJson.charCodeAt(i);
      if (exp === 0x65 || exp === 0x45) {
        i += 1;
        if (i < len) {
          const sign = rawJson.charCodeAt(i);
          if (sign === 0x2b || sign === 0x2d) {
            i += 1;
          }
        }
        if (i >= len) {
          throw new SanitizedAuditError("INVALID_JSON");
        }
        const expFirst = rawJson.charCodeAt(i);
        if (!(expFirst >= 0x30 && expFirst <= 0x39)) {
          throw new SanitizedAuditError("INVALID_JSON");
        }
        while (i < len) {
          const d = rawJson.charCodeAt(i);
          if (d >= 0x30 && d <= 0x39) {
            i += 1;
          } else {
            break;
          }
        }
      }
    }
  };

  const stack = [];
  let rootSeen = false;
  let mode = "VALUE";

  while (true) {
    if (mode === "VALUE") {
      skipWhitespace();
      if (i >= len) {
        throw new SanitizedAuditError("INVALID_JSON");
      }
      const code = rawJson.charCodeAt(i);

      if (code === 0x7b) {
        if (stack.length + 1 > maxDepth) {
          throw new SanitizedAuditRangeError("JSON_DEPTH_EXCEEDED");
        }
        i += 1;
        skipWhitespace();
        if (i < len && rawJson.charCodeAt(i) === 0x7d) {
          i += 1;
          rootSeen = true;
          mode = "AFTER_VALUE";
        } else {
          stack.push({ type: "object", keys: new Set() });
          mode = "OBJECT_KEY";
        }
        continue;
      }

      if (code === 0x5b) {
        if (stack.length + 1 > maxDepth) {
          throw new SanitizedAuditRangeError("JSON_DEPTH_EXCEEDED");
        }
        i += 1;
        skipWhitespace();
        if (i < len && rawJson.charCodeAt(i) === 0x5d) {
          i += 1;
          rootSeen = true;
          mode = "AFTER_VALUE";
        } else {
          stack.push({ type: "array" });
          mode = "VALUE";
        }
        continue;
      }

      if (code === 0x22) {
        scanString(false);
        rootSeen = true;
        mode = "AFTER_VALUE";
        continue;
      }

      if (code === 0x2d || (code >= 0x30 && code <= 0x39)) {
        scanNumber();
        rootSeen = true;
        mode = "AFTER_VALUE";
        continue;
      }

      if (code === 0x74 && rawJson.startsWith("true", i)) {
        i += 4;
        rootSeen = true;
        mode = "AFTER_VALUE";
        continue;
      }
      if (code === 0x66 && rawJson.startsWith("false", i)) {
        i += 5;
        rootSeen = true;
        mode = "AFTER_VALUE";
        continue;
      }
      if (code === 0x6e && rawJson.startsWith("null", i)) {
        i += 4;
        rootSeen = true;
        mode = "AFTER_VALUE";
        continue;
      }

      throw new SanitizedAuditError("INVALID_JSON");
    }

    if (mode === "OBJECT_KEY") {
      skipWhitespace();
      if (i >= len || rawJson.charCodeAt(i) !== 0x22) {
        throw new SanitizedAuditError("INVALID_JSON");
      }
      const key = scanString(true);
      const frame = stack[stack.length - 1];
      if (frame.keys.has(key)) {
        throw new SanitizedAuditError("DUPLICATE_JSON_KEY");
      }
      frame.keys.add(key);

      skipWhitespace();
      if (i >= len || rawJson.charCodeAt(i) !== 0x3a) {
        throw new SanitizedAuditError("INVALID_JSON");
      }
      i += 1;
      mode = "VALUE";
      continue;
    }

    // mode === "AFTER_VALUE"
    skipWhitespace();
    if (stack.length === 0) {
      break;
    }
    if (i >= len) {
      throw new SanitizedAuditError("INVALID_JSON");
    }

    const frame = stack[stack.length - 1];
    const ch = rawJson.charCodeAt(i);
    if (frame.type === "object") {
      if (ch === 0x7d) {
        i += 1;
        stack.pop();
        rootSeen = true;
        continue;
      }
      if (ch === 0x2c) {
        i += 1;
        mode = "OBJECT_KEY";
        continue;
      }
      throw new SanitizedAuditError("INVALID_JSON");
    } else {
      if (ch === 0x5d) {
        i += 1;
        stack.pop();
        rootSeen = true;
        continue;
      }
      if (ch === 0x2c) {
        i += 1;
        mode = "VALUE";
        continue;
      }
      throw new SanitizedAuditError("INVALID_JSON");
    }
  }

  skipWhitespace();
  if (!rootSeen || i !== len || stack.length !== 0) {
    throw new SanitizedAuditError("INVALID_JSON");
  }
}

export function decodeUtf8Buffer(buffer, maxBytes = MAX_INPUT_BYTES) {
  assertValidMaxBytes(maxBytes);
  if (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array)) {
    throw new SanitizedAuditError("INVALID_INPUT_BUFFER");
  }
  if (buffer.byteLength > maxBytes) {
    throw new SanitizedAuditRangeError("INPUT_BYTE_LIMIT_EXCEEDED");
  }
  let rawJson;
  try {
    rawJson = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer);
  } catch {
    throw new SanitizedAuditError("INVALID_UTF8");
  }
  if (Buffer.byteLength(rawJson, "utf8") > maxBytes) {
    throw new SanitizedAuditRangeError("INPUT_BYTE_LIMIT_EXCEEDED");
  }
  return rawJson;
}

export function parseStrictSnapshotJson(
  rawJson,
  options = {},
) {
  if (!isPlainObject(options)) {
    throw new SanitizedAuditError("INVALID_ARGUMENTS");
  }
  const { maxBytes = MAX_INPUT_BYTES, maxDepth = MAX_JSON_DEPTH, jsonParse = JSON.parse } = options;
  assertValidMaxBytes(maxBytes);
  assertValidMaxDepth(maxDepth);
  if (typeof rawJson !== "string") {
    throw new SanitizedAuditError("INVALID_JSON");
  }
  if (Buffer.byteLength(rawJson, "utf8") > maxBytes) {
    throw new SanitizedAuditRangeError("INPUT_BYTE_LIMIT_EXCEEDED");
  }
  preflightScanJson(rawJson, maxDepth);
  try {
    return jsonParse(rawJson);
  } catch {
    throw new SanitizedAuditError("INVALID_JSON");
  }
}

export function readBoundedRegularFileBytes(filePath, maxBytes = MAX_INPUT_BYTES) {
  assertValidMaxBytes(maxBytes);
  assertSafeFilePathNoTraversalOrParentSymlinks(filePath);

  const openFlags =
    fs.constants.O_RDONLY |
    fs.constants.O_NOFOLLOW |
    (fs.constants.O_NONBLOCK ?? 0);

  let fd;
  try {
    fd = fs.openSync(filePath, openFlags);
  } catch (err) {
    const errCode = err && typeof err === "object" ? err.code : "";
    if (errCode === "ELOOP") {
      throw new SanitizedAuditError("SYMLINK_FORBIDDEN");
    }
    throw new SanitizedAuditError("INPUT_READ_ERROR");
  }

  try {
    // Re-verify parent directories remained symlink-free across openSync.
    assertSafeFilePathNoTraversalOrParentSymlinks(filePath);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new SanitizedAuditError("NON_REGULAR_FILE");
    }
    if (stat.size > maxBytes) {
      throw new SanitizedAuditRangeError("INPUT_BYTE_LIMIT_EXCEEDED");
    }

    const chunks = [];
    let total = 0;
    while (true) {
      const remaining = maxBytes + 1 - total;
      const toRead = remaining < 65_536 ? remaining : 65_536;
      const buf = Buffer.allocUnsafe(toRead);
      const n = fs.readSync(fd, buf, 0, toRead, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) {
        throw new SanitizedAuditRangeError("INPUT_BYTE_LIMIT_EXCEEDED");
      }
      chunks.push(buf.subarray(0, n));
    }

    return Buffer.concat(chunks, total);
  } finally {
    fs.closeSync(fd);
  }
}

export async function readBoundedStreamBytes(stream, maxBytes = MAX_INPUT_BYTES) {
  assertValidMaxBytes(maxBytes);
  const chunks = [];
  let total = 0;

  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      if (typeof stream.destroy === "function") {
        stream.destroy();
      }
      throw new SanitizedAuditRangeError("INPUT_BYTE_LIMIT_EXCEEDED");
    }
    chunks.push(buf);
  }

  return Buffer.concat(chunks, total);
}

export function assertSafeSerializedReport(serialized) {
  if (typeof serialized !== "string") {
    throw new SanitizedAuditError("REPORT_REDACTION_FAILURE");
  }
  if (
    CASHU_TOKEN_RE.test(serialized) ||
    URI_SCHEME_RE.test(serialized) ||
    INVOICE_RE.test(serialized) ||
    containsMacaroonOrHexSecret(serialized) ||
    CJK_OR_FULLWIDTH_RE.test(serialized) ||
    CURRENCY_TEXT_RE.test(serialized)
  ) {
    throw new SanitizedAuditError("REPORT_REDACTION_FAILURE");
  }
  return serialized;
}

export function serializeSafeReport(report) {
  try {
    const serialized = JSON.stringify(report);
    return assertSafeSerializedReport(serialized);
  } catch {
    return JSON.stringify({
      status: "ERROR",
      code: "REPORT_REDACTION_FAILURE",
      exit_code: 2,
    });
  }
}

export function evaluateSnapshotObject(snapshot) {
  // Step 6: Validate schema and satoshi encodings.
  if (!isPlainObject(snapshot)) {
    throw new SanitizedAuditError("INVALID_SCHEMA");
  }
  assertExactAllowedKeys(snapshot, TOP_LEVEL_KEYS, REQUIRED_TOP_LEVEL_KEYS);

  if (
    typeof snapshot.schema_version !== "number" ||
    !Number.isSafeInteger(snapshot.schema_version) ||
    Object.is(snapshot.schema_version, -0) ||
    snapshot.schema_version !== SCHEMA_VERSION
  ) {
    throw new SanitizedAuditError("INVALID_SCHEMA_VERSION");
  }

  if (snapshot.brand !== EXPECTED_BRAND) {
    throw new SanitizedAuditError("BRAND_AIRGAP_VIOLATION");
  }

  let policyMaxHotFloat = DEFAULT_MAX_HOT_FLOAT_SATS;
  if (Object.hasOwn(snapshot, "policy")) {
    if (!isPlainObject(snapshot.policy)) {
      throw new SanitizedAuditError("INVALID_SCHEMA");
    }
    assertExactAllowedKeys(snapshot.policy, POLICY_KEYS, []);
    if (Object.hasOwn(snapshot.policy, "max_hot_float_sats")) {
      policyMaxHotFloat = parseSatoshiString(snapshot.policy.max_hot_float_sats);
    }
  }

  if (
    !Array.isArray(snapshot.mints) ||
    !Array.isArray(snapshot.active_keysets) ||
    !Array.isArray(snapshot.frozen_keyset_ids) ||
    !Array.isArray(snapshot.pending_inbound_paid_quotes) ||
    !Array.isArray(snapshot.pending_outbound_melt_quotes) ||
    !Array.isArray(snapshot.unspent_proofs) ||
    !Array.isArray(snapshot.spent_proof_y_points)
  ) {
    throw new SanitizedAuditError("INVALID_SCHEMA");
  }

  // Validate mints and build O(1) lookup Map.
  const mintMap = new Map();
  for (let i = 0; i < snapshot.mints.length; i += 1) {
    const rawMint = snapshot.mints[i];
    if (!isPlainObject(rawMint)) {
      throw new SanitizedAuditError("INVALID_SCHEMA");
    }
    assertExactAllowedKeys(rawMint, MINT_KEYS);

    const mintId = validateIdentifierString(rawMint.mint_id, "INVALID_MINT_ID");
    if (mintMap.has(mintId)) {
      throw new SanitizedAuditError("DUPLICATE_MINT_ID");
    }
    if (rawMint.state !== "active") {
      throw new SanitizedAuditError("INACTIVE_MINT_FORBIDDEN");
    }

    const confirmed = parseSatoshiString(rawMint.confirmed_proof_balance_sats);
    const liabilities = parseSatoshiString(rawMint.customer_change_liabilities_sats);
    const safetyReserve = parseSatoshiString(rawMint.safety_reserve_sats);
    const maxHotFloat = parseSatoshiString(rawMint.max_hot_float_sats);

    mintMap.set(mintId, {
      confirmed,
      liabilities,
      safetyReserve,
      maxHotFloat,
      inbound: 0n,
      outbound: 0n,
      proofSum: 0n,
      activeKeysetCount: 0,
    });
  }

  // Step 7: Validate keyset and quote references.
  const frozenKeysetSet = new Set();
  for (let i = 0; i < snapshot.frozen_keyset_ids.length; i += 1) {
    const ksId = validateIdentifierString(snapshot.frozen_keyset_ids[i], "INVALID_KEYSET_ID");
    if (frozenKeysetSet.has(ksId)) {
      throw new SanitizedAuditError("DUPLICATE_KEYSET_ID");
    }
    frozenKeysetSet.add(ksId);
  }

  const activeKeysetMap = new Map();
  for (let i = 0; i < snapshot.active_keysets.length; i += 1) {
    const rawKs = snapshot.active_keysets[i];
    if (!isPlainObject(rawKs)) {
      throw new SanitizedAuditError("INVALID_SCHEMA");
    }
    assertExactAllowedKeys(rawKs, KEYSET_KEYS);

    const keysetId = validateIdentifierString(rawKs.keyset_id, "INVALID_KEYSET_ID");
    const mintId = validateIdentifierString(rawKs.mint_id, "INVALID_MINT_ID");

    if (activeKeysetMap.has(keysetId)) {
      throw new SanitizedAuditError("DUPLICATE_KEYSET_ID");
    }
    if (frozenKeysetSet.has(keysetId)) {
      throw new SanitizedAuditError("KEYSET_DRIFT_CONFLICT");
    }

    const mintAcc = mintMap.get(mintId);
    if (!mintAcc) {
      throw new SanitizedAuditError("UNKNOWN_MINT_REFERENCE");
    }
    mintAcc.activeKeysetCount += 1;
    activeKeysetMap.set(keysetId, mintId);
  }

  const inboundQuoteIds = new Set();
  for (let i = 0; i < snapshot.pending_inbound_paid_quotes.length; i += 1) {
    const rawQuote = snapshot.pending_inbound_paid_quotes[i];
    if (!isPlainObject(rawQuote)) {
      throw new SanitizedAuditError("INVALID_SCHEMA");
    }
    assertExactAllowedKeys(rawQuote, QUOTE_KEYS);

    const quoteId = validateIdentifierString(rawQuote.quote_id, "INVALID_QUOTE_ID");
    const mintId = validateIdentifierString(rawQuote.mint_id, "INVALID_MINT_ID");
    if (inboundQuoteIds.has(quoteId)) {
      throw new SanitizedAuditError("DUPLICATE_QUOTE_ID");
    }
    inboundQuoteIds.add(quoteId);

    const mintAcc = mintMap.get(mintId);
    if (!mintAcc) {
      throw new SanitizedAuditError("UNKNOWN_MINT_REFERENCE");
    }
    mintAcc.inbound += parseSatoshiString(rawQuote.amount_sats);
  }

  const outboundQuoteIds = new Set();
  for (let i = 0; i < snapshot.pending_outbound_melt_quotes.length; i += 1) {
    const rawQuote = snapshot.pending_outbound_melt_quotes[i];
    if (!isPlainObject(rawQuote)) {
      throw new SanitizedAuditError("INVALID_SCHEMA");
    }
    assertExactAllowedKeys(rawQuote, QUOTE_KEYS);

    const quoteId = validateIdentifierString(rawQuote.quote_id, "INVALID_QUOTE_ID");
    const mintId = validateIdentifierString(rawQuote.mint_id, "INVALID_MINT_ID");
    if (outboundQuoteIds.has(quoteId)) {
      throw new SanitizedAuditError("DUPLICATE_QUOTE_ID");
    }
    outboundQuoteIds.add(quoteId);

    const mintAcc = mintMap.get(mintId);
    if (!mintAcc) {
      throw new SanitizedAuditError("UNKNOWN_MINT_REFERENCE");
    }
    mintAcc.outbound += parseSatoshiString(rawQuote.amount_sats);
  }

  const spentYPoints = new Set();
  for (let i = 0; i < snapshot.spent_proof_y_points.length; i += 1) {
    const y = validateYPointString(snapshot.spent_proof_y_points[i], "INVALID_Y_POINT");
    spentYPoints.add(y);
  }

  // Validate unspent proof schema and references before Step 8 proof scan.
  const validatedProofs = [];
  for (let i = 0; i < snapshot.unspent_proofs.length; i += 1) {
    const rawProof = snapshot.unspent_proofs[i];
    if (!isPlainObject(rawProof)) {
      throw new SanitizedAuditError("INVALID_SCHEMA");
    }
    assertExactAllowedKeys(rawProof, PROOF_KEYS);

    const secret = validateOpaqueProofString(rawProof.secret, "INVALID_PROOF_SECRET");
    const yPoint = validateYPointString(rawProof.y_point, "INVALID_Y_POINT");
    const amount = parseSatoshiString(rawProof.amount_sats);
    const keysetId = validateIdentifierString(rawProof.keyset_id, "INVALID_KEYSET_ID");
    const mintId = validateIdentifierString(rawProof.mint_id, "INVALID_MINT_ID");

    const mintAcc = mintMap.get(mintId);
    if (!mintAcc) {
      throw new SanitizedAuditError("UNKNOWN_MINT_REFERENCE");
    }

    const isFrozenKeyset = frozenKeysetSet.has(keysetId);
    const activeOwnerMint = activeKeysetMap.get(keysetId);
    if (!isFrozenKeyset && activeOwnerMint === undefined) {
      throw new SanitizedAuditError("UNKNOWN_KEYSET_REFERENCE");
    }
    if (activeOwnerMint !== undefined && activeOwnerMint !== mintId) {
      throw new SanitizedAuditError("KEYSET_MINT_MISMATCH");
    }

    validatedProofs.push({
      secret,
      yPoint,
      amount,
      keysetId,
      isFrozenKeyset,
      mintAcc,
    });
  }

  // Step 8: Scan proof secrets and Y-points (Rule 2).
  const seenSecrets = new Set();
  const seenYPoints = new Set();
  let doubleSpendDetected = false;

  for (let i = 0; i < validatedProofs.length; i += 1) {
    const p = validatedProofs[i];
    if (
      seenSecrets.has(p.secret) ||
      seenYPoints.has(p.yPoint) ||
      spentYPoints.has(p.yPoint) ||
      p.isFrozenKeyset
    ) {
      doubleSpendDetected = true;
    }
    seenSecrets.add(p.secret);
    seenYPoints.add(p.yPoint);
    p.mintAcc.proofSum += p.amount;
  }

  const baseCounts = {
    mint_count: mintMap.size,
    active_keyset_count: activeKeysetMap.size,
    frozen_keyset_count: frozenKeysetSet.size,
    pending_inbound_quote_count: inboundQuoteIds.size,
    pending_outbound_melt_quote_count: outboundQuoteIds.size,
    unspent_proof_count: validatedProofs.length,
    spent_y_point_count: spentYPoints.size,
  };

  if (doubleSpendDetected) {
    return {
      status: "FAIL",
      code: "DOUBLE_SPEND_PROOF_COLLISION",
      exit_code: 1,
      ...baseCounts,
      healthy_mint_count: 0,
      alert_count: 0,
      alerts: [],
    };
  }

  // Step 9: Reconcile declared confirmed proof balances with sum of unspent proofs.
  for (const mintAcc of mintMap.values()) {
    if (mintAcc.proofSum !== mintAcc.confirmed) {
      throw new SanitizedAuditError("LEDGER_BALANCE_MISMATCH");
    }
  }

  // Step 10 & 11 & 12: Evaluate local/global solvency, concentration, quorum, and sweep alerts.
  // Merchant-wallet balance-sheet model (per cashu-mint-solvency-auditor spec):
  //   assets_m      = confirmed_proof_balance_sats + pending_inbound_paid_quotes (merchant receivables awaiting NUT-04 mint proof issuance)
  //   obligations_m = customer_change_liabilities_sats + pending_outbound_melt_quotes + safety_reserve_sats
  let totalConfirmed = 0n;
  let totalInbound = 0n;
  let totalLiabilities = 0n;
  let totalOutbound = 0n;
  let totalSafetyReserve = 0n;
  let totalMintDeficit = 0n;
  let healthyMintCount = 0;

  const perMintSweepAlerts = [];

  for (const mintAcc of mintMap.values()) {
    const assetsM = mintAcc.confirmed + mintAcc.inbound;
    const obligationsM = mintAcc.liabilities + mintAcc.outbound + mintAcc.safetyReserve;
    const localSolvent = assetsM >= obligationsM;
    if (!localSolvent) {
      totalMintDeficit += obligationsM - assetsM;
    }

    if (mintAcc.activeKeysetCount >= 1 && localSolvent) {
      healthyMintCount += 1;
    }

    if (assetsM > mintAcc.maxHotFloat) {
      perMintSweepAlerts.push({
        code: "SWEEP_TO_COLD_LIGHTNING_REQUIRED",
        scope: "mint",
        hot_float_sats: assetsM.toString(),
        threshold_sats: mintAcc.maxHotFloat.toString(),
      });
    }

    totalConfirmed += mintAcc.confirmed;
    totalInbound += mintAcc.inbound;
    totalLiabilities += mintAcc.liabilities;
    totalOutbound += mintAcc.outbound;
    totalSafetyReserve += mintAcc.safetyReserve;
  }

  const totalBalance = totalConfirmed + totalInbound;
  const totalObligations = totalLiabilities + totalOutbound + totalSafetyReserve;
  const globalDeficit = totalObligations > totalBalance ? totalObligations - totalBalance : 0n;
  const deficitSats = totalMintDeficit > globalDeficit ? totalMintDeficit : globalDeficit;

  let maxMintShareBps = 0n;
  let anyMintExceedsCap = false;
  if (totalBalance > 0n) {
    const capNumeratorLimit = totalBalance * CONCENTRATION_CAP_BPS;
    for (const mintAcc of mintMap.values()) {
      const assetsM = mintAcc.confirmed + mintAcc.inbound;
      const numerator = assetsM * BPS_DENOMINATOR;
      const shareBps = numerator / totalBalance;
      if (shareBps > maxMintShareBps) {
        maxMintShareBps = shareBps;
      }
      if (numerator > capNumeratorLimit) {
        anyMintExceedsCap = true;
      }
    }
  }

  const zeroObligations = totalObligations === 0n;
  const reserveCoverageBps =
    totalObligations > 0n
      ? ((totalBalance * BPS_DENOMINATOR) / totalObligations).toString()
      : null;

  const concentrationBreached =
    totalBalance >= CONCENTRATION_FLOOR_SATS && anyMintExceedsCap;
  const quorumBreached = healthyMintCount < REQUIRED_HEALTHY_MINT_QUORUM;

  const alerts = [];
  if (totalBalance > policyMaxHotFloat) {
    alerts.push({
      code: "SWEEP_TO_COLD_LIGHTNING_REQUIRED",
      scope: "global",
      hot_float_sats: totalBalance.toString(),
      threshold_sats: policyMaxHotFloat.toString(),
    });
  }
  for (let i = 0; i < perMintSweepAlerts.length; i += 1) {
    alerts.push(perMintSweepAlerts[i]);
  }

  let status = "PASS";
  let code = "SOLVENCY_AUDIT_PASSED";
  let exitCode = 0;

  if (deficitSats > 0n) {
    status = "FAIL";
    code = "INSOLVENT_RESERVE_DEFICIT";
    exitCode = 1;
  } else if (concentrationBreached) {
    status = "FAIL";
    code = "MINT_CONCENTRATION_BREACH";
    exitCode = 1;
  } else if (quorumBreached) {
    status = "FAIL";
    code = "INSUFFICIENT_HEALTHY_MINT_QUORUM";
    exitCode = 1;
  }

  return {
    status,
    code,
    exit_code: exitCode,
    total_confirmed_sats: totalConfirmed.toString(),
    total_inbound_sats: totalInbound.toString(),
    total_hot_float_sats: totalBalance.toString(),
    total_liabilities_sats: totalLiabilities.toString(),
    total_outbound_melt_sats: totalOutbound.toString(),
    total_safety_reserve_sats: totalSafetyReserve.toString(),
    total_obligations_sats: totalObligations.toString(),
    deficit_sats: deficitSats.toString(),
    zero_obligations: zeroObligations,
    reserve_coverage_bps: reserveCoverageBps,
    max_mint_share_bps: maxMintShareBps.toString(),
    concentration_floor_sats: CONCENTRATION_FLOOR_SATS.toString(),
    concentration_cap_bps: CONCENTRATION_CAP_BPS.toString(),
    policy_max_hot_float_sats: policyMaxHotFloat.toString(),
    ...baseCounts,
    healthy_mint_count: healthyMintCount,
    alert_count: alerts.length,
    alerts,
  };
}

export function auditSnapshotJson(rawJson, options = {}) {
  const parsed = parseStrictSnapshotJson(rawJson, options);
  return evaluateSnapshotObject(parsed);
}

export function auditSnapshotBuffer(buffer, options = {}) {
  if (!isPlainObject(options)) {
    throw new SanitizedAuditError("INVALID_ARGUMENTS");
  }
  const maxBytes = options.maxBytes === undefined ? MAX_INPUT_BYTES : options.maxBytes;
  const rawJson = decodeUtf8Buffer(buffer, maxBytes);
  return auditSnapshotJson(rawJson, options);
}

export function auditSnapshotFile(filePath, options = {}) {
  if (!isPlainObject(options)) {
    throw new SanitizedAuditError("INVALID_ARGUMENTS");
  }
  const maxBytes = options.maxBytes === undefined ? MAX_INPUT_BYTES : options.maxBytes;
  const buffer = readBoundedRegularFileBytes(filePath, maxBytes);
  return auditSnapshotBuffer(buffer, options);
}

export function toSanitizedErrorReport(err) {
  let code = "INTERNAL_AUDIT_ERROR";
  if (err instanceof SanitizedAuditRangeError || err instanceof SanitizedAuditError) {
    code = err.code;
  }
  return {
    status: "ERROR",
    code,
    exit_code: 2,
  };
}

function makeBaseSnapshotB0() {
  return {
    schema_version: 1,
    brand: "sats4tokens.com",
    policy: {
      max_hot_float_sats: "500000",
    },
    mints: [
      {
        mint_id: "m1",
        state: "active",
        confirmed_proof_balance_sats: "100000",
        customer_change_liabilities_sats: "0",
        safety_reserve_sats: "100000",
        max_hot_float_sats: "200000",
      },
      {
        mint_id: "m2",
        state: "active",
        confirmed_proof_balance_sats: "100000",
        customer_change_liabilities_sats: "0",
        safety_reserve_sats: "100000",
        max_hot_float_sats: "200000",
      },
      {
        mint_id: "m3",
        state: "active",
        confirmed_proof_balance_sats: "100000",
        customer_change_liabilities_sats: "0",
        safety_reserve_sats: "100000",
        max_hot_float_sats: "200000",
      },
    ],
    active_keysets: [
      { keyset_id: "k1", mint_id: "m1" },
      { keyset_id: "k2", mint_id: "m2" },
      { keyset_id: "k3", mint_id: "m3" },
    ],
    frozen_keyset_ids: [],
    pending_inbound_paid_quotes: [],
    pending_outbound_melt_quotes: [],
    unspent_proofs: [
      {
        secret: "SYNTHETIC_PROOF_SECRET_M1",
        y_point: "Y1",
        amount_sats: "100000",
        keyset_id: "k1",
        mint_id: "m1",
      },
      {
        secret: "SYNTHETIC_PROOF_SECRET_M2",
        y_point: "Y2",
        amount_sats: "100000",
        keyset_id: "k2",
        mint_id: "m2",
      },
      {
        secret: "SYNTHETIC_PROOF_SECRET_M3",
        y_point: "Y3",
        amount_sats: "100000",
        keyset_id: "k3",
        mint_id: "m3",
      },
    ],
    spent_proof_y_points: [],
  };
}

export function runSelfTest() {
  const results = [];

  const runRaw = (id, rawJson, expectedExit, checkFn) => {
    let report;
    let isRangeError = false;
    let jsonParseCalls = 0;
    const trackedJsonParse = (text) => {
      jsonParseCalls += 1;
      return JSON.parse(text);
    };
    try {
      report = auditSnapshotJson(rawJson, { jsonParse: trackedJsonParse });
    } catch (err) {
      isRangeError = err instanceof RangeError;
      report = toSanitizedErrorReport(err);
    }
    const serialized = serializeSafeReport(report);
    const parsedOut = JSON.parse(serialized);
    const passed =
      parsedOut.exit_code === expectedExit &&
      Boolean(checkFn(parsedOut, serialized, isRangeError, jsonParseCalls));
    results.push({
      id,
      expected_exit_code: expectedExit,
      actual_exit_code: parsedOut.exit_code,
      code: parsedOut.code,
      passed,
    });
  };

  // V01: B0 unchanged -> PASS, 3 healthy mints, 0 alerts
  runRaw(
    "V01",
    JSON.stringify(makeBaseSnapshotB0()),
    0,
    (r) => r.status === "PASS" && r.healthy_mint_count === 3 && r.alert_count === 0,
  );

  // V02: m1 confirmed & proof 99999 -> INSOLVENT_RESERVE_DEFICIT, deficit 1
  {
    const b = makeBaseSnapshotB0();
    b.mints[0].confirmed_proof_balance_sats = "99999";
    b.unspent_proofs[0].amount_sats = "99999";
    runRaw(
      "V02",
      JSON.stringify(b),
      1,
      (r) => r.code === "INSOLVENT_RESERVE_DEFICIT" && r.deficit_sats === "1",
    );
  }

  // V03: m2 y_point changed to Y1 -> DOUBLE_SPEND_PROOF_COLLISION
  {
    const b = makeBaseSnapshotB0();
    b.unspent_proofs[1].y_point = "Y1";
    runRaw(
      "V03",
      JSON.stringify(b),
      1,
      (r, s) => r.code === "DOUBLE_SPEND_PROOF_COLLISION" && !s.includes("Y1"),
    );
  }

  // V04: frozen_keyset_ids ["kfrozen"], m2 proof keyset_id "kfrozen" -> DOUBLE_SPEND_PROOF_COLLISION
  {
    const b = makeBaseSnapshotB0();
    b.frozen_keyset_ids = ["kfrozen"];
    b.unspent_proofs[1].keyset_id = "kfrozen";
    runRaw(
      "V04",
      JSON.stringify(b),
      1,
      (r, s) => r.code === "DOUBLE_SPEND_PROOF_COLLISION" && !s.includes("kfrozen"),
    );
  }

  // V05: 110000 / 45000 / 45000 -> MINT_CONCENTRATION_BREACH, share 5500 bps
  {
    const b = makeBaseSnapshotB0();
    const vals = ["110000", "45000", "45000"];
    for (let i = 0; i < 3; i += 1) {
      b.mints[i].confirmed_proof_balance_sats = vals[i];
      b.mints[i].safety_reserve_sats = vals[i];
      b.unspent_proofs[i].amount_sats = vals[i];
    }
    runRaw(
      "V05",
      JSON.stringify(b),
      1,
      (r) => r.code === "MINT_CONCENTRATION_BREACH" && r.max_mint_share_bps === "5500",
    );
  }

  // V06: all 200000 -> PASS + SWEEP_TO_COLD_LIGHTNING_REQUIRED global 600000 > 500000
  {
    const b = makeBaseSnapshotB0();
    for (let i = 0; i < 3; i += 1) {
      b.mints[i].confirmed_proof_balance_sats = "200000";
      b.mints[i].safety_reserve_sats = "200000";
      b.unspent_proofs[i].amount_sats = "200000";
    }
    runRaw(
      "V06",
      JSON.stringify(b),
      0,
      (r) =>
        r.status === "PASS" &&
        r.alert_count === 1 &&
        r.alerts[0]?.code === "SWEEP_TO_COLD_LIGHTNING_REQUIRED" &&
        r.alerts[0]?.scope === "global" &&
        r.alerts[0]?.hot_float_sats === "600000" &&
        r.alerts[0]?.threshold_sats === "500000",
    );
  }

  // V07: Case A (123.45 number) & Case B ("-1" string) -> INVALID_SATOSHI_AMOUNT exit 2
  {
    const bA = makeBaseSnapshotB0();
    bA.mints[0].confirmed_proof_balance_sats = 123.45;
    const bB = makeBaseSnapshotB0();
    bB.mints[0].confirmed_proof_balance_sats = "-1";
    let caseAOk = false;
    let caseBOk = false;
    runRaw("V07A", JSON.stringify(bA), 2, (r) => {
      caseAOk = r.code === "INVALID_SATOSHI_AMOUNT";
      return caseAOk;
    });
    results.pop();
    runRaw("V07B", JSON.stringify(bB), 2, (r) => {
      caseBOk = r.code === "INVALID_SATOSHI_AMOUNT";
      return caseBOk;
    });
    const bOut = results.pop();
    results.push({
      id: "V07",
      expected_exit_code: 2,
      actual_exit_code: bOut.actual_exit_code,
      code: caseAOk && caseBOk ? "INVALID_SATOSHI_AMOUNT" : bOut.code,
      passed: caseAOk && caseBOk,
    });
  }

  // V08: > 1_048_576 bytes -> RangeError INPUT_BYTE_LIMIT_EXCEEDED exit 2 (zero JSON.parse calls)
  {
    const rawV08 = `{"schema_version":1,"brand":"sats4tokens.com","padding":"${"A".repeat(1_048_577)}"}`;
    runRaw(
      "V08",
      rawV08,
      2,
      (r, _s, isRange, jsonParseCalls) =>
        isRange && jsonParseCalls === 0 && r.code === "INPUT_BYTE_LIMIT_EXCEEDED",
    );
  }

  // V09: two identical sentinel secrets -> DOUBLE_SPEND_PROOF_COLLISION, zero sentinel leak
  {
    const sentinel = ["cashu", "B_TEST_ONLY_REDACTION_SENTINEL"].join("");
    const b = makeBaseSnapshotB0();
    b.unspent_proofs[0].secret = sentinel;
    b.unspent_proofs[1].secret = sentinel;
    runRaw(
      "V09",
      JSON.stringify(b),
      1,
      (r, s) =>
        r.code === "DOUBLE_SPEND_PROOF_COLLISION" &&
        !s.includes(sentinel) &&
        !s.includes("cashuB"),
    );
  }

  // V10: depth 1500 array -> RangeError JSON_DEPTH_EXCEEDED exit 2 (zero JSON.parse calls)
  {
    const rawV10 = "[".repeat(1500) + "0" + "]".repeat(1500);
    runRaw(
      "V10",
      rawV10,
      2,
      (r, _s, isRange, jsonParseCalls) =>
        isRange && jsonParseCalls === 0 && r.code === "JSON_DEPTH_EXCEEDED",
    );
  }

  const passedCount = results.filter((r) => r.passed).length;
  const allPassed = passedCount === results.length;
  return {
    status: allPassed ? "PASS" : "FAIL",
    code: allPassed ? "SELF_TEST_PASSED" : "SELF_TEST_FAILED",
    exit_code: allPassed ? 0 : 1,
    passed_count: passedCount,
    total_count: results.length,
    vectors: results,
  };
}

export function formatUsage() {
  return [
    "Usage:",
    "  node scripts/cashu-mint-solvency-auditor.mjs <snapshot.json | -> [--json]",
    "  node scripts/cashu-mint-solvency-auditor.mjs --input <snapshot.json | -> [--json]",
    "  node scripts/cashu-mint-solvency-auditor.mjs --self-test [--json]",
    "",
    "Exit codes:",
    "  0  All hard invariants pass (sweep alerts may still be emitted)",
    "  1  Structurally valid snapshot failed a solvency, proof-safety, concentration, or quorum rule",
    "  2  Input, UTF-8, JSON, depth, duplicate-key, schema, numeric, balance, or airgap failure",
  ].join("\n");
}

export async function runCli(argv, { stdin = process.stdin } = {}) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: true,
      options: {
        "self-test": { type: "boolean", default: false },
        input: { type: "string" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch {
    const out = serializeSafeReport({
      status: "ERROR",
      code: "INVALID_ARGUMENTS",
      exit_code: 2,
    });
    return { code: 2, stdout: out + "\n" };
  }

  const opts = parsed.values;
  const pos = parsed.positionals;

  if (opts.help) {
    return { code: 0, stdout: formatUsage() + "\n" };
  }

  if (opts["self-test"]) {
    if (opts.input !== undefined || pos.length > 0) {
      const out = serializeSafeReport({
        status: "ERROR",
        code: "INVALID_ARGUMENTS",
        exit_code: 2,
      });
      return { code: 2, stdout: out + "\n" };
    }
    const report = runSelfTest();
    const out = serializeSafeReport(report);
    const parsedOut = JSON.parse(out);
    return { code: parsedOut.exit_code, stdout: out + "\n" };
  }

  let inputTarget;
  if (opts.input !== undefined && pos.length > 0) {
    const out = serializeSafeReport({
      status: "ERROR",
      code: "INVALID_ARGUMENTS",
      exit_code: 2,
    });
    return { code: 2, stdout: out + "\n" };
  }
  if (opts.input !== undefined) {
    inputTarget = opts.input;
  } else if (pos.length === 1) {
    inputTarget = pos[0];
  } else {
    const out = serializeSafeReport({
      status: "ERROR",
      code: "INVALID_ARGUMENTS",
      exit_code: 2,
    });
    return { code: 2, stdout: out + "\n" };
  }

  let report;
  try {
    if (inputTarget === "-") {
      const buf = await readBoundedStreamBytes(stdin, MAX_INPUT_BYTES);
      report = auditSnapshotBuffer(buf);
    } else {
      report = auditSnapshotFile(inputTarget);
    }
  } catch (err) {
    report = toSanitizedErrorReport(err);
  }

  const out = serializeSafeReport(report);
  const parsedOut = JSON.parse(out);
  return { code: parsedOut.exit_code, stdout: out + "\n" };
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  runCli(process.argv.slice(2))
    .then(({ code, stdout }) => {
      process.stdout.write(stdout);
      process.exitCode = code;
    })
    .catch(() => {
      const out = serializeSafeReport({
        status: "ERROR",
        code: "INTERNAL_AUDIT_ERROR",
        exit_code: 2,
      });
      process.stdout.write(out + "\n");
      process.exitCode = 2;
    });
}
