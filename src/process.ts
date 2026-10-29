import { readFileSync } from 'node:fs';

// Linux /proc gives a stable process start time. It makes a recorded pid safe to
// check later despite pid reuse; unknown platforms fail closed (treated as alive).
const TICKS_PER_SECOND = (() => {
  try {
    const stat = readFileSync('/proc/self/stat', 'utf8');
    const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
    const uptime = Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]);
    const hz = Math.round(ticks / (uptime - process.uptime()));
    return Number.isFinite(hz) && hz > 0 ? hz : 100;
  } catch { return 100; }
})();

export function processStartMs(pid: number): number | null {
  try {
    const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
    const end = stat.lastIndexOf(')');
    if (end < 0) return null;
    const rawTicks = stat.slice(end + 2).split(' ')[19];
    if (!rawTicks) return null;
    const btime = /^btime\s+(\d+)$/m.exec(readFileSync('/proc/stat', 'utf8'));
    if (!btime) return null;
    return (Number(btime[1]) + Number(rawTicks) / TICKS_PER_SECOND) * 1000;
  } catch { return null; }
}

/** True unless the pid is definitely absent or definitely a different process. */
export function processIsAlive(pid: number | null, startedAt: number | null): boolean {
  if (pid === null || !Number.isInteger(pid) || pid <= 0) return true;
  try { process.kill(pid, 0); }
  catch (error) {
    const code = (error as { code?: string }).code;
    if (code === 'ESRCH') return false;
    if (code !== 'EPERM') return true;
  }
  if (startedAt === null) return true;
  const current = processStartMs(pid);
  if (current === null) return true;
  return Math.abs(current - startedAt) < 1000;
}
