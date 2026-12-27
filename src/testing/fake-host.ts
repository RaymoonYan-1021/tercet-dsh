/**
 * Test double for the host services ThreadsService uses. Commands run unconfined
 * through child_process (tests run outside DSH), storage is in memory.
 */
import { spawn } from 'node:child_process'
import type { HostAgent, HostContext, KvTable, SandboxExecutionPolicy, SubprocessHandle } from '../types.js'

export class MemoryTable<V> implements KvTable<V> {
  map = new Map<string, V>()
  get(key: string) { return this.map.get(key) }
  entries() { return new Map(this.map).entries() }
  async put(key: string, value: V) { this.map.set(key, structuredClone(value)) }
  async delete(key: string) { return this.map.delete(key) }
  async update(key: string, fn: (v: V) => V) {
    const cur = this.map.get(key)
    if (cur === undefined) throw new Error('missing-key')
    const next = fn(cur)
    this.map.set(key, structuredClone(next))
    return next
  }
}

/**
 * 进程根本没起来：同时跑的测试太多时，系统一时开不出新进程（Windows 报 0xC0000142，或者 git 自己说 error launching git）。
 * 这时命令一个字都没执行，再起一次是安全的；别的失败都不重来。
 */
const neverStarted = (code: number | null, stderr: string): boolean => code === 0xC0000142 || (code === 1 && /^error launching git:/m.test(stderr))

function spawnHandle(spec: any): SubprocessHandle {
  const env: Record<string, string> = { ...process.env } as Record<string, string>
  for (const [k, v] of Object.entries(spec.env ?? {})) {
    if (v === undefined) delete env[k]
    else env[k] = v as string
  }
  let child!: ReturnType<typeof spawn>, out: Buffer[] = [], err: Buffer[] = [], stopped = false
  const start = () => new Promise<{ exitCode: number | null; signal: string | null }>((resolve, reject) => {
    out = []; err = []
    child = spawn(spec.argv[0], spec.argv.slice(1), { cwd: spec.cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    child.stdout!.on('data', (b: Buffer) => out.push(b))
    child.stderr!.on('data', (b: Buffer) => err.push(b))
    child.on('error', reject)
    child.on('close', (code, signal) => resolve({ exitCode: code, signal }))
  })
  const stop = (): void => { stopped = true; if (child.exitCode === null) child.kill() }
  // 第一次是当场起的（start 里那一段是同步的），所以下面的停止一定找得到进程
  const done = (async () => {
    for (let attempt = 1; ; attempt++) {
      const r = await start()
      if (attempt >= 3 || stopped || !neverStarted(r.exitCode, Buffer.concat(err).toString('utf8'))) return r
      await new Promise(resolve => setTimeout(resolve, 300 * attempt))
    }
  })()
  // 和 DSH 一样：带着的信号一停，进程就结束
  spec.signal?.addEventListener('abort', stop, { once: true })
  const reader = (chunks: () => Buffer[]) => ({ readFrom: () => ({ text: Buffer.concat(chunks()).toString('utf8'), lossy: false }) })
  return {
    collected: { stdout: reader(() => out), stderr: reader(() => err) },
    done,
    terminate: stop,
    waitForExit: async () => { await done.catch(() => undefined); return true },
  }
}

export interface FakeHost {
  ctx: HostContext
  agent: HostAgent
  policy: SandboxExecutionPolicy
  projects: MemoryTable<any>
  threads: MemoryTable<any>
}

export function fakeHost(workRepo: string, mode: SandboxExecutionPolicy['mode'] = 'workspace-write'): FakeHost {
  const policy: SandboxExecutionPolicy = { mode, workspaceRoot: workRepo }
  const session = { id: 'coordinator-session', header: { cwd: workRepo } }
  const agent: HostAgent = { id: 'coordinator-session', session, ctx: {} }
  const projects = new MemoryTable<any>()
  const threads = new MemoryTable<any>()
  const ctx = {
    provide: () => () => undefined,
    effect: () => undefined,
    on: () => () => undefined,
    get: () => undefined,
    tools: { register: () => () => undefined },
    storageDomain: { open: async () => ({ table: (n: string) => (n === 'projects' ? projects : threads), close: async () => undefined }) },
    subprocess: {
      resolveExecutable: async (command: string) => command,
      spawn: spawnHandle,
    },
    sandbox: { confine: async (argv: readonly string[]) => ({ argv: [...argv] }) },
    sandboxPolicy: { resolve: () => policy },
    agents: { get: (id: string) => (id === agent.id ? agent : undefined) },
    sessions: { get: (id: string) => (id === session.id ? session : undefined) },
    workspaceRegistry: {
      list: () => [{ id: 'ws-1', path: workRepo, sessionIds: [session.id] }],
      resolveByPath: async (path: string) => ({ id: 'ws-1', path }),
    },
    subagents: {
      startActivation: async () => { throw new Error('not in tests') },
      sendMessage: async () => 'm',
      listDescendants: async () => [],
    },
  } as unknown as HostContext
  return { ctx, agent, policy, projects, threads }
}
