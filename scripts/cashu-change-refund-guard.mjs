#!/usr/bin/env node
// Deterministic Cashu NUT-24 X-Cashu Proof-Replay, Exact Overpay Change & Failure-Refund Guard.
// Node.js 20+ standard library only (zero external dependencies).
// Exact BigInt satoshi math (zero Number floats for satoshis), iterative depth-bounded strict JSON,
// O(n) linear-time validation, atomic SpentYStore reservation, and zero secret/token echo on errors.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const MAX_PROOFS = 64;
export const SAT_UNIT = "sat";
export const CASHU_ERR_KEYSET_INACTIVE = "12005";
export const MIN_HMAC_SECRET_BYTES = 32;
export const DEFAULT_STALE_LOCK_TTL_MS = 30_000;
export const DEFAULT_MAX_JSON_BYTES = 1_048_576;
export const MAX_JSON_BYTES_CAP = 16_777_216;
export const DEFAULT_MAX_HEADER_BYTES = 262_144;
export const MAX_JSON_DEPTH = 64;
export const MAX_SECRET_BYTES = 4096;
export const MAX_Y_HEX_LENGTH = 130;
export const MAX_KEYSET_ID_LENGTH = 256;
export const MAX_MINT_ID_LENGTH = 512;
export const MAX_UNIT_LENGTH = 32;

const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

const DECIMAL_SATS_RE = /^(?:0|[1-9][0-9]*)$/;
const HEX_LOWER_RE = /^[0-9a-f]+$/;
const HEX4_RE = /^[0-9a-fA-F]{4}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const SINGLE_ESCAPES = new Set(['"', "\\", "/", "b", "f", "n", "r", "t"]);
const VALID_CHANGE_KINDS = new Set(["change", "refund"]);

export class GuardError extends Error {
  constructor(code, httpStatus, details = {}) {
    super(String(code));
    this.name = "GuardError";
    this.code = String(code);
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSafeIntInRange(value, min, max = Number.MAX_SAFE_INTEGER) {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    !Object.is(value, -0) &&
    value >= min &&
    value <= max
  );
}

function sha256Hex(value) {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function yHashPrefix(y) {
  return sha256Hex(y).slice(0, 12);
}

function hmacSha256Hex(secret, value) {
  return crypto.createHmac("sha256", secret).update(value, "utf8").digest("hex");
}

function requireHmacSecret(hmacSecret) {
  if (typeof hmacSecret === "string") {
    if (Buffer.byteLength(hmacSecret, "utf8") < MIN_HMAC_SECRET_BYTES) {
      throw new GuardError("HMAC_SECRET_REQUIRED", 500, {
        min_bytes: MIN_HMAC_SECRET_BYTES,
      });
    }
    return Buffer.from(hmacSecret, "utf8");
  }
  if (Buffer.isBuffer(hmacSecret)) {
    if (hmacSecret.byteLength < MIN_HMAC_SECRET_BYTES) {
      throw new GuardError("HMAC_SECRET_REQUIRED", 500, {
        min_bytes: MIN_HMAC_SECRET_BYTES,
      });
    }
    return hmacSecret;
  }
  throw new GuardError("HMAC_SECRET_REQUIRED", 500, {
    min_bytes: MIN_HMAC_SECRET_BYTES,
  });
}

function isPidAlive(pid) {
  if (!isSafeIntInRange(pid, 1, 2_147_483_647)) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

function isMintSettlementAccepted(receipt) {
  if (!isPlainObject(receipt)) {
    return false;
  }
  if (receipt.ok === false || receipt.rejected === true || Boolean(receipt.error)) {
    return false;
  }
  if (receipt.ok === true) {
    return true;
  }
  if (receipt.settled === true) {
    return true;
  }
  return false;
}

function timingSafeHexEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) {
    return false;
  }
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function b64urlEncodeUtf8(value) {
  return Buffer.from(value, "utf8").toString("base64url");
}

function b64urlDecodeStrictUtf8(headerValue, { maxHeaderBytes = DEFAULT_MAX_HEADER_BYTES, maxBytes = DEFAULT_MAX_JSON_BYTES } = {}) {
  if (!isSafeIntInRange(maxHeaderBytes, 1, MAX_JSON_BYTES_CAP)) {
    throw new GuardError("INVALID_GUARD_OPTION", 500, { option: "maxHeaderBytes" });
  }
  if (!isSafeIntInRange(maxBytes, 1, MAX_JSON_BYTES_CAP)) {
    throw new GuardError("INVALID_GUARD_OPTION", 500, { option: "maxBytes" });
  }
  if (typeof headerValue !== "string" || headerValue.length === 0) {
    throw new GuardError("INVALID_X_CASHU_ENCODING", 400);
  }
  if (Buffer.byteLength(headerValue, "utf8") > maxHeaderBytes) {
    throw new GuardError("HEADER_MAX_BYTES_EXCEEDED", 413, { max_bytes: maxHeaderBytes });
  }
  if (headerValue.length % 4 === 1 || !BASE64URL_RE.test(headerValue)) {
    throw new GuardError("INVALID_X_CASHU_ENCODING", 400);
  }

  let buf;
  try {
    buf = Buffer.from(headerValue, "base64url");
  } catch {
    throw new GuardError("INVALID_X_CASHU_ENCODING", 400);
  }

  // Enforce canonical base64url encoding (rejects non-zero trailing pad bits).
  if (buf.toString("base64url") !== headerValue) {
    throw new GuardError("INVALID_X_CASHU_ENCODING", 400);
  }
  if (buf.byteLength > maxBytes) {
    throw new GuardError("JSON_MAX_BYTES_EXCEEDED", 413, { max_bytes: maxBytes });
  }

  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    throw new GuardError("INVALID_X_CASHU_ENCODING", 400);
  }
}

export function canonicalJson(value, { maxDepth = MAX_JSON_DEPTH } = {}) {
  if (!isSafeIntInRange(maxDepth, 1, 512)) {
    throw new GuardError("INVALID_GUARD_OPTION", 500, { option: "maxDepth" });
  }

  const out = [];
  const active = new Set();
  const stack = [{ kind: "value", value, depth: 0 }];

  while (stack.length > 0) {
    const step = stack.pop();

    if (step.kind === "literal") {
      out.push(step.text);
      continue;
    }

    if (step.kind === "exit") {
      active.delete(step.ref);
      out.push(step.text);
      continue;
    }

    const v = step.value;
    if (v === null || typeof v === "string" || typeof v === "boolean") {
      out.push(JSON.stringify(v));
      continue;
    }

    if (typeof v === "number") {
      if (!Number.isSafeInteger(v) || Object.is(v, -0)) {
        throw new GuardError("NON_CANONICAL_JSON_VALUE", 400);
      }
      out.push(String(v));
      continue;
    }

    if (Array.isArray(v)) {
      if (step.depth + 1 > maxDepth) {
        throw new GuardError("JSON_MAX_DEPTH_EXCEEDED", 400, { max_depth: maxDepth });
      }
      if (active.has(v)) {
        throw new GuardError("NON_CANONICAL_JSON_VALUE", 400);
      }
      active.add(v);
      out.push("[");
      stack.push({ kind: "exit", ref: v, text: "]" });
      for (let idx = v.length - 1; idx >= 0; idx -= 1) {
        stack.push({ kind: "value", value: v[idx], depth: step.depth + 1 });
        if (idx > 0) {
          stack.push({ kind: "literal", text: "," });
        }
      }
      continue;
    }

    if (isPlainObject(v)) {
      if (step.depth + 1 > maxDepth) {
        throw new GuardError("JSON_MAX_DEPTH_EXCEEDED", 400, { max_depth: maxDepth });
      }
      if (active.has(v)) {
        throw new GuardError("NON_CANONICAL_JSON_VALUE", 400);
      }
      active.add(v);
      const keys = Object.keys(v).sort(compareAscii);
      out.push("{");
      stack.push({ kind: "exit", ref: v, text: "}" });
      for (let idx = keys.length - 1; idx >= 0; idx -= 1) {
        const key = keys[idx];
        stack.push({ kind: "value", value: v[key], depth: step.depth + 1 });
        stack.push({ kind: "literal", text: `${JSON.stringify(key)}:` });
        if (idx > 0) {
          stack.push({ kind: "literal", text: "," });
        }
      }
      continue;
    }

    throw new GuardError("NON_CANONICAL_JSON_VALUE", 400);
  }

  return out.join("");
}

export function parseStrictJson(
  text,
  {
    maxBytes = DEFAULT_MAX_JSON_BYTES,
    maxDepth = MAX_JSON_DEPTH,
    allowSafeIntegers = false,
  } = {},
) {
  if (typeof text !== "string") {
    throw new GuardError("INVALID_JSON", 400);
  }
  if (!isSafeIntInRange(maxBytes, 1, MAX_JSON_BYTES_CAP)) {
    throw new GuardError("INVALID_GUARD_OPTION", 500, { option: "maxBytes" });
  }
  if (!isSafeIntInRange(maxDepth, 1, 512)) {
    throw new GuardError("INVALID_GUARD_OPTION", 500, { option: "maxDepth" });
  }
  if (typeof allowSafeIntegers !== "boolean") {
    throw new GuardError("INVALID_GUARD_OPTION", 500, { option: "allowSafeIntegers" });
  }

  // Strictly enforce UTF-8 byte ceiling BEFORE any scanning or JSON.parse.
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new GuardError("JSON_MAX_BYTES_EXCEEDED", 413, { max_bytes: maxBytes });
  }

  let i = 0;
  const len = text.length;

  const skipWhitespace = () => {
    while (i < len) {
      const code = text.charCodeAt(i);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
        i += 1;
      } else {
        break;
      }
    }
  };

  const scanString = () => {
    if (text.charCodeAt(i) !== 0x22) {
      throw new GuardError("INVALID_JSON", 400);
    }
    const start = i;
    i += 1;

    while (i < len) {
      const code = text.charCodeAt(i);

      if (code === 0x22) {
        i += 1;
        return JSON.parse(text.slice(start, i));
      }

      if (code < 0x20) {
        throw new GuardError("CONTROL_CHARACTER", 400);
      }

      if (code === 0x5c) {
        i += 1;
        if (i >= len) {
          throw new GuardError("UNTERMINATED_STRING", 400);
        }
        const esc = text[i];
        if (SINGLE_ESCAPES.has(esc)) {
          i += 1;
          continue;
        }
        if (esc === "u") {
          const hex = text.slice(i + 1, i + 5);
          if (!HEX4_RE.test(hex)) {
            throw new GuardError("INVALID_JSON", 400);
          }
          const cp = parseInt(hex, 16);
          i += 5;

          if (cp >= 0xd800 && cp <= 0xdbff) {
            if (text[i] !== "\\" || text[i + 1] !== "u") {
              throw new GuardError("LONE_SURROGATE_FORBIDDEN", 400);
            }
            const hex2 = text.slice(i + 2, i + 6);
            if (!HEX4_RE.test(hex2)) {
              throw new GuardError("INVALID_JSON", 400);
            }
            const cp2 = parseInt(hex2, 16);
            if (cp2 < 0xdc00 || cp2 > 0xdfff) {
              throw new GuardError("LONE_SURROGATE_FORBIDDEN", 400);
            }
            i += 6;
          } else if (cp >= 0xdc00 && cp <= 0xdfff) {
            throw new GuardError("LONE_SURROGATE_FORBIDDEN", 400);
          }
          continue;
        }
        throw new GuardError("INVALID_JSON", 400);
      }

      if (code >= 0xd800 && code <= 0xdbff) {
        const nextCode = text.charCodeAt(i + 1);
        if (!(nextCode >= 0xdc00 && nextCode <= 0xdfff)) {
          throw new GuardError("LONE_SURROGATE_FORBIDDEN", 400);
        }
        i += 2;
        continue;
      }

      if (code >= 0xdc00 && code <= 0xdfff) {
        throw new GuardError("LONE_SURROGATE_FORBIDDEN", 400);
      }

      i += 1;
    }

    throw new GuardError("UNTERMINATED_STRING", 400);
  };

  const scanNumber = () => {
    if (!allowSafeIntegers) {
      throw new GuardError("FLOAT_OR_NUMERIC_JSON_FORBIDDEN", 400);
    }

    const start = i;
    if (text.charCodeAt(i) === 0x2d) {
      i += 1;
    }

    const first = text.charCodeAt(i);
    if (!(first >= 0x30 && first <= 0x39)) {
      throw new GuardError("INVALID_JSON", 400);
    }

    if (first === 0x30) {
      i += 1;
      const next = text.charCodeAt(i);
      if (next >= 0x30 && next <= 0x39) {
        throw new GuardError("INVALID_JSON", 400);
      }
    } else {
      while (i < len) {
        const digit = text.charCodeAt(i);
        if (digit >= 0x30 && digit <= 0x39) {
          i += 1;
        } else {
          break;
        }
      }
    }

    const tail = text[i];
    if (tail === "." || tail === "e" || tail === "E") {
      throw new GuardError("FLOAT_OR_NUMERIC_JSON_FORBIDDEN", 400);
    }

    const raw = text.slice(start, i);
    if (raw === "-0") {
      throw new GuardError("FLOAT_OR_NUMERIC_JSON_FORBIDDEN", 400);
    }
    const big = BigInt(raw);
    if (big < MIN_SAFE_BIGINT || big > MAX_SAFE_BIGINT) {
      throw new GuardError("FLOAT_OR_NUMERIC_JSON_FORBIDDEN", 400);
    }
    return Number(raw);
  };

  const stack = [];
  let rootSet = false;
  let rootValue;
  let mode = "VALUE";

  const attachValue = (val) => {
    if (stack.length === 0) {
      rootValue = val;
      rootSet = true;
      return;
    }
    const parent = stack[stack.length - 1];
    if (parent.type === "object") {
      Object.defineProperty(parent.value, parent.pendingKey, {
        value: val,
        writable: true,
        enumerable: true,
        configurable: true,
      });
      parent.pendingKey = null;
    } else {
      parent.value.push(val);
    }
  };

  while (true) {
    if (mode === "VALUE") {
      skipWhitespace();
      if (i >= len) {
        throw new GuardError("INVALID_JSON", 400);
      }
      const code = text.charCodeAt(i);

      if (code === 0x7b) {
        if (stack.length + 1 > maxDepth) {
          throw new GuardError("JSON_MAX_DEPTH_EXCEEDED", 400, { max_depth: maxDepth });
        }
        i += 1;
        skipWhitespace();
        const obj = {};
        if (text.charCodeAt(i) === 0x7d) {
          i += 1;
          attachValue(obj);
          mode = "AFTER_VALUE";
        } else {
          stack.push({ type: "object", value: obj, keys: new Set(), pendingKey: null });
          mode = "OBJECT_KEY";
        }
        continue;
      }

      if (code === 0x5b) {
        if (stack.length + 1 > maxDepth) {
          throw new GuardError("JSON_MAX_DEPTH_EXCEEDED", 400, { max_depth: maxDepth });
        }
        i += 1;
        skipWhitespace();
        const arr = [];
        if (text.charCodeAt(i) === 0x5d) {
          i += 1;
          attachValue(arr);
          mode = "AFTER_VALUE";
        } else {
          stack.push({ type: "array", value: arr });
          mode = "VALUE";
        }
        continue;
      }

      if (code === 0x22) {
        attachValue(scanString());
        mode = "AFTER_VALUE";
        continue;
      }

      if (code === 0x2d || (code >= 0x30 && code <= 0x39)) {
        attachValue(scanNumber());
        mode = "AFTER_VALUE";
        continue;
      }

      if (text.startsWith("true", i)) {
        i += 4;
        attachValue(true);
        mode = "AFTER_VALUE";
        continue;
      }
      if (text.startsWith("false", i)) {
        i += 5;
        attachValue(false);
        mode = "AFTER_VALUE";
        continue;
      }
      if (text.startsWith("null", i)) {
        i += 4;
        attachValue(null);
        mode = "AFTER_VALUE";
        continue;
      }

      throw new GuardError("INVALID_JSON", 400);
    }

    if (mode === "OBJECT_KEY") {
      skipWhitespace();
      if (i >= len || text.charCodeAt(i) !== 0x22) {
        throw new GuardError("OBJECT_KEY_REQUIRED", 400);
      }
      const key = scanString();
      const frame = stack[stack.length - 1];
      if (frame.keys.has(key)) {
        throw new GuardError("DUPLICATE_JSON_KEY", 400);
      }
      frame.keys.add(key);

      skipWhitespace();
      if (i >= len || text.charCodeAt(i) !== 0x3a) {
        throw new GuardError("COLON_REQUIRED", 400);
      }
      i += 1;
      frame.pendingKey = key;
      mode = "VALUE";
      continue;
    }

    // mode === "AFTER_VALUE"
    skipWhitespace();
    if (stack.length === 0) {
      break;
    }

    const frame = stack[stack.length - 1];
    const ch = text.charCodeAt(i);
    if (frame.type === "object") {
      if (ch === 0x7d) {
        i += 1;
        stack.pop();
        attachValue(frame.value);
        continue;
      }
      if (ch === 0x2c) {
        i += 1;
        mode = "OBJECT_KEY";
        continue;
      }
      throw new GuardError("COMMA_REQUIRED", 400);
    } else {
      if (ch === 0x5d) {
        i += 1;
        stack.pop();
        attachValue(frame.value);
        continue;
      }
      if (ch === 0x2c) {
        i += 1;
        mode = "VALUE";
        continue;
      }
      throw new GuardError("COMMA_REQUIRED", 400);
    }
  }

  skipWhitespace();
  if (!rootSet) {
    throw new GuardError("INVALID_JSON", 400);
  }
  if (i !== len) {
    throw new GuardError("TRAILING_JSON_DATA", 400);
  }
  return rootValue;
}

export function encodeXCashu(proofs) {
  if (!Array.isArray(proofs)) {
    throw new GuardError("X_CASHU_ARRAY_REQUIRED", 400);
  }
  return b64urlEncodeUtf8(canonicalJson(proofs));
}

export function decodeXCashu(
  headerValue,
  {
    maxHeaderBytes = DEFAULT_MAX_HEADER_BYTES,
    maxBytes = DEFAULT_MAX_JSON_BYTES,
    maxDepth = MAX_JSON_DEPTH,
  } = {},
) {
  const decoded = b64urlDecodeStrictUtf8(headerValue, { maxHeaderBytes, maxBytes });
  const proofs = parseStrictJson(decoded, {
    maxBytes,
    maxDepth,
    allowSafeIntegers: false,
  });
  if (!Array.isArray(proofs)) {
    throw new GuardError("X_CASHU_ARRAY_REQUIRED", 400);
  }
  return proofs;
}

export function parseSats(value, field = "sats") {
  if (typeof value === "bigint") {
    if (value < 0n) {
      throw new GuardError("INVALID_SATOSHI_DECIMAL", 400, { field });
    }
    return value;
  }
  if (typeof value !== "string" || !DECIMAL_SATS_RE.test(value)) {
    throw new GuardError("INVALID_SATOSHI_DECIMAL", 400, { field });
  }
  return BigInt(value);
}

export function isPowerOfTwo(value) {
  return typeof value === "bigint" && value > 0n && (value & (value - 1n)) === 0n;
}

export function computeInputFeeSats(feePpkSum) {
  if (typeof feePpkSum !== "bigint" || feePpkSum < 0n) {
    throw new GuardError("INVALID_SATOSHI_DECIMAL", 400, { field: "input_fee_ppk" });
  }
  return (feePpkSum + 999n) / 1000n;
}

export function validateProofs({
  proofs,
  keysets,
  frozenKeysetIds = [],
  strictNut00 = true,
  verifyY,
}) {
  if (typeof strictNut00 !== "boolean") {
    throw new GuardError("INVALID_GUARD_OPTION", 500, { option: "strictNut00" });
  }
  if (!Array.isArray(proofs)) {
    throw new GuardError("X_CASHU_ARRAY_REQUIRED", 400);
  }
  if (proofs.length === 0) {
    throw new GuardError("EMPTY_PROOF_ARRAY", 400);
  }
  if (proofs.length > MAX_PROOFS) {
    throw new GuardError("MAX_PROOFS_EXCEEDED", 400, {
      max_proofs: MAX_PROOFS,
      received: proofs.length,
    });
  }
  if (!isPlainObject(keysets)) {
    throw new GuardError("KEYSETS_UNCONFIGURED", 500);
  }
  if (typeof verifyY !== "function") {
    throw new GuardError("Y_VERIFIER_UNCONFIGURED", 500);
  }

  const frozenSet = new Set(
    Array.isArray(frozenKeysetIds) || frozenKeysetIds instanceof Set ? frozenKeysetIds : [],
  );

  const first = proofs[0];
  if (!isPlainObject(first)) {
    throw new GuardError("INVALID_PROOF", 400);
  }

  const mint = first.mint;
  const unit = first.unit;
  if (
    typeof mint !== "string" ||
    mint.length === 0 ||
    mint.length > MAX_MINT_ID_LENGTH ||
    typeof unit !== "string" ||
    unit.length === 0
  ) {
    throw new GuardError("INVALID_PROOF", 400);
  }

  // First pass: ensure every proof is an object and shares homogeneous mint & unit.
  for (const proof of proofs) {
    if (!isPlainObject(proof)) {
      throw new GuardError("INVALID_PROOF", 400);
    }
    if (proof.mint !== mint || proof.unit !== unit) {
      throw new GuardError("MIXED_MINT_OR_UNIT", 400);
    }
  }

  if (unit !== SAT_UNIT) {
    throw new GuardError("UNIT_MUST_BE_SAT", 400);
  }

  const seenY = new Set();
  const keysetIdSet = new Set();
  let amountSum = 0n;
  let feePpkSum = 0n;
  const ys = [];

  for (const proof of proofs) {
    const keysetId = proof.keyset_id;
    if (typeof keysetId !== "string" || keysetId.length === 0 || keysetId.length > MAX_KEYSET_ID_LENGTH) {
      throw new GuardError("UNKNOWN_KEYSET", 400);
    }

    if (!Object.hasOwn(keysets, keysetId)) {
      throw new GuardError("UNKNOWN_KEYSET", 400);
    }
    const keyset = keysets[keysetId];
    if (!isPlainObject(keyset) || keyset.mint !== mint || keyset.unit !== SAT_UNIT) {
      throw new GuardError("UNKNOWN_KEYSET", 400);
    }
    if (keyset.active !== true || keyset.frozen === true || frozenSet.has(keysetId)) {
      throw new GuardError(CASHU_ERR_KEYSET_INACTIVE, 400, {
        keyset_id: keysetId,
      });
    }

    const amount = parseSats(proof.amount, "amount");
    if (amount <= 0n) {
      throw new GuardError("NON_POSITIVE_AMOUNT", 400);
    }
    if (strictNut00 && !isPowerOfTwo(amount)) {
      throw new GuardError("NON_POWER_OF_TWO_DENOMINATION", 400, {
        amount: amount.toString(),
      });
    }

    if (
      typeof proof.secret !== "string" ||
      proof.secret.length === 0 ||
      Buffer.byteLength(proof.secret, "utf8") > MAX_SECRET_BYTES
    ) {
      throw new GuardError("INVALID_PROOF_SECRET", 400);
    }

    if (typeof proof.Y !== "string" || proof.Y.length === 0 || proof.Y.length > MAX_Y_HEX_LENGTH) {
      throw new GuardError("INVALID_Y_HEX", 400);
    }
    const y = proof.Y.toLowerCase();
    if (!HEX_LOWER_RE.test(y)) {
      throw new GuardError("INVALID_Y_HEX", 400);
    }
    if (seenY.has(y)) {
      throw new GuardError("DUPLICATE_Y", 400, { y_hash_prefix: yHashPrefix(y) });
    }
    seenY.add(y);

    // Production callers MUST pass a NUT-00 hash_to_curve(secret) verifier.
    let expectedRaw;
    try {
      expectedRaw = verifyY(proof.secret);
    } catch {
      throw new GuardError("Y_VERIFICATION_FAILED", 400);
    }
    if (typeof expectedRaw !== "string" || expectedRaw.length === 0 || expectedRaw.length > MAX_Y_HEX_LENGTH) {
      throw new GuardError("Y_SECRET_MISMATCH", 400);
    }
    const expectedY = expectedRaw.toLowerCase();
    if (!HEX_LOWER_RE.test(expectedY) || !timingSafeHexEqual(expectedY, y)) {
      throw new GuardError("Y_SECRET_MISMATCH", 400);
    }

    keysetIdSet.add(keysetId);
    amountSum += amount;
    feePpkSum += parseSats(keyset.input_fee_ppk, "input_fee_ppk");
    ys.push(y);
  }

  const feeSats = computeInputFeeSats(feePpkSum);
  if (feeSats > amountSum) {
    throw new GuardError("FEE_EXCEEDS_PROOF_AMOUNT", 400, {
      amount_sats: amountSum.toString(),
      fee_sats: feeSats.toString(),
    });
  }
  const netCreditedSats = amountSum - feeSats;
  const keysetIds = [...keysetIdSet].sort(compareAscii);

  return {
    mint,
    unit,
    keysetIds,
    ys,
    amountSum,
    feePpkSum,
    feeSats,
    netCreditedSats,
  };
}

function readBoundedFileUtf8(filePath, maxBytes) {
  const openFlags =
    fs.constants.O_RDONLY |
    fs.constants.O_NOFOLLOW |
    (fs.constants.O_NONBLOCK ?? 0);

  const fd = fs.openSync(filePath, openFlags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new GuardError("CORRUPT_SPENT_Y_STORE", 500);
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
        throw new GuardError("SPENT_Y_STORE_MAX_BYTES_EXCEEDED", 500, { max_bytes: maxBytes });
      }
      chunks.push(buf.subarray(0, n));
    }

    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, total));
  } finally {
    fs.closeSync(fd);
  }
}

export class SpentYStore {
  constructor(
    filePath,
    {
      maxStoreBytes = MAX_JSON_BYTES_CAP,
      maxLockAttempts = 200,
      lockWaitMs = 5,
      staleLockTtlMs = DEFAULT_STALE_LOCK_TTL_MS,
    } = {},
  ) {
    if (typeof filePath !== "string" || filePath.length === 0 || filePath.includes("\0")) {
      throw new GuardError("INVALID_STORE_PATH", 500);
    }
    if (!isSafeIntInRange(maxStoreBytes, 1, MAX_JSON_BYTES_CAP)) {
      throw new GuardError("INVALID_GUARD_OPTION", 500, { option: "maxStoreBytes" });
    }
    if (!isSafeIntInRange(maxLockAttempts, 1, 10_000)) {
      throw new GuardError("INVALID_GUARD_OPTION", 500, { option: "maxLockAttempts" });
    }
    if (!isSafeIntInRange(lockWaitMs, 1, 1_000)) {
      throw new GuardError("INVALID_GUARD_OPTION", 500, { option: "lockWaitMs" });
    }
    if (!isSafeIntInRange(staleLockTtlMs, 1, 86_400_000)) {
      throw new GuardError("INVALID_GUARD_OPTION", 500, { option: "staleLockTtlMs" });
    }
    this.filePath = filePath;
    this.lockPath = `${filePath}.lock`;
    this.maxStoreBytes = maxStoreBytes;
    this.maxLockAttempts = maxLockAttempts;
    this.lockWaitMs = lockWaitMs;
    this.staleLockTtlMs = staleLockTtlMs;
  }

  read() {
    let raw;
    try {
      raw = readBoundedFileUtf8(this.filePath, this.maxStoreBytes);
    } catch (error) {
      if (error && error.code === "ENOENT") {
        return { records: {} };
      }
      if (error instanceof GuardError) {
        throw error;
      }
      throw new GuardError("CORRUPT_SPENT_Y_STORE", 500);
    }

    let parsed;
    try {
      parsed = parseStrictJson(raw, {
        maxBytes: this.maxStoreBytes,
        maxDepth: MAX_JSON_DEPTH,
        allowSafeIntegers: true,
      });
    } catch {
      throw new GuardError("CORRUPT_SPENT_Y_STORE", 500);
    }

    if (!isPlainObject(parsed) || !isPlainObject(parsed.records)) {
      throw new GuardError("CORRUPT_SPENT_Y_STORE", 500);
    }
    return parsed;
  }

  inspectLockStaleness() {
    let stat;
    try {
      stat = fs.lstatSync(this.lockPath);
    } catch (error) {
      if (error && error.code === "ENOENT") {
        return { stale: false, missing: true };
      }
      throw new GuardError("SPENT_Y_LOCK_ERROR", 500);
    }
    if (!stat.isFile()) {
      throw new GuardError("SPENT_Y_LOCK_ERROR", 500);
    }

    const nowMs = Date.now();
    let raw = "";
    try {
      raw = readBoundedFileUtf8(this.lockPath, 4096);
    } catch (error) {
      if (error && error.code === "ENOENT") {
        return { stale: false, missing: true };
      }
      const fallbackAgeMs = nowMs - stat.mtimeMs;
      return {
        stale: fallbackAgeMs > 2 * this.staleLockTtlMs,
        missing: false,
        dev: stat.dev,
        ino: stat.ino,
      };
    }

    if (raw.length > 0) {
      try {
        const parsed = parseStrictJson(raw, {
          maxBytes: 4096,
          maxDepth: 8,
          allowSafeIntegers: true,
        });
        if (isPlainObject(parsed) && isSafeIntInRange(parsed.created_at_ms, 0)) {
          const ageMs = nowMs - parsed.created_at_ms;
          if (ageMs > 2 * this.staleLockTtlMs) {
            return { stale: true, missing: false, dev: stat.dev, ino: stat.ino };
          }
          if (ageMs > this.staleLockTtlMs && !isPidAlive(parsed.pid)) {
            return { stale: true, missing: false, dev: stat.dev, ino: stat.ino };
          }
          return { stale: false, missing: false, dev: stat.dev, ino: stat.ino };
        }
      } catch {
        // Corrupt or partial lock metadata falls through to mtime expiry.
      }
    }

    const fallbackAgeMs = nowMs - stat.mtimeMs;
    return {
      stale: fallbackAgeMs > 2 * this.staleLockTtlMs,
      missing: false,
      dev: stat.dev,
      ino: stat.ino,
    };
  }

  tryReclaimStaleLock() {
    const firstCheck = this.inspectLockStaleness();
    if (firstCheck.missing) {
      return true;
    }
    if (!firstCheck.stale) {
      return false;
    }

    const reclaimPath = `${this.lockPath}.reclaim`;
    const lockFlags =
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      fs.constants.O_WRONLY |
      fs.constants.O_NOFOLLOW;

    let reclaimFd;
    try {
      reclaimFd = fs.openSync(reclaimPath, lockFlags, 0o600);
    } catch (error) {
      if (error && error.code === "EEXIST") {
        try {
          const rStat = fs.lstatSync(reclaimPath);
          if (!rStat.isFile()) {
            throw new GuardError("SPENT_Y_LOCK_ERROR", 500);
          }
          if (Date.now() - rStat.mtimeMs > this.staleLockTtlMs) {
            const existingFd = fs.openSync(
              reclaimPath,
              fs.constants.O_RDONLY |
                fs.constants.O_NOFOLLOW |
                (fs.constants.O_NONBLOCK ?? 0),
            );
            try {
              const fdStat = fs.fstatSync(existingFd);
              const pathStat = fs.lstatSync(reclaimPath);
              if (!fdStat.isFile() || !pathStat.isFile()) {
                throw new GuardError("SPENT_Y_LOCK_ERROR", 500);
              }
              if (
                Date.now() - fdStat.mtimeMs > this.staleLockTtlMs &&
                fdStat.dev === rStat.dev &&
                fdStat.ino === rStat.ino &&
                pathStat.dev === fdStat.dev &&
                pathStat.ino === fdStat.ino
              ) {
                fs.unlinkSync(reclaimPath);
              }
            } finally {
              try {
                fs.closeSync(existingFd);
              } catch {
                // Ignore close error.
              }
            }
          }
        } catch (reclaimErr) {
          if (reclaimErr instanceof GuardError) {
            throw reclaimErr;
          }
          if (reclaimErr && reclaimErr.code === "ELOOP") {
            throw new GuardError("SPENT_Y_LOCK_ERROR", 500);
          }
          // Ignore concurrent reclaim cleanup race.
        }
        return false;
      }
      throw new GuardError("SPENT_Y_LOCK_ERROR", 500);
    }

    try {
      const secondCheck = this.inspectLockStaleness();
      if (secondCheck.missing) {
        return true;
      }
      if (
        secondCheck.stale &&
        secondCheck.dev === firstCheck.dev &&
        secondCheck.ino === firstCheck.ino
      ) {
        try {
          fs.unlinkSync(this.lockPath);
          return true;
        } catch (error) {
          if (error && error.code === "ENOENT") {
            return true;
          }
          throw new GuardError("SPENT_Y_LOCK_ERROR", 500);
        }
      }
      return false;
    } finally {
      try {
        const fdStat = fs.fstatSync(reclaimFd);
        const pathStat = fs.lstatSync(reclaimPath);
        if (fdStat.dev === pathStat.dev && fdStat.ino === pathStat.ino) {
          fs.unlinkSync(reclaimPath);
        }
      } catch {
        // Best-effort reclaim guard cleanup.
      }
      try {
        fs.closeSync(reclaimFd);
      } catch {
        // Ignore close error.
      }
    }
  }

  withLock(callback) {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });

    const lockFlags =
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      fs.constants.O_WRONLY |
      fs.constants.O_NOFOLLOW;

    const waitBuf = new Int32Array(new SharedArrayBuffer(4));
    let fd;
    let reclaimedOnce = false;
    for (let attempt = 0; attempt < this.maxLockAttempts; attempt += 1) {
      try {
        fd = fs.openSync(this.lockPath, lockFlags, 0o600);
        break;
      } catch (error) {
        if (!error || error.code !== "EEXIST") {
          throw new GuardError("SPENT_Y_LOCK_ERROR", 500);
        }
        if (this.tryReclaimStaleLock()) {
          if (!reclaimedOnce) {
            reclaimedOnce = true;
            attempt -= 1;
          }
          continue;
        }
        Atomics.wait(waitBuf, 0, 0, this.lockWaitMs);
      }
    }

    if (fd === undefined) {
      throw new GuardError("SPENT_Y_LOCK_TIMEOUT", 503);
    }

    try {
      const lockMeta = JSON.stringify({
        pid: process.pid,
        created_at_ms: Date.now(),
      });
      fs.writeFileSync(fd, lockMeta, "utf8");
      fs.fsyncSync(fd);
    } catch {
      try {
        fs.unlinkSync(this.lockPath);
      } catch {
        // Best-effort rollback on failed lock metadata write.
      }
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
      throw new GuardError("SPENT_Y_LOCK_ERROR", 500);
    }

    try {
      return callback();
    } finally {
      try {
        const fdStat = fs.fstatSync(fd);
        const pathStat = fs.lstatSync(this.lockPath);
        if (fdStat.dev === pathStat.dev && fdStat.ino === pathStat.ino) {
          fs.unlinkSync(this.lockPath);
        }
      } catch {
        // Best-effort lock cleanup.
      } finally {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close error.
        }
      }
    }
  }

  write(state) {
    const serialized = JSON.stringify(state);
    if (Buffer.byteLength(serialized, "utf8") > this.maxStoreBytes) {
      throw new GuardError("SPENT_Y_STORE_MAX_BYTES_EXCEEDED", 500, { max_bytes: this.maxStoreBytes });
    }

    const tmpPath = `${this.filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    const tmpFlags =
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      fs.constants.O_WRONLY |
      fs.constants.O_NOFOLLOW;

    let fd;
    try {
      fd = fs.openSync(tmpPath, tmpFlags, 0o600);
      fs.writeFileSync(fd, serialized, "utf8");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(tmpPath, this.filePath);
    } catch {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close error on rollback.
        }
      }
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore temp unlink error on rollback.
      }
      throw new GuardError("SPENT_Y_STORE_WRITE_FAILED", 500);
    }
  }

  reserve(ys, reservationId) {
    if (!Array.isArray(ys) || ys.length === 0) {
      throw new GuardError("EMPTY_PROOF_ARRAY", 400);
    }
    if (typeof reservationId !== "string" || !SHA256_HEX_RE.test(reservationId)) {
      throw new GuardError("INVALID_RESERVATION_ID", 500);
    }

    const normalized = [];
    const batchSeen = new Set();
    for (const rawY of ys) {
      if (typeof rawY !== "string" || rawY.length === 0 || rawY.length > MAX_Y_HEX_LENGTH) {
        throw new GuardError("INVALID_Y_HEX", 400);
      }
      const y = rawY.toLowerCase();
      if (!HEX_LOWER_RE.test(y)) {
        throw new GuardError("INVALID_Y_HEX", 400);
      }
      if (batchSeen.has(y)) {
        throw new GuardError("DUPLICATE_Y", 400, { y_hash_prefix: yHashPrefix(y) });
      }
      batchSeen.add(y);
      normalized.push(y);
    }

    return this.withLock(() => {
      const state = this.read();

      for (const y of normalized) {
        if (Object.hasOwn(state.records, y)) {
          throw new GuardError("REPLAY_Y", 409, {
            y_hash_prefix: yHashPrefix(y),
            status: state.records[y]?.status ?? "unknown",
          });
        }
      }

      for (const y of normalized) {
        Object.defineProperty(state.records, y, {
          value: {
            reservation_id: reservationId,
            status: "reserved",
          },
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }

      this.write(state);
    });
  }

  settle(ys, reservationId, result) {
    if (!Array.isArray(ys) || ys.length === 0) {
      throw new GuardError("EMPTY_PROOF_ARRAY", 400);
    }
    if (typeof reservationId !== "string" || !SHA256_HEX_RE.test(reservationId)) {
      throw new GuardError("INVALID_RESERVATION_ID", 500);
    }
    if (!isPlainObject(result) || typeof result.status !== "string" || result.status.length === 0) {
      throw new GuardError("INVALID_SETTLEMENT_RESULT", 500);
    }

    return this.withLock(() => {
      const state = this.read();

      for (const rawY of ys) {
        const y = String(rawY).toLowerCase();
        if (!Object.hasOwn(state.records, y)) {
          throw new GuardError("RESERVATION_LOST", 500);
        }
        const record = state.records[y];
        if (!isPlainObject(record) || record.reservation_id !== reservationId || record.status !== "reserved") {
          throw new GuardError("RESERVATION_LOST", 500);
        }
      }

      for (const rawY of ys) {
        const y = String(rawY).toLowerCase();
        const record = state.records[y];
        record.status = result.status;
        record.result = result;
      }

      this.write(state);
    });
  }
}

export function makeChangeHeader({
  reservationId,
  amountSats,
  kind,
  ys,
  mint,
  unit,
  keysetIds,
  hmacSecret,
}) {
  const secretKey = requireHmacSecret(hmacSecret);

  if (typeof reservationId !== "string" || !SHA256_HEX_RE.test(reservationId)) {
    throw new GuardError("INVALID_RESERVATION_ID", 500);
  }
  const amount = parseSats(amountSats, "amount_sats");
  if (!VALID_CHANGE_KINDS.has(kind)) {
    throw new GuardError("INVALID_CHANGE_KIND", 500);
  }
  if (typeof mint !== "string" || mint.length === 0 || mint.length > MAX_MINT_ID_LENGTH) {
    throw new GuardError("INVALID_CHANGE_MINT", 400);
  }
  if (typeof unit !== "string" || unit.length === 0 || unit.length > MAX_UNIT_LENGTH) {
    throw new GuardError("INVALID_CHANGE_UNIT", 400);
  }
  if (!Array.isArray(keysetIds) || keysetIds.length === 0) {
    throw new GuardError("INVALID_KEYSET_IDS", 400);
  }
  if (keysetIds.length > MAX_PROOFS) {
    throw new GuardError("MAX_PROOFS_EXCEEDED", 400, {
      max_proofs: MAX_PROOFS,
      received: keysetIds.length,
    });
  }
  const normalizedKeysetIds = [];
  const seenKeysets = new Set();
  for (const rawKs of keysetIds) {
    if (typeof rawKs !== "string" || rawKs.length === 0 || rawKs.length > MAX_KEYSET_ID_LENGTH) {
      throw new GuardError("INVALID_KEYSET_IDS", 400);
    }
    if (!seenKeysets.has(rawKs)) {
      seenKeysets.add(rawKs);
      normalizedKeysetIds.push(rawKs);
    }
  }
  normalizedKeysetIds.sort(compareAscii);

  if (!Array.isArray(ys) || ys.length === 0) {
    throw new GuardError("EMPTY_PROOF_ARRAY", 400);
  }
  if (ys.length > MAX_PROOFS) {
    throw new GuardError("MAX_PROOFS_EXCEEDED", 400, {
      max_proofs: MAX_PROOFS,
      received: ys.length,
    });
  }

  const normalizedY = [];
  const seen = new Set();
  for (const rawY of ys) {
    if (typeof rawY !== "string" || rawY.length === 0 || rawY.length > MAX_Y_HEX_LENGTH) {
      throw new GuardError("INVALID_Y_HEX", 400);
    }
    const y = rawY.toLowerCase();
    if (!HEX_LOWER_RE.test(y) || seen.has(y)) {
      throw new GuardError("INVALID_Y_HEX", 400);
    }
    seen.add(y);
    normalizedY.push(y);
  }
  normalizedY.sort(compareAscii);

  const payload = {
    version: 1,
    reservation_id: reservationId,
    mint,
    unit,
    keyset_ids: normalizedKeysetIds,
    amount_sats: amount.toString(),
    kind,
    Y: normalizedY,
  };
  const body = b64urlEncodeUtf8(canonicalJson(payload));
  const digest = hmacSha256Hex(secretKey, body);
  return `${body}.${digest}`;
}

export function verifyChangeHeader(
  headerValue,
  {
    hmacSecret,
    expectedMint,
    expectedUnit,
    expectedKeysetIds,
    store,
    maxHeaderBytes = DEFAULT_MAX_HEADER_BYTES,
    maxBytes = DEFAULT_MAX_JSON_BYTES,
  } = {},
) {
  const secretKey = requireHmacSecret(hmacSecret);

  if (typeof expectedMint !== "string" || expectedMint.length === 0 || expectedMint.length > MAX_MINT_ID_LENGTH) {
    throw new GuardError("EXPECTED_MINT_REQUIRED", 500);
  }
  if (typeof expectedUnit !== "string" || expectedUnit.length === 0 || expectedUnit.length > MAX_UNIT_LENGTH) {
    throw new GuardError("EXPECTED_UNIT_REQUIRED", 500);
  }
  if (!isSafeIntInRange(maxHeaderBytes, 1, MAX_JSON_BYTES_CAP)) {
    throw new GuardError("INVALID_GUARD_OPTION", 500, { option: "maxHeaderBytes" });
  }
  if (!isSafeIntInRange(maxBytes, 1, MAX_JSON_BYTES_CAP)) {
    throw new GuardError("INVALID_GUARD_OPTION", 500, { option: "maxBytes" });
  }

  let allowedKeysets = null;
  if (expectedKeysetIds !== undefined) {
    const iterable =
      Array.isArray(expectedKeysetIds) || expectedKeysetIds instanceof Set
        ? [...expectedKeysetIds]
        : null;
    if (!iterable || iterable.length === 0) {
      throw new GuardError("INVALID_GUARD_OPTION", 500, { option: "expectedKeysetIds" });
    }
    allowedKeysets = new Set();
    for (const ks of iterable) {
      if (typeof ks !== "string" || ks.length === 0 || ks.length > MAX_KEYSET_ID_LENGTH) {
        throw new GuardError("INVALID_GUARD_OPTION", 500, { option: "expectedKeysetIds" });
      }
      allowedKeysets.add(ks);
    }
  }

  if (store !== undefined && (!store || typeof store.read !== "function")) {
    throw new GuardError("STORE_UNCONFIGURED", 500);
  }

  if (typeof headerValue !== "string" || headerValue.length === 0) {
    throw new GuardError("INVALID_CHANGE_HEADER", 400);
  }
  if (Buffer.byteLength(headerValue, "utf8") > maxHeaderBytes) {
    throw new GuardError("HEADER_MAX_BYTES_EXCEEDED", 413, { max_bytes: maxHeaderBytes });
  }

  const dotIdx = headerValue.indexOf(".");
  if (dotIdx <= 0 || headerValue.indexOf(".", dotIdx + 1) !== -1) {
    throw new GuardError("INVALID_CHANGE_HEADER", 400);
  }

  const body = headerValue.slice(0, dotIdx);
  const digest = headerValue.slice(dotIdx + 1);
  if (!SHA256_HEX_RE.test(digest)) {
    throw new GuardError("INVALID_CHANGE_HEADER", 400);
  }

  const expectedDigest = hmacSha256Hex(secretKey, body);
  if (!timingSafeHexEqual(digest, expectedDigest)) {
    throw new GuardError("INVALID_CHANGE_DIGEST", 400);
  }

  const decoded = b64urlDecodeStrictUtf8(body, { maxHeaderBytes, maxBytes });
  const payload = parseStrictJson(decoded, {
    maxBytes,
    maxDepth: MAX_JSON_DEPTH,
    allowSafeIntegers: true,
  });

  if (
    !isPlainObject(payload) ||
    payload.version !== 1 ||
    typeof payload.reservation_id !== "string" ||
    !SHA256_HEX_RE.test(payload.reservation_id) ||
    typeof payload.mint !== "string" ||
    payload.mint.length === 0 ||
    payload.mint.length > MAX_MINT_ID_LENGTH ||
    typeof payload.unit !== "string" ||
    payload.unit.length === 0 ||
    payload.unit.length > MAX_UNIT_LENGTH ||
    !Array.isArray(payload.keyset_ids) ||
    payload.keyset_ids.length === 0 ||
    payload.keyset_ids.length > MAX_PROOFS ||
    typeof payload.amount_sats !== "string" ||
    !DECIMAL_SATS_RE.test(payload.amount_sats) ||
    !VALID_CHANGE_KINDS.has(payload.kind) ||
    !Array.isArray(payload.Y) ||
    payload.Y.length === 0 ||
    payload.Y.length > MAX_PROOFS
  ) {
    throw new GuardError("INVALID_CHANGE_HEADER", 400);
  }

  const expectedKeys = [
    "Y",
    "amount_sats",
    "keyset_ids",
    "kind",
    "mint",
    "reservation_id",
    "unit",
    "version",
  ];
  const actualKeys = Object.keys(payload).sort(compareAscii);
  if (actualKeys.length !== expectedKeys.length || actualKeys.some((k, idx) => k !== expectedKeys[idx])) {
    throw new GuardError("INVALID_CHANGE_HEADER", 400);
  }

  for (let idx = 0; idx < payload.keyset_ids.length; idx += 1) {
    const ks = payload.keyset_ids[idx];
    if (typeof ks !== "string" || ks.length === 0 || ks.length > MAX_KEYSET_ID_LENGTH) {
      throw new GuardError("INVALID_CHANGE_HEADER", 400);
    }
    if (idx > 0 && compareAscii(payload.keyset_ids[idx - 1], ks) >= 0) {
      throw new GuardError("INVALID_CHANGE_HEADER", 400);
    }
  }

  for (let idx = 0; idx < payload.Y.length; idx += 1) {
    const y = payload.Y[idx];
    if (typeof y !== "string" || y.length === 0 || y.length > MAX_Y_HEX_LENGTH || !HEX_LOWER_RE.test(y)) {
      throw new GuardError("INVALID_CHANGE_HEADER", 400);
    }
    if (idx > 0 && compareAscii(payload.Y[idx - 1], y) >= 0) {
      throw new GuardError("INVALID_CHANGE_HEADER", 400);
    }
  }

  if (b64urlEncodeUtf8(canonicalJson(payload)) !== body) {
    throw new GuardError("INVALID_CHANGE_HEADER", 400);
  }

  if (payload.mint !== expectedMint) {
    throw new GuardError("CHANGE_MINT_MISMATCH", 400);
  }
  if (payload.unit !== expectedUnit) {
    throw new GuardError("CHANGE_UNIT_MISMATCH", 400);
  }
  if (allowedKeysets !== null) {
    for (const ks of payload.keyset_ids) {
      if (!allowedKeysets.has(ks)) {
        throw new GuardError("CHANGE_KEYSET_MISMATCH", 400);
      }
    }
  }
  if (store !== undefined) {
    const state = store.read();
    for (const y of payload.Y) {
      if (!Object.hasOwn(state.records, y)) {
        throw new GuardError("CHANGE_RESERVATION_INVALID", 400);
      }
      const rec = state.records[y];
      if (
        !isPlainObject(rec) ||
        rec.reservation_id !== payload.reservation_id ||
        (rec.status !== "settled" && rec.status !== "refunded")
      ) {
        throw new GuardError("CHANGE_RESERVATION_INVALID", 400);
      }
    }
  }

  return {
    version: payload.version,
    reservation_id: payload.reservation_id,
    mint: payload.mint,
    unit: payload.unit,
    keyset_ids: payload.keyset_ids,
    amount_sats: BigInt(payload.amount_sats),
    kind: payload.kind,
    Y: payload.Y,
  };
}

function parsePricing(pricing) {
  if (!isPlainObject(pricing)) {
    throw new GuardError("INVALID_PRICING", 500);
  }
  return {
    cached: parseSats(pricing.cached_input_sats_per_token, "cached_input_sats_per_token"),
    uncached: parseSats(pricing.uncached_input_sats_per_token, "uncached_input_sats_per_token"),
    output: parseSats(pricing.output_sats_per_token, "output_sats_per_token"),
  };
}

export function tokenCost(result, pricing) {
  if (!isPlainObject(result)) {
    throw new GuardError("INVALID_UPSTREAM_RESPONSE", 502);
  }
  const rates = parsePricing(pricing);
  const cached = parseSats(result.cached_input_tokens ?? "0", "cached_input_tokens");
  const uncached = parseSats(result.uncached_input_tokens ?? "0", "uncached_input_tokens");
  const output = parseSats(result.output_tokens ?? "0", "output_tokens");

  return cached * rates.cached + uncached * rates.uncached + output * rates.output;
}

export async function guardRequest({
  xCashuHeader,
  requiredQuoteSats,
  keysets,
  frozenKeysetIds = [],
  store,
  verifyY,
  strictNut00 = true,
  mintAction,
  upstream,
  pricing,
  hmacSecret,
  maxHeaderBytes = DEFAULT_MAX_HEADER_BYTES,
  maxBytes = DEFAULT_MAX_JSON_BYTES,
  maxDepth = MAX_JSON_DEPTH,
}) {
  if (!store || typeof store.reserve !== "function" || typeof store.settle !== "function") {
    throw new GuardError("STORE_UNCONFIGURED", 500);
  }
  if (typeof upstream !== "function") {
    throw new GuardError("UPSTREAM_UNCONFIGURED", 500);
  }
  if (typeof mintAction !== "function") {
    throw new GuardError("CONFIG_INVALID", 500, { field: "mintAction" });
  }
  // Pre-validate HMAC key & pricing config before consuming or reserving any customer proofs.
  requireHmacSecret(hmacSecret);
  parsePricing(pricing);

  const proofs = decodeXCashu(xCashuHeader, { maxHeaderBytes, maxBytes, maxDepth });
  const accounting = validateProofs({
    proofs,
    keysets,
    frozenKeysetIds,
    strictNut00,
    verifyY,
  });

  const required = parseSats(requiredQuoteSats, "required_quote_sats");
  if (accounting.netCreditedSats < required) {
    throw new GuardError("INSUFFICIENT_CREDIT", 402, {
      required_quote_sats: required.toString(),
      net_credited_sats: accounting.netCreditedSats.toString(),
      shortfall_sats: (required - accounting.netCreditedSats).toString(),
      proofs_consumed: false,
    });
  }

  const reservationId = sha256Hex(
    canonicalJson({
      Y: [...accounting.ys].sort(compareAscii),
      mint: accounting.mint,
      unit: accounting.unit,
      keyset_ids: accounting.keysetIds,
      required_quote_sats: required.toString(),
    }),
  );

  // Atomically reserve spent-Y commitments BEFORE invoking the mint or upstream LLM.
  store.reserve(accounting.ys, reservationId);

  // Fail closed on mint settlement refusal or any error (including GuardError):
  // never call upstream and never issue a change/refund voucher if mint settlement did not succeed.
  let mintSucceeded = false;
  try {
    const mintReceipt = await mintAction(proofs);
    mintSucceeded = isMintSettlementAccepted(mintReceipt);
  } catch {
    mintSucceeded = false;
  }
  if (!mintSucceeded) {
    try {
      store.settle(accounting.ys, reservationId, {
        status: "mint_failed",
        actual_cost_sats: "0",
        charged_sats: "0",
        overage_sats: "0",
        change_sats: "0",
      });
    } catch {
      // Fail-closed: never leak SPENT_Y_LOCK_*; always emit uniform 502 MINT_SETTLEMENT_FAILED.
    }
    throw new GuardError("MINT_SETTLEMENT_FAILED", 502);
  }

  let actualCost = 0n;
  let chargedSats = 0n;
  let overageSats = 0n;
  let resultStatus = "settled";
  let changeKind = "change";

  let response;
  let upstreamThrew = false;
  try {
    response = await upstream();
  } catch {
    upstreamThrew = true;
  }

  if (upstreamThrew || !isPlainObject(response) || !isSafeIntInRange(response.status, 100, 599)) {
    resultStatus = "refunded";
    changeKind = "refund";
    actualCost = 0n;
    chargedSats = 0n;
    overageSats = 0n;
  } else {
    let outputTokens = 0n;
    let outputTokensValid = true;
    try {
      outputTokens = parseSats(response.output_tokens ?? "0", "output_tokens");
    } catch {
      outputTokensValid = false;
    }

    if (!outputTokensValid || response.status >= 500 || outputTokens === 0n) {
      resultStatus = "refunded";
      changeKind = "refund";
      actualCost = 0n;
      chargedSats = 0n;
      overageSats = 0n;
    } else {
      // Upstream succeeded and delivered output_tokens > 0: NEVER grant a free 100% refund.
      let costValid = true;
      try {
        actualCost = tokenCost(response, pricing);
      } catch {
        costValid = false;
      }

      if (!costValid) {
        // Malformed usage counters after delivering output: fail closed by charging full credited balance.
        resultStatus = "settled";
        changeKind = "capped";
        actualCost = accounting.netCreditedSats;
        chargedSats = accounting.netCreditedSats;
        overageSats = 0n;
      } else if (actualCost > accounting.netCreditedSats) {
        // Delivered output exceeded prepaid credit: cap charged cost at netCreditedSats, 0 change, no voucher.
        resultStatus = "settled";
        changeKind = "capped";
        chargedSats = accounting.netCreditedSats;
        overageSats = actualCost - accounting.netCreditedSats;
      } else {
        resultStatus = "settled";
        changeKind = "change";
        chargedSats = actualCost;
        overageSats = 0n;
      }
    }
  }

  const changeSats = accounting.netCreditedSats - chargedSats;
  if (
    actualCost < 0n ||
    chargedSats < 0n ||
    overageSats < 0n ||
    changeSats < 0n ||
    chargedSats + changeSats !== accounting.netCreditedSats ||
    chargedSats + overageSats !== actualCost ||
    accounting.netCreditedSats + accounting.feeSats !== accounting.amountSum
  ) {
    throw new GuardError("CONSERVATION_VIOLATION", 500);
  }

  const changeHeader =
    changeKind === "capped"
      ? null
      : makeChangeHeader({
          reservationId,
          amountSats: changeSats,
          kind: changeKind,
          ys: accounting.ys,
          mint: accounting.mint,
          unit: accounting.unit,
          keysetIds: accounting.keysetIds,
          hmacSecret,
        });

  store.settle(accounting.ys, reservationId, {
    status: resultStatus,
    actual_cost_sats: actualCost.toString(),
    charged_sats: chargedSats.toString(),
    overage_sats: overageSats.toString(),
    change_sats: changeSats.toString(),
  });

  return {
    reservation_id: reservationId,
    mint: accounting.mint,
    unit: accounting.unit,
    keyset_ids: accounting.keysetIds,
    amount_sats: accounting.amountSum.toString(),
    fee_sats: accounting.feeSats.toString(),
    net_credited_sats: accounting.netCreditedSats.toString(),
    actual_cost_sats: actualCost.toString(),
    charged_sats: chargedSats.toString(),
    overage_sats: overageSats.toString(),
    change_sats: changeSats.toString(),
    change_header: changeHeader,
    status: resultStatus,
    kind: changeKind,
  };
}

export async function runCli(argv, env = process.env) {
  const [cmd, ...rest] = argv;

  if (!cmd || cmd === "--help" || cmd === "-h") {
    return {
      code: 0,
      stdout:
        "Usage:\n" +
        "  cashu-change-refund-guard.mjs calc-fee <amount_sats> <input_fee_ppk> [proof_count]\n" +
        "  CASHU_CHANGE_HMAC_SECRET=<>=32B> cashu-change-refund-guard.mjs verify-change <change_header> <expected_mint> [expected_unit]\n",
    };
  }

  if (cmd === "calc-fee" && (rest.length === 2 || rest.length === 3)) {
    try {
      const amount = parseSats(rest[0], "amount_sats");
      const ppk = parseSats(rest[1], "input_fee_ppk");
      const count = rest.length === 3 ? parseSats(rest[2], "proof_count") : 1n;
      if (count < 1n || count > BigInt(MAX_PROOFS)) {
        return { code: 2, stdout: JSON.stringify({ error: "INVALID_PROOF_COUNT" }) + "\n" };
      }
      const fee = computeInputFeeSats(ppk * count);
      if (fee > amount) {
        return { code: 1, stdout: JSON.stringify({ error: "FEE_EXCEEDS_PROOF_AMOUNT", fee_sats: fee.toString() }) + "\n" };
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          amount_sats: amount.toString(),
          fee_sats: fee.toString(),
          net_credited_sats: (amount - fee).toString(),
        }) + "\n",
      };
    } catch (err) {
      return { code: 2, stdout: JSON.stringify({ error: err instanceof GuardError ? err.code : "INVALID_ARGS" }) + "\n" };
    }
  }

  if (cmd === "verify-change" && (rest.length === 2 || rest.length === 3)) {
    try {
      const parsed = verifyChangeHeader(rest[0], {
        hmacSecret: env?.CASHU_CHANGE_HMAC_SECRET,
        expectedMint: rest[1],
        expectedUnit: rest[2] ?? SAT_UNIT,
      });
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          version: parsed.version,
          reservation_id: parsed.reservation_id,
          mint: parsed.mint,
          unit: parsed.unit,
          keyset_ids: parsed.keyset_ids,
          amount_sats: parsed.amount_sats.toString(),
          kind: parsed.kind,
          Y_count: parsed.Y.length,
        }) + "\n",
      };
    } catch (err) {
      return { code: 1, stdout: JSON.stringify({ ok: false, error: err instanceof GuardError ? err.code : "INVALID_CHANGE_HEADER" }) + "\n" };
    }
  }

  return { code: 2, stdout: JSON.stringify({ error: "INVALID_ARGUMENTS" }) + "\n" };
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  runCli(process.argv.slice(2))
    .then(({ code, stdout }) => {
      process.stdout.write(stdout);
      process.exitCode = code;
    })
    .catch((err) => {
      const code = err instanceof GuardError ? err.code : "UNEXPECTED_ERROR";
      process.stderr.write(`${code}\n`);
      process.exitCode = 1;
    });
}
