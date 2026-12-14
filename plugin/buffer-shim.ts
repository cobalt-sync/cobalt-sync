// Obsidian mobile has no Node Buffer. Desktop keeps its native one.
import { Buffer as Portable } from "buffer";
export const Buffer: typeof globalThis.Buffer =
  (globalThis as any).Buffer ?? (Portable as any);
