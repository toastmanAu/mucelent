import { readFileSync } from "node:fs";

export const INFO_TIMEOUT_MS = 2000;
export const CACHE_MS = 5000;

export type ProviderEntry = Record<string, unknown> & { url: string; online: boolean };

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface ProviderSource {
  list(): Promise<ProviderEntry[]>;
}

/** Read `providers.json`: a JSON array of provider base URLs (http or https). */
export function loadProviderUrls(path: string): string[] {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(parsed)) throw new Error(`${path} must be a JSON array of provider base URLs`);
  return parsed.map((entry) => {
    if (typeof entry !== "string") throw new Error(`${path}: every entry must be a string URL`);
    const u = new URL(entry);
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`${path}: not an http(s) URL: ${entry}`);
    return entry.replace(/\/+$/, "");
  });
}

/**
 * Fetches every provider's `GET /info` concurrently (2 s each, body included) and caches
 * the combined list for 5 s. Failures are listed as `{url, online: false}`.
 */
export class ProviderDirectory implements ProviderSource {
  private cached: { at: number; list: ProviderEntry[] } | undefined;
  private inflight: Promise<ProviderEntry[]> | undefined;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;

  constructor(
    private readonly urls: readonly string[],
    opts: { now?: () => number; timeoutMs?: number; fetchImpl?: FetchLike } = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.timeoutMs = opts.timeoutMs ?? INFO_TIMEOUT_MS;
    this.fetchImpl = opts.fetchImpl ?? ((url, init) => fetch(url, init));
  }

  async list(): Promise<ProviderEntry[]> {
    if (this.cached && this.now() - this.cached.at < CACHE_MS) return this.cached.list;
    this.inflight ??= this.refresh().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  private async refresh(): Promise<ProviderEntry[]> {
    const list = await Promise.all(this.urls.map((url) => this.fetchOne(url)));
    this.cached = { at: this.now(), list };
    return list;
  }

  private async fetchOne(url: string): Promise<ProviderEntry> {
    try {
      const res = await this.fetchImpl(`${url}/info`, {
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: { accept: "application/json" },
        redirect: "error",
      });
      if (!res.ok) return { url, online: false };
      const info: unknown = await res.json();
      if (info === null || typeof info !== "object" || Array.isArray(info)) return { url, online: false };
      return { ...(info as Record<string, unknown>), url, online: true };
    } catch {
      return { url, online: false };
    }
  }
}
