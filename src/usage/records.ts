// Token usage records read from pi session files. Pure: no fs, no pi imports.
import { isObject, num, str, toDate, type Json } from "../core/util.ts";

/** One billed model call: an assistant reply or a `usage` entry (e.g. cache warming). */
export interface UsageRecord {
  /** Dedupe key. Forked and cloned sessions copy entries, so the same reply can appear in several files. */
  key: string;
  /** Epoch milliseconds. */
  at: number;
  provider: string;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** USD, as pi recorded it (API-equivalent price). */
  cost: number;
  /** False when pi had no price for the model: tokens are real, cost is 0. */
  priced: boolean;
}

export const recordTokens = (r: Pick<UsageRecord, "input" | "output" | "cacheRead" | "cacheWrite">): number =>
  r.input + r.output + r.cacheRead + r.cacheWrite;

function fromUsage(usage: unknown, at: number | undefined, provider: unknown, model: unknown, id: string): UsageRecord | undefined {
  if (!isObject(usage) || at === undefined) return undefined;
  const input = num(usage.input) ?? 0;
  const output = num(usage.output) ?? 0;
  const cacheRead = num(usage.cacheRead) ?? 0;
  const cacheWrite = num(usage.cacheWrite) ?? 0;
  if (input + output + cacheRead + cacheWrite <= 0) return undefined;
  const costTotal = isObject(usage.cost) ? num(usage.cost.total) : undefined;
  const p = str(provider) ?? "unknown";
  const m = str(model) ?? "unknown";
  return {
    key: `${p}|${m}|${at}|${id}|${input}|${output}`,
    at,
    provider: p,
    model: m,
    input,
    output,
    cacheRead,
    cacheWrite,
    cost: costTotal ?? 0,
    priced: (costTotal ?? 0) > 0,
  };
}

/** An assistant message (from a session entry or a live `message_end` event). */
export function recordFromMessage(message: unknown, fallbackAt?: number): UsageRecord | undefined {
  if (!isObject(message) || message.role !== "assistant") return undefined;
  const at = toDate(message.timestamp)?.getTime() ?? fallbackAt;
  // The response id is stable across copies of the same reply; most providers set it.
  return fromUsage(message.usage, at, message.provider, message.model, str(message.responseId) ?? "");
}

/** One parsed session line. Ignores everything that is not usage. */
export function recordFromEntry(entry: unknown): UsageRecord | undefined {
  if (!isObject(entry)) return undefined;
  const entryAt = toDate(entry.timestamp)?.getTime();
  if (entry.type === "message") return recordFromMessage(entry.message, entryAt);
  if (entry.type === "usage") {
    return fromUsage(entry.usage, entryAt, entry.provider, entry.model, `usage:${str(entry.kind) ?? ""}:${str(entry.id) ?? ""}`);
  }
  return undefined;
}

/** Parse JSONL text. Broken or partial lines are skipped. */
export function recordsFromJsonl(text: string): UsageRecord[] {
  const out: UsageRecord[] = [];
  for (const line of text.split("\n")) {
    // Cheap filter: only lines that can carry usage are parsed.
    if (!line.includes('"usage"')) continue;
    let entry: Json;
    try {
      entry = JSON.parse(line) as Json;
    } catch {
      continue;
    }
    const r = recordFromEntry(entry);
    if (r) out.push(r);
  }
  return out;
}
