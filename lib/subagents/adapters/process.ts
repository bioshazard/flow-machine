// Local SQLite stores use a PID as a conservative liveness check. Never take
// ownership on a permissions error or if a PID may have been reused.
export function requireStopped(pid: number) {
  if (!pid) return;
  try { process.kill(pid, 0); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    throw error;
  }
  throw new Error(`Run still owned by process ${pid}.`);
}
