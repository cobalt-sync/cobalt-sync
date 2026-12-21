// Substitute only the Obsidian symbols used by the mobile disk adapter.
// The test harness supplies vault operations backed by the iOS file system.
export const Platform = { isDesktop: false };
export const normalizePath = (path) => path;
export class TFile {
  constructor(path) {
    this.path = path;
  }
}
