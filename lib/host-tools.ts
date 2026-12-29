// A live host can change its catalog between calls. The pinned harness
// grants discovery and invocation. The host must authorize each invocation.
export type HostTools = {
  // Report advertised names separately from untrusted descriptions and schemas.
  search(query: string, signal: AbortSignal, matches?: (names: readonly string[]) => void): Promise<string>;
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<string>;
};
