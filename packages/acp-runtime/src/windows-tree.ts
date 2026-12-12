import { execFile, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { inheritedEnvironment, UTF8_PROCESS_ENV } from '@agentdesk/shared';

const execute = promisify(execFile);
const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');

interface Lifetime { startedAt: number; exitedAt?: number }
const lifetimes = new WeakMap<ChildProcess, Lifetime>();

export function trackWindowsTree(child: ChildProcess, startedAt: number): void {
  const lifetime: Lifetime = { startedAt };
  lifetimes.set(child, lifetime);
  child.once('exit', () => { lifetime.exitedAt = Date.now(); });
}

// Some restricted Windows sessions cannot use taskkill's WMI query. Tool Help
// retains parent IDs on surviving processes even after the parent has exited.
// Bound direct descendants by the observed root lifetime to avoid PID reuse.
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
  public static void Terminate(uint root, long start, long end) {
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
    started[root] = DateTimeOffset.FromUnixTimeMilliseconds(start).UtcDateTime;
    var last = DateTimeOffset.FromUnixTimeMilliseconds(end + 1).UtcDateTime;
    var processes = new List<Process>();
    var ids = new List<uint> { root };
    if (end == 0) {
      try {
        var parent = Process.GetProcessById((int)root);
        var pinned = parent.Handle;
        if (parent.StartTime.ToUniversalTime() < started[root]) throw new Exception("Root PID changed");
        started[root] = parent.StartTime.ToUniversalTime();
        processes.Add(parent);
      } catch (ArgumentException) { /* exited during snapshot */ }
        catch (InvalidOperationException) { /* exited during snapshot */ }
    }
    for (int i = 0; i < ids.Count; ++i) {
      if (!tree.ContainsKey(ids[i])) continue;
      foreach (var child in tree[ids[i]]) {
        if (started.ContainsKey(child)) continue;
        try {
          var process = Process.GetProcessById((int)child);
          // Retain a process handle through termination, not just a reusable PID.
          var pinned = process.Handle;
          var time = process.StartTime.ToUniversalTime();
          if (time < started[ids[i]] || (i == 0 && end != 0 && time >= last)) continue;
          started[child] = time;
          ids.Add(child);
          processes.Add(process);
        } catch (ArgumentException) { /* already exited */ }
          catch (InvalidOperationException) { /* already exited */ }
      }
    }
    foreach (var process in processes) {
      try {
        if (!process.HasExited) process.Kill();
        if (!process.WaitForExit(5000)) throw new Exception("Process termination timed out");
      } catch (InvalidOperationException) { /* already exited */ }
      finally { process.Dispose(); }
    }
  }
}
'@
[AgentDeskTree]::Terminate([uint32]$env:AGENTDESK_ROOT_PID, [long]$env:AGENTDESK_START, [long]$env:AGENTDESK_END)
`;

export async function killWindowsTree(child: ChildProcess, pid: number, exited: () => boolean): Promise<void> {
  const opts = {
    shell: false as const, windowsHide: true, timeout: 10_000,
    env: { ...inheritedEnvironment(process.env), ...UTF8_PROCESS_ENV },
  };
  if (!exited()) {
    try {
      await execute(join(system32, 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'], opts);
      return;
    } catch { /* Tool Help fallback below */ }
  }
  const lifetime = lifetimes.get(child);
  if (exited() && !lifetime) return;
  const powershell = join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  await execute(powershell, ['-NoProfile', '-NonInteractive', '-Command', snapshot], {
    ...opts, env: {
      ...opts.env, AGENTDESK_ROOT_PID: String(pid), AGENTDESK_START: String(lifetime?.startedAt ?? 0),
      AGENTDESK_END: String(lifetime?.exitedAt ?? 0),
    },
  });
}
