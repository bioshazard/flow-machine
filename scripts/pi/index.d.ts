// Only workspace metadata crosses into the composer. The SDK augments Pi's
// global message types, so its implementation is typechecked separately.
export function discover(root: string, cwd?: string): {
  agents: string[];
  skills: { name: string; path: string; description: string; disableModelInvocation: boolean }[];
};
