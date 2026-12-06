// Reads usage from pi session files. Session files are append-only, so each
// file is read once and afterwards only the bytes appended since the last scan.
import { open, readdir, stat } from "node:fs/promises";
import { join, relative, resolve, isAbsolute } from "node:path";
import { recordsFromJsonl, type UsageRecord } from "./records.ts";

/** Files untouched for longer than this cannot hold usage inside any range. */
export const MAX_AGE_MS = 92 * 24 * 3_600_000;

interface FileState {
  size: number;
  mtimeMs: number;
  /** Bytes consumed so far (up to the last complete line). */
  offset: number;
  records: UsageRecord[];
}

/** Drop roots that sit inside another root, so no file is listed twice. */
export function distinctRoots(roots: Array<string | undefined>): string[] {
  const abs = [...new Set(roots.filter((r): r is string => !!r).map((r) => resolve(r)))];
  const inside = (child: string, parent: string) => {
    const rel = relative(parent, child);
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  };
  return abs.filter((r) => !abs.some((other) => other !== r && inside(r, other)));
}

async function listJsonl(dir: string, out: string[], depth = 0): Promise<void> {
  if (depth > 4) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) await listJsonl(p, out, depth + 1);
    else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(p);
  }
}

async function readFrom(path: string, offset: number, length: number): Promise<Buffer> {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, offset);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

export class UsageScanner {
  private readonly files = new Map<string, FileState>();
  /** Replies seen live this process, before they are flushed to disk. */
  private readonly live = new Map<string, UsageRecord>();
  private inflight: Promise<void> | undefined;
  private readonly roots: () => string[];
  private readonly now: () => number;

  constructor(roots: () => string[], now: () => number = Date.now) {
    this.roots = roots;
    this.now = now;
  }

  /** Count a reply right away; the next scan dedupes it against the file copy. */
  addLive(record: UsageRecord): void {
    this.live.set(record.key, record);
  }

  /** Rescan the roots. Concurrent calls share one scan. */
  scan(): Promise<void> {
    this.inflight ??= this.doScan().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  /** All known records, deduplicated. */
  records(): UsageRecord[] {
    const byKey = new Map<string, UsageRecord>();
    for (const state of this.files.values()) for (const r of state.records) byKey.set(r.key, r);
    for (const r of this.live.values()) if (!byKey.has(r.key)) byKey.set(r.key, r);
    return [...byKey.values()];
  }

  private async doScan(): Promise<void> {
    const paths: string[] = [];
    for (const root of distinctRoots(this.roots())) await listJsonl(root, paths);
    const seen = new Set(paths);
    for (const p of this.files.keys()) if (!seen.has(p)) this.files.delete(p);

    const cutoff = this.now() - MAX_AGE_MS;
    for (const path of paths) {
      try {
        await this.scanFile(path, cutoff);
      } catch {
        // Unreadable or vanished mid-scan: keep what we had.
      }
    }
    // Live records already on disk are no longer needed.
    if (this.live.size) {
      const onDisk = new Set<string>();
      for (const state of this.files.values()) for (const r of state.records) onDisk.add(r.key);
      for (const key of this.live.keys()) if (onDisk.has(key)) this.live.delete(key);
    }
  }

  private async scanFile(path: string, cutoff: number): Promise<void> {
    const st = await stat(path);
    if (st.mtimeMs < cutoff) {
      this.files.delete(path);
      return;
    }
    let state = this.files.get(path);
    if (state && state.size === st.size && state.mtimeMs === st.mtimeMs) return;
    // Shrunk or rewritten: start over.
    if (!state || st.size < state.offset) state = { size: 0, mtimeMs: 0, offset: 0, records: [] };

    const chunk = await readFrom(path, state.offset, st.size - state.offset);
    // Keep a trailing partial line for the next scan.
    const lastNewline = chunk.lastIndexOf(0x0a);
    const complete = lastNewline === -1 ? Buffer.alloc(0) : chunk.subarray(0, lastNewline + 1);
    const fresh = recordsFromJsonl(complete.toString("utf8"));
    this.files.set(path, {
      size: st.size,
      mtimeMs: st.mtimeMs,
      offset: state.offset + complete.length,
      records: fresh.length ? state.records.concat(fresh) : state.records,
    });
  }
}
