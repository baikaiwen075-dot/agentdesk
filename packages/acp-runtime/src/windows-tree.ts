import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { Socket } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { inheritedEnvironment, UTF8_PROCESS_ENV } from '@agentdesk/shared';
import { readLines } from './wire.js';

const execute = promisify(execFile);
const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
const powershell = join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');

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
          if (time < started[ids[i]] || (i == 0 && end != 0 && time >= last)) {
            process.Dispose();
            continue;
          }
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
`;

const oneShot = snapshot + `
[AgentDeskTree]::Terminate([uint32]$env:AGENTDESK_ROOT_PID, [long]$env:AGENTDESK_START, [long]$env:AGENTDESK_END)
`;

const workerLoop = snapshot + String.raw`
[Console]::WriteLine('READY')
while ($null -ne ($line = [Console]::ReadLine())) {
  if ($line -notmatch '^([0-9]+) ([0-9]+) ([0-9]+) ([0-9]+)$') { break }
  $request = $Matches[1]
  try {
    [AgentDeskTree]::Terminate([uint32]$Matches[2], [long]$Matches[3], [long]$Matches[4])
    [Console]::WriteLine('OK ' + $request)
  } catch {
    $message = $_.Exception.Message -replace '[^a-zA-Z0-9 ._-]', '?'
    [Console]::WriteLine('ERR ' + $request + ' ' + $message)
  }
}
`;

let worker: TreeWorker | undefined;
let queue = Promise.resolve();
let requestId = 0;

class TreeWorker {
  private readonly child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-Command', workerLoop], {
    shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...inheritedEnvironment(process.env), ...UTF8_PROCESS_ENV },
  });
  private ready = false;
  private idle?: NodeJS.Timeout;
  private pending?: { id: number; send: () => void; finish: (error?: Error) => void };

  constructor() {
    const { child } = this;
    child.unref();
    for (const pipe of [child.stdin, child.stdout, child.stderr]) {
      if (pipe instanceof Socket) pipe.unref();
      pipe.on('error', this.stop);
    }
    child.stderr.resume();
    child.once('error', this.stop);
    child.once('exit', () => this.stop());
    process.once('exit', this.shutdown);
    readLines(child.stdout, line => {
      const request = this.pending;
      if (!this.ready && line === 'READY') {
        this.ready = true;
        request?.send();
      } else if (request && line === 'OK ' + request.id) {
        request.finish();
      } else if (request && line.startsWith('ERR ' + request.id + ' ')) {
        this.stop(new Error(line));
      }
    });
  }

  private readonly shutdown = () => this.stop();
  private readonly stop = (error = new Error('Process tree worker stopped')) => {
    if (worker === this) worker = undefined;
    process.removeListener('exit', this.shutdown);
    clearTimeout(this.idle);
    this.pending?.finish(error);
    if (!this.child.killed && this.child.exitCode === null && this.child.signalCode === null) this.child.kill();
  };

  private setIdle(idle: boolean) {
    const method = idle ? 'unref' : 'ref';
    this.child[method]();
    for (const pipe of [this.child.stdin, this.child.stdout, this.child.stderr]) {
      if (pipe instanceof Socket) pipe[method]();
    }
  }

  terminate(pid: number, start: number, end: number) {
    const id = ++requestId;
    const fields = [id, pid, start, end];
    if (!fields.every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error('Invalid process tree request');
    clearTimeout(this.idle);
    this.setIdle(false);
    return new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => this.stop(new Error('Process tree worker timed out')), 10_000);
      const send = () => this.child.stdin.write(fields.join(' ') + '\n', 'ascii');
      this.pending = {
        id, send,
        finish: error => {
          clearTimeout(deadline);
          this.pending = undefined;
          this.setIdle(true);
          if (error) return reject(error);
          this.idle = setTimeout(this.shutdown, 20_000).unref();
          resolve();
        },
      };
      if (this.ready) send();
    });
  }
}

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
  const request = queue.then(async () => {
    if (lifetime) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await (worker ??= new TreeWorker()).terminate(pid, lifetime.startedAt, lifetime.exitedAt ?? 0);
          return;
        } catch { /* A failed worker resets itself. Retry once, then use the standalone snapshot. */ }
      }
    }
    await execute(powershell, ['-NoProfile', '-NonInteractive', '-Command', oneShot], {
      ...opts, env: {
        ...opts.env, AGENTDESK_ROOT_PID: String(pid), AGENTDESK_START: String(lifetime?.startedAt ?? 0),
        AGENTDESK_END: String(lifetime?.exitedAt ?? 0),
      },
    });
  });
  queue = request.catch(() => {});
  return request;
}
