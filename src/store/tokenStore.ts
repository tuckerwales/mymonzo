import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { TokenSet } from "../monzo/types.js";

export interface TokenStore {
  load(): Promise<TokenSet | undefined>;
  save(tokens: TokenSet): Promise<void>;
  /** Forget the tokens (e.g. after switching to a different Monzo client). */
  clear(): Promise<void>;
}

/** Persists tokens as JSON on disk with owner-only permissions. Writes are atomic. */
export class FileTokenStore implements TokenStore {
  constructor(private readonly path: string) {}

  async load(): Promise<TokenSet | undefined> {
    try {
      return JSON.parse(await readFile(this.path, "utf8")) as TokenSet;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    }
  }

  async save(tokens: TokenSet): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(tokens, null, 2), { mode: 0o600 });
    await rename(tmp, this.path);
  }

  async clear(): Promise<void> {
    await rm(this.path, { force: true });
  }
}

export class MemoryTokenStore implements TokenStore {
  constructor(public tokens?: TokenSet) {}
  async load() {
    return this.tokens;
  }
  async save(tokens: TokenSet) {
    this.tokens = tokens;
  }
  async clear() {
    this.tokens = undefined;
  }
}
