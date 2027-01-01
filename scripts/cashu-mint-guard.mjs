#!/usr/bin/env node
// Deterministic Multi-Mint Cashu Float, Keyset-Rotation (12005) & Failover Guard.
// Node.js standard library only. Exact BigInt / safe-integer satoshi math (zero floats).

import dns from "node:dns/promises";
import fs from "node:fs";
import https from "node:https";
import net from "node:net";
import { pathToFileURL } from "node:url";

export const STATES = Object.freeze([
  "HEALTHY",
  "DEGRADED",
  "QUARANTINED",
  "RECOVERING",
]);

export const MIN_INVOICE_SATS = 200n;
export const LOW_VALUE_MAX_SATS = 399n;
export const OPTIMAL_MIN_SATS = 400n;
export const MAX_INPUT_FEE_PPK = 1000;
export const DEFAULT_SWEEP_FEE_SATS = 10n;
export const DEFAULT_MAX_MINT_FLOAT_SATS = 250_000n;
export const DEFAULT_DEGRADED_QUOTE_CEILING_SATS = 10_000n;
export const QUARANTINE_FAILURE_THRESHOLD = 3;
export const RECOVERY_HEALTHY_STREAK = 5;
export const CASHU_ERR_KEYSET_INACTIVE = 12005;
export const DEFAULT_MAX_JSON_BYTES = 1_048_576;
export const MAX_JSON_FILE_BYTES_CAP = 16_777_216;
export const MAX_JSON_DEPTH = 64;

const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

const STATE_SET = new Set(STATES);
const ROOT_KEYS = new Set([
  "version",
  "sweep_fee_sats",
  "max_mint_float_sats",
  "degraded_quote_ceiling_sats",
  "swap_drain_ms",
  "max_swap_drain_proofs",
  "mints",
]);
const OPTIONAL_ROOT_KEYS = new Set(["require_multi_mint_quorum"]);
const MINT_KEYS = new Set([
  "id",
  "url",
  "state",
  "hot_float_sats",
  "active_keyset_id",
  "frozen_keyset_ids",
  "swap_drain_until_ms",
  "swap_drain_count",
  "failure_count",
  "healthy_streak",
]);

const IPV4_DECIMAL_RE = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const HEX4_RE = /^[0-9a-fA-F]{4}$/;
const HEX1_4_RE = /^[0-9a-fA-F]{1,4}$/;
const SINGLE_ESCAPES = new Set(['"', "\\", "/", "b", "f", "n", "r", "t"]);

const TLS_ERROR_CODES = new Set([
  "CERT_HAS_EXPIRED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "EPROTO",
]);

function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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

function toNonNegativeBigInt(value, fieldName) {
  if (typeof value === "bigint") {
    if (value < 0n) {
      throw new RangeError(`${fieldName} must be a non-negative integer`);
    }
    return value;
  }
  if (isSafeIntInRange(value, 0)) {
    return BigInt(value);
  }
  throw new RangeError(`${fieldName} must be a non-negative safe integer`);
}

export function ceilDiv(a, b) {
  if (typeof a !== "bigint" || typeof b !== "bigint" || a < 0n || b <= 0n) {
    throw new RangeError("ceilDiv expects non-negative BigInt numerator and positive BigInt denominator");
  }
  return (a + b - 1n) / b;
}

export function sweepThreshold(sweepFeeSats) {
  if (typeof sweepFeeSats !== "bigint" || sweepFeeSats < 0n) {
    throw new RangeError("sweepThreshold expects a non-negative BigInt");
  }
  // T* = ceil(11 * C_s / 3)
  return ceilDiv(11n * sweepFeeSats, 3n);
}

function scanStrictJson(text, maxDepth) {
  let i = 0;

  const ws = () => {
    while (i < text.length) {
      const code = text.charCodeAt(i);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
        i += 1;
      } else {
        break;
      }
    }
  };

  const scanString = () => {
    if (text[i] !== '"') {
      throw new SyntaxError(`expected string at ${i}`);
    }
    const start = i;
    i += 1;

    while (i < text.length) {
      const code = text.charCodeAt(i);

      if (code === 0x22) {
        i += 1;
        return JSON.parse(text.slice(start, i));
      }

      if (code < 0x20) {
        throw new SyntaxError(`unescaped control character at ${i}`);
      }

      if (code === 0x5c) {
        i += 1;
        if (i >= text.length) {
          throw new SyntaxError("unterminated escape sequence");
        }
        const esc = text[i];
        if (SINGLE_ESCAPES.has(esc)) {
          i += 1;
          continue;
        }
        if (esc === "u") {
          const hex = text.slice(i + 1, i + 5);
          if (!HEX4_RE.test(hex)) {
            throw new SyntaxError(`invalid unicode escape at ${i}`);
          }
          const cp = parseInt(hex, 16);
          i += 5;

          if (cp >= 0xd800 && cp <= 0xdbff) {
            if (text[i] !== "\\" || text[i + 1] !== "u") {
              throw new SyntaxError(`lone surrogate forbidden at ${i - 6}`);
            }
            const hex2 = text.slice(i + 2, i + 6);
            if (!HEX4_RE.test(hex2)) {
              throw new SyntaxError(`invalid unicode escape at ${i + 1}`);
            }
            const cp2 = parseInt(hex2, 16);
            if (cp2 < 0xdc00 || cp2 > 0xdfff) {
              throw new SyntaxError(`lone surrogate forbidden at ${i - 6}`);
            }
            i += 6;
          } else if (cp >= 0xdc00 && cp <= 0xdfff) {
            throw new SyntaxError(`lone surrogate forbidden at ${i - 6}`);
          }
          continue;
        }
        throw new SyntaxError(`invalid escape sequence at ${i}`);
      }

      if (code >= 0xd800 && code <= 0xdbff) {
        const nextCode = text.charCodeAt(i + 1);
        if (!(nextCode >= 0xdc00 && nextCode <= 0xdfff)) {
          throw new SyntaxError(`lone surrogate forbidden at ${i}`);
        }
        i += 2;
        continue;
      }

      if (code >= 0xdc00 && code <= 0xdfff) {
        throw new SyntaxError(`lone surrogate forbidden at ${i}`);
      }

      i += 1;
    }

    throw new SyntaxError("unterminated string");
  };

  const scanNumber = () => {
    const start = i;
    if (text[i] === "-") {
      i += 1;
    }

    const first = text.charCodeAt(i);
    if (!(first >= 0x30 && first <= 0x39)) {
      throw new SyntaxError(`invalid number at ${start}`);
    }

    if (first === 0x30) {
      i += 1;
      const next = text.charCodeAt(i);
      if (next >= 0x30 && next <= 0x39) {
        throw new SyntaxError(`leading zero at ${start}`);
      }
    } else {
      while (i < text.length) {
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
      throw new SyntaxError(`floating-point number forbidden at ${start}`);
    }

    const raw = text.slice(start, i);
    if (raw === "-0") {
      throw new SyntaxError(`negative zero forbidden at ${start}`);
    }
    const big = BigInt(raw);
    if (big < MIN_SAFE_BIGINT || big > MAX_SAFE_BIGINT) {
      throw new SyntaxError(`unsafe integer at ${start}`);
    }
  };

  const scanValue = (depth) => {
    ws();
    const ch = text[i];

    if (ch === "{") {
      scanObject(depth + 1);
      return;
    }
    if (ch === "[") {
      scanArray(depth + 1);
      return;
    }
    if (ch === '"') {
      scanString();
      return;
    }
    if (ch === "-" || (text.charCodeAt(i) >= 0x30 && text.charCodeAt(i) <= 0x39)) {
      scanNumber();
      return;
    }

    for (const literal of ["true", "false", "null"]) {
      if (text.startsWith(literal, i)) {
        i += literal.length;
        return;
      }
    }

    throw new SyntaxError(`invalid JSON token at ${i}`);
  };

  const scanObject = (depth) => {
    if (depth > maxDepth) {
      throw new SyntaxError("JSON nesting depth exceeded");
    }
    i += 1;
    ws();
    const keys = new Set();

    if (text[i] === "}") {
      i += 1;
      return;
    }

    while (true) {
      ws();
      const key = scanString();
      if (keys.has(key)) {
        throw new SyntaxError(`duplicate key: ${key}`);
      }
      keys.add(key);

      ws();
      if (text[i] !== ":") {
        throw new SyntaxError(`expected ':' at ${i}`);
      }
      i += 1;
      scanValue(depth);
      ws();

      if (text[i] === "}") {
        i += 1;
        return;
      }
      if (text[i] !== ",") {
        throw new SyntaxError(`expected ',' at ${i}`);
      }
      i += 1;
    }
  };

  const scanArray = (depth) => {
    if (depth > maxDepth) {
      throw new SyntaxError("JSON nesting depth exceeded");
    }
    i += 1;
    ws();

    if (text[i] === "]") {
      i += 1;
      return;
    }

    while (true) {
      scanValue(depth);
      ws();

      if (text[i] === "]") {
        i += 1;
        return;
      }
      if (text[i] !== ",") {
        throw new SyntaxError(`expected ',' at ${i}`);
      }
      i += 1;
    }
  };

  scanValue(0);
  ws();

  if (i !== text.length) {
    throw new SyntaxError(`trailing JSON data at ${i}`);
  }
}

export function parseStrictJson(
  text,
  { maxBytes = DEFAULT_MAX_JSON_BYTES, maxDepth = MAX_JSON_DEPTH } = {},
) {
  if (typeof text !== "string") {
    throw new TypeError("JSON input must be a string");
  }
  if (!isSafeIntInRange(maxBytes, 1, MAX_JSON_FILE_BYTES_CAP)) {
    throw new RangeError(`maxBytes must be a safe integer in [1, ${MAX_JSON_FILE_BYTES_CAP}]`);
  }
  if (!isSafeIntInRange(maxDepth, 1, 512)) {
    throw new RangeError("maxDepth must be a safe integer in [1, 512]");
  }
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new RangeError(`JSON input exceeds maxBytes limit (${maxBytes})`);
  }
  scanStrictJson(text, maxDepth);
  return JSON.parse(text);
}

export function readBoundedTextFile(filePath, { maxBytes = DEFAULT_MAX_JSON_BYTES } = {}) {
  if (typeof filePath !== "string" || filePath.length === 0 || filePath.includes("\0")) {
    throw new TypeError("filePath must be a non-empty string without NUL bytes");
  }
  if (!isSafeIntInRange(maxBytes, 1, MAX_JSON_FILE_BYTES_CAP)) {
    throw new RangeError(`maxBytes must be a safe integer in [1, ${MAX_JSON_FILE_BYTES_CAP}]`);
  }

  const openFlags =
    fs.constants.O_RDONLY |
    fs.constants.O_NOFOLLOW |
    (fs.constants.O_NONBLOCK ?? 0);

  const fd = fs.openSync(filePath, openFlags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error("target path is not a regular file");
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
        throw new RangeError(`file exceeds maxBytes limit (${maxBytes})`);
      }
      chunks.push(buf.subarray(0, n));
    }

    const raw = Buffer.concat(chunks, total);
    return new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } finally {
    fs.closeSync(fd);
  }
}

export function readStrictJsonFile(filePath, options = {}) {
  const text = readBoundedTextFile(filePath, options);
  return parseStrictJson(text, options);
}

export function isValidSatKeyset(keyset) {
  return Boolean(
    isPlainObject(keyset) &&
    typeof keyset.id === "string" &&
    keyset.id.length > 0 &&
    keyset.id.length <= 256 &&
    keyset.active === true &&
    keyset.unit === "sat" &&
    isSafeIntInRange(keyset.input_fee_ppk, 0, MAX_INPUT_FEE_PPK),
  );
}

export function selectActiveSatKeyset(keysets, frozenKeysetIds = []) {
  if (!Array.isArray(keysets)) return null;
  const frozen = new Set(Array.isArray(frozenKeysetIds) ? frozenKeysetIds : []);
  const valid = keysets
    .filter((keyset) => isValidSatKeyset(keyset) && !frozen.has(keyset.id))
    .sort((a, b) => compareAscii(a.id, b.id));

  return valid[0] ?? null;
}

export function applyKeysetObservation(mint, keysets, nowMs, config) {
  if (!Array.isArray(keysets)) {
    throw new TypeError("keysets must be an array");
  }
  if (!isSafeIntInRange(nowMs, 0)) {
    throw new RangeError("nowMs must be a non-negative safe integer");
  }
  if (!isSafeIntInRange(config?.swap_drain_ms, 1)) {
    throw new RangeError("config.swap_drain_ms must be a positive safe integer");
  }
  if (!Array.isArray(mint.frozen_keyset_ids)) {
    mint.frozen_keyset_ids = [];
  }

  const previous = mint.active_keyset_id;
  const selected = selectActiveSatKeyset(keysets, mint.frozen_keyset_ids);

  const previousStillValid =
    typeof previous === "string" &&
    previous.length > 0 &&
    !mint.frozen_keyset_ids.includes(previous) &&
    keysets.some((keyset) => keyset?.id === previous && isValidSatKeyset(keyset));

  if (typeof previous === "string" && previous.length > 0 && (!previousStillValid || previous !== selected?.id)) {
    if (!mint.frozen_keyset_ids.includes(previous)) {
      mint.frozen_keyset_ids.push(previous);
      mint.swap_drain_until_ms = nowMs + config.swap_drain_ms;
      mint.swap_drain_count = 0;
    }
  }

  mint.active_keyset_id = selected?.id ?? null;
  return mint;
}

export function freezeOn12005(mint, keysetId, nowMs, config) {
  if (typeof keysetId !== "string" || keysetId.length === 0) {
    throw new TypeError("keysetId must be a non-empty string");
  }
  if (!isSafeIntInRange(nowMs, 0)) {
    throw new RangeError("nowMs must be a non-negative safe integer");
  }
  if (!isSafeIntInRange(config?.swap_drain_ms, 1)) {
    throw new RangeError("config.swap_drain_ms must be a positive safe integer");
  }
  if (!Array.isArray(mint.frozen_keyset_ids)) {
    mint.frozen_keyset_ids = [];
  }

  if (!mint.frozen_keyset_ids.includes(keysetId)) {
    mint.frozen_keyset_ids.push(keysetId);
    mint.swap_drain_until_ms = nowMs + config.swap_drain_ms;
    mint.swap_drain_count = 0;
  }

  if (mint.active_keyset_id === keysetId) {
    mint.active_keyset_id = null;
  }

  return mint;
}

export function handleCashuError(mint, errorPayload, keysetId, nowMs, config) {
  if (errorPayload?.code === CASHU_ERR_KEYSET_INACTIVE) {
    freezeOn12005(mint, keysetId, nowMs, config);
    return {
      frozen: true,
      retry_mint: false,
      refresh_keysets: true,
      keyset_id: keysetId,
    };
  }
  return {
    frozen: false,
    retry_mint: false,
    refresh_keysets: false,
    keyset_id: keysetId,
  };
}

export function canMintWithKeyset(mint, keysetId) {
  return Boolean(
    mint &&
    mint.state === "HEALTHY" &&
    typeof keysetId === "string" &&
    keysetId.length > 0 &&
    mint.active_keyset_id === keysetId &&
    !(Array.isArray(mint.frozen_keyset_ids) && mint.frozen_keyset_ids.includes(keysetId)),
  );
}

export function allowProofDrain(mint, proof, nowMs, config) {
  return Boolean(
    mint &&
    proof &&
    typeof proof.keyset_id === "string" &&
    proof.keyset_id.length > 0 &&
    Array.isArray(mint.frozen_keyset_ids) &&
    mint.frozen_keyset_ids.includes(proof.keyset_id) &&
    proof.keyset_id !== mint.active_keyset_id &&
    isSafeIntInRange(nowMs, 0) &&
    isSafeIntInRange(mint.swap_drain_until_ms, 0) &&
    nowMs <= mint.swap_drain_until_ms &&
    isSafeIntInRange(mint.swap_drain_count, 0) &&
    isSafeIntInRange(config?.max_swap_drain_proofs, 1) &&
    mint.swap_drain_count < config.max_swap_drain_proofs,
  );
}

export function recordProofDrain(mint, proof, nowMs, config) {
  if (!allowProofDrain(mint, proof, nowMs, config)) {
    return false;
  }
  mint.swap_drain_count += 1;
  return true;
}

export function classifyProbeError(err) {
  const code = String(err?.code ?? "");
  const message = String(err?.message ?? "");

  if (
    code === "ENOTFOUND" ||
    code === "EAI_AGAIN" ||
    /DNS name does not exist|NXDOMAIN/i.test(message)
  ) {
    return "NXDOMAIN";
  }

  if (TLS_ERROR_CODES.has(code) || code.startsWith("ERR_TLS_")) {
    return "TLS";
  }

  return "TRANSIENT";
}

export function applyProbe(mint, probe) {
  const errorClass = probe?.error_class ?? null;
  const fatal = errorClass === "NXDOMAIN" || errorClass === "TLS";
  const passed =
    !fatal &&
    probe?.ok === true &&
    probe?.info_ok !== false &&
    probe?.keysets_ok !== false;

  if (!passed) {
    mint.healthy_streak = 0;
    mint.failure_count += 1;

    if (
      fatal ||
      mint.failure_count >= QUARANTINE_FAILURE_THRESHOLD ||
      mint.state === "RECOVERING" ||
      mint.state === "QUARANTINED"
    ) {
      mint.state = "QUARANTINED";
    } else {
      mint.state = "DEGRADED";
    }
    return mint;
  }

  mint.failure_count = 0;
  mint.healthy_streak += 1;

  if (mint.state === "QUARANTINED") {
    if (mint.healthy_streak >= RECOVERY_HEALTHY_STREAK) {
      mint.state = "RECOVERING";
    }
  } else if (mint.state === "RECOVERING" || mint.state === "DEGRADED") {
    mint.state = "HEALTHY";
  }

  return mint;
}

export function quoteDecision({ quoteSats, mints, config = {} }) {
  let q;
  try {
    q = toNonNegativeBigInt(quoteSats, "quoteSats");
  } catch {
    return { status: "REJECT_INVALID_INTEGER", http: 422 };
  }

  let sweepFeeSats;
  let maxMintFloatSats;
  let degradedQuoteCeilingSats;
  try {
    sweepFeeSats = toNonNegativeBigInt(
      config.sweep_fee_sats === undefined ? DEFAULT_SWEEP_FEE_SATS : config.sweep_fee_sats,
      "config.sweep_fee_sats",
    );
    maxMintFloatSats = toNonNegativeBigInt(
      config.max_mint_float_sats === undefined ? DEFAULT_MAX_MINT_FLOAT_SATS : config.max_mint_float_sats,
      "config.max_mint_float_sats",
    );
    degradedQuoteCeilingSats = toNonNegativeBigInt(
      config.degraded_quote_ceiling_sats === undefined
        ? DEFAULT_DEGRADED_QUOTE_CEILING_SATS
        : config.degraded_quote_ceiling_sats,
      "config.degraded_quote_ceiling_sats",
    );
  } catch {
    return { status: "REJECT_INVALID_INTEGER", http: 422 };
  }

  if (maxMintFloatSats < 1n || degradedQuoteCeilingSats < MIN_INVOICE_SATS) {
    return { status: "REJECT_INVALID_INTEGER", http: 422 };
  }

  if (
    config.require_multi_mint_quorum !== undefined &&
    typeof config.require_multi_mint_quorum !== "boolean"
  ) {
    return { status: "REJECT_INVALID_CONFIG", http: 422 };
  }
  const requireMultiMintQuorum = config.require_multi_mint_quorum === true;

  if (q < MIN_INVOICE_SATS) {
    return {
      status: "REJECT_LOW_INVOICE",
      http: 422,
    };
  }

  const eligible = (Array.isArray(mints) ? mints : [])
    .filter(
      (mint) =>
        mint &&
        mint.state === "HEALTHY" &&
        typeof mint.id === "string" &&
        mint.id.length > 0 &&
        typeof mint.active_keyset_id === "string" &&
        mint.active_keyset_id.length > 0 &&
        !(Array.isArray(mint.frozen_keyset_ids) && mint.frozen_keyset_ids.includes(mint.active_keyset_id)),
    )
    .sort((a, b) => compareAscii(a.id, b.id));

  if (eligible.length === 0) {
    return {
      status: "FAIL_CLOSED_MAINTENANCE",
      http: 503,
      routing_mode: "FAIL_CLOSED_MAINTENANCE",
      candidates: [],
    };
  }

  const warnings = [];
  if (q <= LOW_VALUE_MAX_SATS) {
    warnings.push("LOW_VALUE_INVOICE");
  }

  const threshold = sweepThreshold(sweepFeeSats);
  const candidates = [];
  const pausedMints = [];
  const sweepRequiredMints = [];

  for (const mint of eligible) {
    let current;
    try {
      current = toNonNegativeBigInt(
        mint.hot_float_sats === undefined ? 0n : mint.hot_float_sats,
        "mint.hot_float_sats",
      );
    } catch {
      return { status: "REJECT_INVALID_INTEGER", http: 422 };
    }

    const projected = current + q;
    if (projected > maxMintFloatSats) {
      pausedMints.push({
        mint_id: mint.id,
        projected_float_sats: projected.toString(),
      });
      continue;
    }

    if (current > 0n && current >= threshold) {
      sweepRequiredMints.push({
        mint_id: mint.id,
        sweep_threshold_sats: threshold.toString(),
      });
      continue;
    }

    candidates.push(mint.id);
  }

  if (candidates.length === 0) {
    if (pausedMints.length > 0) {
      return {
        status: "FORCE_SWEEP_PAUSE",
        http: 503,
        mint_id: pausedMints[0].mint_id,
        projected_float_sats: pausedMints[0].projected_float_sats,
        paused_mints: pausedMints.map((item) => item.mint_id),
        sweep_required_mints: sweepRequiredMints.map((item) => item.mint_id),
      };
    }

    return {
      status: "FORCE_SWEEP",
      http: 503,
      mint_id: sweepRequiredMints[0].mint_id,
      sweep_threshold_sats: sweepRequiredMints[0].sweep_threshold_sats,
      sweep_required_mints: sweepRequiredMints.map((item) => item.mint_id),
    };
  }

  if (candidates.length < 2) {
    if (requireMultiMintQuorum) {
      const failClosed = {
        status: "FAIL_CLOSED_NO_QUORUM",
        http: 503,
        routing_mode: "FAIL_CLOSED_NO_QUORUM",
        warnings,
        candidates: [],
      };
      if (pausedMints.length > 0) {
        failClosed.paused_mints = pausedMints.map((item) => item.mint_id);
      }
      if (sweepRequiredMints.length > 0) {
        failClosed.sweep_required_mints = sweepRequiredMints.map((item) => item.mint_id);
      }
      return failClosed;
    }
    if (q > degradedQuoteCeilingSats) {
      return {
        status: "DEGRADED_SINGLE_MINT_CAP",
        http: 503,
        routing_mode: "DEGRADED_SINGLE_MINT",
        warnings,
      };
    }
    warnings.push("DEGRADED_SINGLE_MINT");
  }

  const result = {
    status: "ACCEPT",
    http: 200,
    routing_mode: candidates.length >= 2 ? "NORMAL" : "DEGRADED_SINGLE_MINT",
    warnings,
    candidates,
  };

  if (pausedMints.length > 0) {
    result.paused_mints = pausedMints.map((item) => item.mint_id);
  }
  if (sweepRequiredMints.length > 0) {
    result.sweep_required_mints = sweepRequiredMints.map((item) => item.mint_id);
  }

  return result;
}

function parseIpv4Octets(address) {
  if (!IPV4_DECIMAL_RE.test(address)) return null;
  const parts = address.split(".").map((part) => Number(part));
  if (parts.some((n) => n < 0 || n > 255)) return null;
  return parts;
}

function isPrivateIpv4(address) {
  const parts = parseIpv4Octets(address);
  if (!parts) return true;
  const [a, b, c] = parts;

  return (
    a === 0 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

function parseIpv6ToBigInt(address) {
  if (typeof address !== "string" || address.length === 0 || address.includes("%")) {
    return null;
  }

  let work = address.toLowerCase();
  const lastColon = work.lastIndexOf(":");
  if (lastColon === -1) return null;

  let trailingHextets = [];
  if (work.includes(".")) {
    const ipv4Part = work.slice(lastColon + 1);
    const octets = parseIpv4Octets(ipv4Part);
    if (!octets) return null;
    trailingHextets = [
      (octets[0] << 8) | octets[1],
      (octets[2] << 8) | octets[3],
    ];
    work = work.slice(0, lastColon);
    if (work.endsWith(":")) {
      work += ":";
    }
  }

  const halves = work.split("::");
  if (halves.length > 2) return null;

  const parseSide = (side) => {
    if (side === "") return [];
    const tokens = side.split(":");
    const nums = [];
    for (const token of tokens) {
      if (!HEX1_4_RE.test(token)) return null;
      nums.push(parseInt(token, 16));
    }
    return nums;
  };

  const left = parseSide(halves[0]);
  if (left === null) return null;

  let groups;
  if (halves.length === 2) {
    const right = parseSide(halves[1]);
    if (right === null) return null;
    const missing = 8 - (left.length + right.length + trailingHextets.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array(missing).fill(0), ...right, ...trailingHextets];
  } else {
    groups = [...left, ...trailingHextets];
    if (groups.length !== 8) return null;
  }

  let value = 0n;
  for (const group of groups) {
    value = (value << 16n) | BigInt(group);
  }
  return value;
}

export function isForbiddenAddress(address) {
  if (typeof address !== "string" || address.length === 0 || address.includes("%")) {
    return true;
  }
  const family = net.isIP(address);
  if (family === 4) {
    return isPrivateIpv4(address);
  }
  if (family !== 6) {
    return true;
  }

  const v = parseIpv6ToBigInt(address);
  if (v === null) {
    return true;
  }

  return (
    (v >> 32n) === 0n || // ::/96 (unspecified, ::1 loopback, IPv4-compatible)
    (v >> 32n) === 0xffffn || // ::ffff:0:0/96 IPv4-mapped IPv6
    (v >> 32n) === 0xffff0000n || // ::ffff:0:0:0/96 IPv4-translated
    (v >> 32n) === 0x0064ff9b0000000000000000n || // 64:ff9b::/96 NAT64 well-known
    (v >> 80n) === 0x0064ff9b0001n || // 64:ff9b:1::/48 NAT64 local-use
    (v >> 64n) === 0x0100000000000000n || // 100::/64 discard-only
    (v >> 96n) === 0x20010000n || // 2001::/32 Teredo
    (v >> 96n) === 0x20010db8n || // 2001:db8::/32 documentation
    (v >> 112n) === 0x2002n || // 2002::/16 6to4
    (v >> 121n) === 0x7en || // fc00::/7 Unique Local
    (v >> 118n) === 0x3fan || // fe80::/10 Link-Local
    (v >> 118n) === 0x3fbn || // fec0::/10 Deprecated Site-Local
    (v >> 120n) === 0xffn // ff00::/8 Multicast
  );
}

export function validateMintUrlSyntax(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.length === 0 || /[\s\u0000-\u001f\u007f]/.test(rawUrl)) {
    throw new Error("mint URL rejected");
  }

  const schemeEnd = rawUrl.indexOf("://");
  if (schemeEnd === -1) {
    throw new Error("mint URL rejected");
  }
  const afterScheme = rawUrl.slice(schemeEnd + 3);
  const authorityEnd = afterScheme.search(/[/?#]/);
  const rawAuthority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  if (rawAuthority.includes("@")) {
    throw new Error("mint URL rejected");
  }

  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("mint URL rejected");
  }

  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.hostname
  ) {
    throw new Error("mint URL rejected");
  }

  const rawHost = url.hostname.toLowerCase().replace(/\.$/, "");
  const unbracketed =
    rawHost.startsWith("[") && rawHost.endsWith("]")
      ? rawHost.slice(1, -1)
      : rawHost;
  const hostname = rawHost;
  if (
    hostname.length === 0 ||
    hostname.length > 253 ||
    net.isIP(unbracketed) !== 0 ||
    !hostname.includes(".") ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".localdomain") ||
    hostname.endsWith(".arpa")
  ) {
    throw new Error("mint hostname rejected");
  }

  const labels = hostname.split(".");
  if (labels.some((label) => !DNS_LABEL_RE.test(label))) {
    throw new Error("mint hostname rejected");
  }

  return { url, hostname };
}

export async function validateMintUrl(rawUrl, { lookup = dns.lookup } = {}) {
  const { url, hostname } = validateMintUrlSyntax(rawUrl);

  const records = await lookup(hostname, {
    all: true,
    verbatim: true,
  });

  if (!Array.isArray(records) || records.length === 0) {
    throw new Error("mint DNS target rejected");
  }

  const addresses = records
    .map((record) => record?.address)
    .filter((addr) => typeof addr === "string" && addr.length > 0)
    .sort(compareAscii);

  if (addresses.length !== records.length || addresses.some(isForbiddenAddress)) {
    throw new Error("mint DNS target rejected");
  }

  return {
    url,
    hostname,
    addresses,
  };
}

export async function fetchMintJson(
  rawUrl,
  endpointPath,
  {
    lookup = dns.lookup,
    timeoutMs = 5000,
    maxBytes = DEFAULT_MAX_JSON_BYTES,
    requestImpl = https.request,
  } = {},
) {
  if (
    typeof endpointPath !== "string" ||
    !endpointPath.startsWith("/") ||
    endpointPath.startsWith("//") ||
    /[\s\u0000-\u001f\u007f]/.test(endpointPath)
  ) {
    throw new Error("mint endpoint path rejected");
  }
  if (!isSafeIntInRange(timeoutMs, 1, 120_000)) {
    throw new RangeError("timeoutMs must be a safe integer in [1, 120000]");
  }
  if (!isSafeIntInRange(maxBytes, 1, MAX_JSON_FILE_BYTES_CAP)) {
    throw new RangeError(`maxBytes must be a safe integer in [1, ${MAX_JSON_FILE_BYTES_CAP}]`);
  }

  const { url, hostname, addresses } = await validateMintUrl(rawUrl, { lookup });
  const pinnedAddress = addresses[0];
  const family = net.isIP(pinnedAddress);
  const basePath = url.pathname.replace(/\/+$/, "");
  const fullPath = `${basePath}${endpointPath}`;

  return await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(value);
    };

    const req = requestImpl(
      {
        protocol: "https:",
        hostname,
        port: url.port ? Number(url.port) : 443,
        path: fullPath,
        method: "GET",
        servername: hostname,
        rejectUnauthorized: true,
        autoSelectFamily: false,
        timeout: timeoutMs,
        headers: {
          host: url.host,
          accept: "application/json",
        },
        lookup: (_reqHost, opts, cb) => {
          const callback = typeof opts === "function" ? opts : cb;
          if (opts && typeof opts === "object" && opts.all) {
            callback(null, [{ address: pinnedAddress, family }]);
          } else {
            callback(null, pinnedAddress, family);
          }
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          const err = new Error(`redirect forbidden (HTTP ${status})`);
          err.code = "ERR_REDIRECT_FORBIDDEN";
          finish(err);
          return;
        }
        if (status !== 200) {
          res.resume();
          const err = new Error(`unexpected HTTP status ${status}`);
          err.code = "ERR_HTTP_STATUS";
          finish(err);
          return;
        }

        const chunks = [];
        let total = 0;

        res.on("data", (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.length;
          if (total > maxBytes) {
            res.destroy();
            const err = new RangeError(`response exceeds maxBytes limit (${maxBytes})`);
            err.code = "ERR_BODY_TOO_LARGE";
            finish(err);
            return;
          }
          chunks.push(buf);
        });

        res.on("end", () => {
          try {
            const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, total));
            finish(null, parseStrictJson(text, { maxBytes }));
          } catch (err) {
            finish(err);
          }
        });

        res.on("error", (err) => finish(err));
      },
    );

    req.on("timeout", () => {
      const err = new Error("mint request timed out");
      err.code = "ETIMEDOUT";
      req.destroy(err);
    });

    req.on("error", (err) => finish(err));
    req.end();
  });
}

export function validateGuardState(state) {
  if (!isPlainObject(state)) {
    throw new TypeError("guard state must be a plain object");
  }
  const keys = Object.keys(state);
  if (
    keys.some((k) => !ROOT_KEYS.has(k) && !OPTIONAL_ROOT_KEYS.has(k)) ||
    Array.from(ROOT_KEYS).some((k) => !Object.hasOwn(state, k))
  ) {
    throw new Error("guard state keys do not match schema");
  }
  if (
    Object.hasOwn(state, "require_multi_mint_quorum") &&
    typeof state.require_multi_mint_quorum !== "boolean"
  ) {
    throw new Error("require_multi_mint_quorum must be a boolean");
  }
  if (state.version !== 1) {
    throw new Error("guard state version must be 1");
  }
  if (!isSafeIntInRange(state.sweep_fee_sats, 0)) {
    throw new Error("sweep_fee_sats must be a non-negative integer");
  }
  if (!isSafeIntInRange(state.max_mint_float_sats, 1)) {
    throw new Error("max_mint_float_sats must be a positive integer");
  }
  if (!isSafeIntInRange(state.degraded_quote_ceiling_sats, Number(MIN_INVOICE_SATS))) {
    throw new Error("degraded_quote_ceiling_sats must be an integer >= 200");
  }
  if (!isSafeIntInRange(state.swap_drain_ms, 1)) {
    throw new Error("swap_drain_ms must be a positive integer");
  }
  if (!isSafeIntInRange(state.max_swap_drain_proofs, 1)) {
    throw new Error("max_swap_drain_proofs must be a positive integer");
  }
  if (!Array.isArray(state.mints) || state.mints.length === 0) {
    throw new Error("mints must be a non-empty array");
  }

  const seenMintIds = new Set();
  for (const mint of state.mints) {
    if (!isPlainObject(mint)) {
      throw new TypeError("each mint entry must be a plain object");
    }
    const mintKeys = Object.keys(mint);
    if (mintKeys.length !== MINT_KEYS.size || mintKeys.some((k) => !MINT_KEYS.has(k))) {
      throw new Error("mint entry keys do not match schema");
    }
    if (typeof mint.id !== "string" || mint.id.length === 0 || mint.id.length > 128) {
      throw new Error("mint.id must be a string of length 1..128");
    }
    if (seenMintIds.has(mint.id)) {
      throw new Error(`duplicate mint id: ${mint.id}`);
    }
    seenMintIds.add(mint.id);

    validateMintUrlSyntax(mint.url);

    if (!STATE_SET.has(mint.state)) {
      throw new Error(`invalid mint state: ${String(mint.state)}`);
    }
    if (!isSafeIntInRange(mint.hot_float_sats, 0)) {
      throw new Error("mint.hot_float_sats must be a non-negative integer");
    }
    if (
      mint.active_keyset_id !== null &&
      (typeof mint.active_keyset_id !== "string" ||
        mint.active_keyset_id.length === 0 ||
        mint.active_keyset_id.length > 256)
    ) {
      throw new Error("mint.active_keyset_id must be null or a string of length 1..256");
    }
    if (!Array.isArray(mint.frozen_keyset_ids)) {
      throw new Error("mint.frozen_keyset_ids must be an array");
    }
    const seenFrozen = new Set();
    for (const ksId of mint.frozen_keyset_ids) {
      if (typeof ksId !== "string" || ksId.length === 0 || ksId.length > 256 || seenFrozen.has(ksId)) {
        throw new Error("mint.frozen_keyset_ids must contain unique non-empty strings (1..256)");
      }
      seenFrozen.add(ksId);
    }
    if (mint.active_keyset_id !== null && seenFrozen.has(mint.active_keyset_id)) {
      throw new Error("mint.active_keyset_id must not appear in mint.frozen_keyset_ids");
    }
    if (!isSafeIntInRange(mint.swap_drain_until_ms, 0)) {
      throw new Error("mint.swap_drain_until_ms must be a non-negative integer");
    }
    if (!isSafeIntInRange(mint.swap_drain_count, 0)) {
      throw new Error("mint.swap_drain_count must be a non-negative integer");
    }
    if (mint.swap_drain_count > state.max_swap_drain_proofs) {
      throw new Error("mint.swap_drain_count must not exceed max_swap_drain_proofs");
    }
    if (!isSafeIntInRange(mint.failure_count, 0)) {
      throw new Error("mint.failure_count must be a non-negative integer");
    }
    if (!isSafeIntInRange(mint.healthy_streak, 0)) {
      throw new Error("mint.healthy_streak must be a non-negative integer");
    }
  }

  return state;
}

export async function runCli(argv, { lookup = dns.lookup } = {}) {
  const [cmd, ...rest] = argv;

  if (!cmd || cmd === "--help" || cmd === "-h") {
    return {
      code: 0,
      stdout:
        "Usage:\n" +
        "  cashu-mint-guard.mjs sweep-threshold <fee_sats>\n" +
        "  cashu-mint-guard.mjs validate-state <state.json>\n" +
        "  cashu-mint-guard.mjs quote <state.json> <quote_sats>\n" +
        "  cashu-mint-guard.mjs validate-url <https_url>\n",
    };
  }

  if (cmd === "sweep-threshold" && rest.length === 1) {
    if (!/^(?:0|[1-9]\d*)$/.test(rest[0])) {
      return { code: 2, stdout: JSON.stringify({ error: "invalid fee_sats integer" }) + "\n" };
    }
    const fee = BigInt(rest[0]);
    const threshold = sweepThreshold(fee);
    return {
      code: 0,
      stdout: JSON.stringify({ sweep_fee_sats: fee.toString(), sweep_threshold_sats: threshold.toString() }) + "\n",
    };
  }

  if (cmd === "validate-state" && rest.length === 1) {
    const state = validateGuardState(readStrictJsonFile(rest[0]));
    return {
      code: 0,
      stdout: JSON.stringify({ ok: true, version: state.version, mint_count: state.mints.length }) + "\n",
    };
  }

  if (cmd === "quote" && rest.length === 2) {
    if (!/^(?:0|[1-9]\d*)$/.test(rest[1])) {
      return { code: 2, stdout: JSON.stringify({ error: "invalid quote_sats integer" }) + "\n" };
    }
    const state = validateGuardState(readStrictJsonFile(rest[0]));
    const decision = quoteDecision({
      quoteSats: BigInt(rest[1]),
      mints: state.mints,
      config: state,
    });
    return {
      code: decision.http === 200 ? 0 : 1,
      stdout: JSON.stringify(decision) + "\n",
    };
  }

  if (cmd === "validate-url" && rest.length === 1) {
    const validated = await validateMintUrl(rest[0], { lookup });
    return {
      code: 0,
      stdout: JSON.stringify({ ok: true, hostname: validated.hostname, addresses: validated.addresses }) + "\n",
    };
  }

  return { code: 2, stdout: JSON.stringify({ error: "invalid arguments" }) + "\n" };
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  runCli(process.argv.slice(2))
    .then(({ code, stdout }) => {
      process.stdout.write(stdout);
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}
