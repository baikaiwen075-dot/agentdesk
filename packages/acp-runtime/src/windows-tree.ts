import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { inheritedEnvironment, UTF8_PROCESS_ENV } from '@agentdesk/shared';

const execute = promisify(execFile);
const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');

// Some restricted Windows sessions cannot use taskkill's WMI query. Tool Help
// still exposes parent IDs. This fixed script receives only a numeric PID.
const snapshot = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Collections.Generic;
public static class AgentDeskTree {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct Entry {
    public uint size, usage, pid;
    public UIntPtr heap;
    public uint module, threads, parent;
    public int priority;
    public uint flags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string name;
  }
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll")] static extern bool Process32FirstW(IntPtr handle, ref Entry entry);
  [DllImport("kernel32.dll")] static extern bool Process32NextW(IntPtr handle, ref Entry entry);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  public static List<uint> Descendants(uint root) {
    var handle = CreateToolhelp32Snapshot(2, 0);
    if (handle == new IntPtr(-1)) throw new System.ComponentModel.Win32Exception();
    var tree = new Dictionary<uint, List<uint>>();
    try {
      var entry = new Entry { size = (uint)Marshal.SizeOf(typeof(Entry)) };
      if (!Process32FirstW(handle, ref entry)) throw new Exception("Process snapshot failed");
      do {
        if (!tree.ContainsKey(entry.parent)) tree[entry.parent] = new List<uint>();
        tree[entry.parent].Add(entry.pid);
      } while (Process32NextW(handle, ref entry));
    } finally { CloseHandle(handle); }
    var started = new Dictionary<uint, DateTime>();
    using (var parent = Process.GetProcessById((int)root)) started[root] = parent.StartTime;
    var ids = new List<uint> { root };
    for (int i = 0; i < ids.Count; ++i) {
      if (!tree.ContainsKey(ids[i])) continue;
      foreach (var child in tree[ids[i]]) {
        if (started.ContainsKey(child)) continue;
        try {
          using (var process = Process.GetProcessById((int)child)) {
            // A stale parent PID can refer to a new, unrelated process.
            if (process.StartTime < started[ids[i]]) continue;
            started[child] = process.StartTime;
            ids.Add(child);
          }
        } catch (ArgumentException) { /* already exited */ }
          catch (InvalidOperationException) { /* already exited */ }
      }
    }
    ids.RemoveAt(0);
    return ids;
  }
}
'@
[AgentDeskTree]::Descendants([uint32]$env:AGENTDESK_ROOT_PID)
`;

export async function killWindowsTree(pid: number, exited: () => boolean): Promise<void> {
  const opts = {
    shell: false as const, windowsHide: true, timeout: 10_000,
    env: { ...inheritedEnvironment(process.env), ...UTF8_PROCESS_ENV },
  };
  try {
    await execute(join(system32, 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'], opts);
    return;
  } catch {
    if (exited()) return;
  }
  const powershell = join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await execute(powershell, ['-NoProfile', '-NonInteractive', '-Command', snapshot], {
    ...opts, env: { ...opts.env, AGENTDESK_ROOT_PID: String(pid) },
  });
  if (exited()) return;
  const descendants = stdout.split(/\r?\n/).filter((line) => /^\d+$/.test(line)).map(Number);
  for (const target of [pid, ...descendants]) {
    try { process.kill(target, 'SIGKILL'); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }
  const deadline = Date.now() + 5000;
  for (const target of descendants) {
    try {
      while (process.kill(target, 0)) {
        if (Date.now() >= deadline) throw new Error('Timed out waiting for descendant ' + target);
        await delay(10);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }
}
