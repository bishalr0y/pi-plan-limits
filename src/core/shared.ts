// Cache state shared by every pi process on this machine: one JSON file and
// one lock file per adapter and account, in a directory the host chooses.
// Best effort throughout: any file error falls back to in-memory behaviour.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, closeSync } from "node:fs";
import { join } from "node:path";
import type { PlanSnapshot, PlanWindow } from "./types.ts";

export interface SharedEntry {
  snapshot?: PlanSnapshot;
  failures: number;
  backoffUntil?: number;
  /** Token-free description of the last failure. */
  error?: string;
  /** When this entry was last written (ms). */
  updatedAt: number;
}

export interface SharedStore {
  read(key: string): SharedEntry | undefined;
  write(key: string, entry: SharedEntry): void;
  /** Take the fetch lock for `key`; returns a release function, or undefined when another process holds it. */
  lock(key: string): (() => void) | undefined;
}

/**
 * Store key for an adapter and account: `claude-1a2b3c4d5e6f7a8b`. The
 * account secret is hashed and cut to 16 hex characters, so files never hold
 * a token and different accounts never share an entry.
 */
export function sharedKey(adapterId: string, accountSecret: string | undefined): string {
  const fp = createHash("sha256").update(`${adapterId}\0${accountSecret ?? ""}`).digest("hex").slice(0, 16);
  return `${adapterId.replace(/[^a-z0-9_-]/gi, "_")}-${fp}`;
}

interface StoredWindow extends Omit<PlanWindow, "resetsAt"> {
  resetsAt?: string;
}
interface StoredEntry extends Omit<SharedEntry, "snapshot"> {
  snapshot?: Omit<PlanSnapshot, "fetchedAt" | "windows"> & { fetchedAt: string; windows: StoredWindow[] };
}

function toStored(e: SharedEntry): StoredEntry {
  const s = e.snapshot;
  return {
    ...e,
    snapshot: s && {
      ...s,
      fetchedAt: s.fetchedAt.toISOString(),
      windows: s.windows.map((w) => ({ ...w, resetsAt: w.resetsAt?.toISOString() })),
    },
  };
}

function fromStored(raw: unknown): SharedEntry | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const e = raw as StoredEntry;
  if (typeof e.updatedAt !== "number" || typeof e.failures !== "number") return undefined;
  let snapshot: PlanSnapshot | undefined;
  const s = e.snapshot;
  if (s && Array.isArray(s.windows) && !Number.isNaN(Date.parse(s.fetchedAt))) {
    snapshot = {
      ...s,
      fetchedAt: new Date(s.fetchedAt),
      windows: s.windows.map((w) => ({ ...w, resetsAt: w.resetsAt ? new Date(w.resetsAt) : undefined })),
    };
  }
  return {
    snapshot,
    failures: e.failures,
    backoffUntil: typeof e.backoffUntil === "number" ? e.backoffUntil : undefined,
    error: typeof e.error === "string" ? e.error : undefined,
    updatedAt: e.updatedAt,
  };
}

export const LOCK_STALE_MS = 30_000;
/** Files for accounts not seen this long are removed (tokens rotate, so old keys pile up). */
const PRUNE_AFTER_MS = 7 * 24 * 3_600_000;

export class FileStore implements SharedStore {
  private readonly dir: string;
  private readonly now: () => number;
  private readonly lockStaleMs: number;
  private pruned = false;

  constructor(dir: string, now: () => number = Date.now, lockStaleMs = LOCK_STALE_MS) {
    this.dir = dir;
    this.now = now;
    this.lockStaleMs = lockStaleMs;
  }

  read(key: string): SharedEntry | undefined {
    try {
      return fromStored(JSON.parse(readFileSync(join(this.dir, `${key}.json`), "utf8")));
    } catch {
      return undefined;
    }
  }

  write(key: string, entry: SharedEntry): void {
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const file = join(this.dir, `${key}.json`);
      const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
      writeFileSync(tmp, JSON.stringify(toStored(entry)), { mode: 0o600 });
      renameSync(tmp, file);
      this.prune();
    } catch {
      // Read-only or missing directory: this process keeps its in-memory state.
    }
  }

  lock(key: string): (() => void) | undefined {
    const path = join(this.dir, `${key}.lock`);
    const id = randomUUID();
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        const fd = openSync(path, "wx", 0o600);
        writeFileSync(fd, `${process.pid} ${this.now()} ${id}`);
        closeSync(fd);
        return () => {
          try {
            if (readFileSync(path, "utf8").endsWith(id)) unlinkSync(path);
          } catch {
            // Already gone, or taken over as stale.
          }
        };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") return () => {}; // no usable dir: don't block fetching
        if (attempt > 0 || !this.isStale(path)) return undefined;
        try {
          unlinkSync(path); // holder crashed or hung; take over once
        } catch {
          return undefined;
        }
      }
    }
    return undefined;
  }

  /** Lock age from the time written inside it (same clock as ours); the file's mtime if unreadable. */
  private isStale(path: string): boolean {
    try {
      const at = Number(readFileSync(path, "utf8").split(" ")[1]);
      const taken = Number.isFinite(at) && at > 0 ? at : statSync(path).mtimeMs;
      return this.now() - taken >= this.lockStaleMs;
    } catch {
      return true;
    }
  }

  private prune(): void {
    if (this.pruned) return;
    this.pruned = true;
    try {
      for (const name of readdirSync(this.dir)) {
        // Only this store's files: `<adapter>-<16 hex>.json|.lock` and their temp files.
        // Anything else in the directory (e.g. settings.json) is left alone.
        const tmp = /-[0-9a-f]{16}\.json\.\d+\.[0-9a-f-]+\.tmp$/.test(name);
        if (!tmp && !/-[0-9a-f]{16}\.(json|lock)$/.test(name)) continue;
        const path = join(this.dir, name);
        const stale = tmp ? this.lockStaleMs : PRUNE_AFTER_MS;
        if (this.now() - statSync(path).mtimeMs >= stale) unlinkSync(path);
      }
    } catch {
      // best effort
    }
  }
}
