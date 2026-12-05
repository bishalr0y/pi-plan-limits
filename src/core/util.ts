import { execFile } from "node:child_process";
import { HttpError } from "./types.ts";

export type Json = Record<string, unknown>;

export const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** A finite number from a number or numeric string, else undefined. */
export function num(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

export const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);

/**
 * Tolerant date parser: ISO strings, Unix seconds, or Unix milliseconds
 * (as numbers or numeric strings). Values that are 0 or unparseable yield undefined.
 */
export function toDate(v: unknown): Date | undefined {
  const n = num(v);
  if (n !== undefined) {
    if (n <= 0) return undefined;
    // < 1e11 → seconds (until year 5138), otherwise milliseconds.
    return new Date(n < 1e11 ? n * 1000 : n);
  }
  if (typeof v === "string") {
    const t = Date.parse(v);
    return Number.isNaN(t) ? undefined : new Date(t);
  }
  return undefined;
}

export const clampPct = (n: number): number => Math.max(0, Math.min(100, n));

/** Retry-After as milliseconds (seconds or HTTP date). */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const t = Date.parse(value);
  return Number.isNaN(t) ? undefined : Math.max(0, t - now);
}

const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * fetch + JSON with a timeout. Errors carry the URL host and status only;
 * request headers (tokens) never end up in messages.
 */
export async function fetchJson(
  url: string,
  init: RequestInit & { signal: AbortSignal },
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<unknown> {
  const signal = AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)]);
  const host = new URL(url).host;
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal });
  } catch (err) {
    if (init.signal.aborted) throw err;
    const why = err instanceof Error && err.name === "TimeoutError" ? "timed out" : "network error";
    throw new Error(`${host}: ${why}`);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new HttpError(res.status, `${host}: HTTP ${res.status}`, parseRetryAfter(res.headers.get("retry-after")));
  }
  try {
    return await res.json();
  } catch {
    throw new Error(`${host}: response was not JSON`);
  }
}

/** Decode a JWT payload without verifying it. Undefined when malformed. */
export function decodeJwtPayload(token: string): Json | undefined {
  const part = token.split(".")[1];
  if (!part) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Run a program without a shell; resolves stdout or undefined on any failure. */
export function run(file: string, args: string[], timeoutMs = 5_000): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, encoding: "utf8", maxBuffer: 1024 * 1024 }, (err, stdout) => {
      resolve(err ? undefined : stdout);
    });
  });
}

/** macOS Keychain generic password, or undefined (non-macOS, missing, denied). */
export async function keychainPassword(service: string, account?: string): Promise<string | undefined> {
  if (process.platform !== "darwin") return undefined;
  const args = ["find-generic-password", "-s", service];
  if (account) args.push("-a", account);
  args.push("-w");
  const out = await run("/usr/bin/security", args);
  const trimmed = out?.trim();
  return trimmed ? trimmed : undefined;
}
