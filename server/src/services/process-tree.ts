import { readFile, readdir } from 'node:fs/promises';

/**
 * Strom procesů z /proc – pro Stop úlohy. Zabíjí se výhradně identifikovaný strom
 * potomků procesu v panelu úlohy (nikdy plošně podle názvu).
 */

export interface ProcInfo {
  pid: number;
  ppid: number;
  /** čas startu v jiffies od bootu – spolu s PID jednoznačně identifikuje proces (ochrana proti recyklaci PID) */
  startTime: number;
  comm: string;
  state: string;
}

/** Parsuje obsah /proc/<pid>/stat. Název (comm) může obsahovat mezery i závorky. */
export function parseProcStat(text: string): ProcInfo | null {
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open < 0 || close < open) return null;
  const pid = Number(text.slice(0, open).trim());
  const comm = text.slice(open + 1, close);
  // Pole po ')': 3=state 4=ppid … 22=starttime (číslováno od 1 podle proc(5))
  const rest = text
    .slice(close + 2)
    .trim()
    .split(/\s+/);
  const state = rest[0] ?? '';
  const ppid = Number(rest[1]);
  const startTime = Number(rest[19]);
  if (!Number.isInteger(pid) || !Number.isInteger(ppid) || !Number.isFinite(startTime)) return null;
  return { pid, ppid, startTime, comm, state };
}

export async function readProc(pid: number): Promise<ProcInfo | null> {
  try {
    return parseProcStat(await readFile(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return null;
  }
}

export async function listProcesses(): Promise<ProcInfo[]> {
  const names = await readdir('/proc');
  const out = await Promise.all(names.filter((n) => /^\d+$/.test(n)).map((n) => readProc(Number(n))));
  return out.filter((p): p is ProcInfo => !!p);
}

/** Kořen + všichni (i nepřímí) potomci. */
export function descendantsOf(rootPid: number, procs: ProcInfo[]): ProcInfo[] {
  const byParent = new Map<number, ProcInfo[]>();
  for (const p of procs) {
    const list = byParent.get(p.ppid);
    if (list) list.push(p);
    else byParent.set(p.ppid, [p]);
  }
  const root = procs.find((p) => p.pid === rootPid);
  const result: ProcInfo[] = root ? [root] : [];
  const queue = [rootPid];
  const seen = new Set<number>([rootPid]);
  while (queue.length) {
    const pid = queue.shift()!;
    for (const child of byParent.get(pid) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      result.push(child);
      queue.push(child.pid);
    }
  }
  return result;
}

export async function processTree(rootPid: number): Promise<ProcInfo[]> {
  return descendantsOf(rootPid, await listProcesses());
}

/** Je proces se stejným PID a časem startu stále naživu (a není zombie)? */
export async function isSameAlive(p: ProcInfo): Promise<boolean> {
  const now = await readProc(p.pid);
  return !!now && now.startTime === p.startTime && now.state !== 'Z';
}

/**
 * Pošle signál jen procesům ze seznamu, které stále existují se stejným časem startu.
 * Vrací počet procesů, kterým byl signál doručen.
 */
export async function signalProcesses(list: ProcInfo[], signal: NodeJS.Signals): Promise<number> {
  let n = 0;
  for (const p of list) {
    if (p.pid <= 1 || p.pid === process.pid) continue;
    if (!(await isSameAlive(p))) continue;
    try {
      process.kill(p.pid, signal);
      n++;
    } catch {
      /* mezitím skončil nebo nemáme oprávnění */
    }
  }
  return n;
}

export async function anyAlive(list: ProcInfo[]): Promise<boolean> {
  for (const p of list) if (await isSameAlive(p)) return true;
  return false;
}
