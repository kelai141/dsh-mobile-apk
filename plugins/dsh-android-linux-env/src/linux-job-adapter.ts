// The runtime bundle is a separately verified Bionilux release. Adapt only its
// registrations, never its files, the global tools service, or another plugin.
type Args = { command?: string; session?: string; run_in_background?: boolean }
type Execution = { agent?: { id?: string }; signal: AbortSignal; callId: string; rootCallId: string }
type Result = {
  stdout: string; stderr: string; exitCode?: number; timedOut?: boolean; signal?: string
  stdoutTruncated?: boolean; stderrTruncated?: boolean; jobId?: string
}
type Schema = { properties?: Record<string, unknown> }
interface Tool {
  name: string
  description: string
  parameters: Schema
  output: { schema: Schema; render(args: Args, value: Result): { type: string; text?: string }[] }
  execute(args: Args, exec: Execution): Promise<Result>
}

// Structural subset: older APK profiles can still load the plugin without dsh-jobs.
type Outcome = { status: 'completed' | 'killed' | 'failed'; detail: string; exitCode?: number }
interface Jobs {
  start(spec: {
    owner: string; kind: 'linux_bash'; label: string; toolCall: { callId: string; rootCallId: string }
    run(handle: { append(text: string, options: { channel: 'stdout' | 'stderr' }): void }): {
      cancel(reason?: string): void; done: Promise<Outcome>
    }
  }): string
  wait(id: string, timeout: number, owner: string): Promise<{ status: string }>
  remove(id: string, owner: string): void
}

function outcome(value: Result): Outcome {
  if (value.timedOut) return { status: 'failed', detail: 'Linux command timed out' }
  if (value.signal) return { status: 'killed', detail: 'signal: ' + value.signal }
  if (!Number.isInteger(value.exitCode)) return { status: 'failed', detail: 'Linux exit status unavailable' }
  return { status: 'completed', exitCode: value.exitCode, detail: 'exit code: ' + value.exitCode }
}

async function executeLinux(tool: Tool, jobs: Jobs | undefined, args: Args, exec: Execution): Promise<Result> {
  const { run_in_background: detached, ...command } = args
  const owner = exec?.agent?.id
  // The named-shell path cannot cancel an individual command. Never make the
  // panel's Stop button close a shared shell or kill its other jobs.
  if (!jobs || !owner || args.session) {
    if (detached) throw new Error('Background linux_bash requires a live DSH session, the jobs service and no named shell')
    return tool.execute(command, exec)
  }
  exec.signal.throwIfAborted()
  const controller = new AbortController()
  const signal = detached ? controller.signal : AbortSignal.any([controller.signal, exec.signal])
  let result: Promise<Result> | undefined
  let id: string
  try {
    id = jobs.start({
      kind: 'linux_bash', owner,
      label: 'linux_bash · ' + String(command.command ?? '').replace(/\s+/g, ' ').trim().slice(0, 160),
      toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
      run(handle) {
        // Start exactly once, after admission. Keep the original Agent for
        // workingDirectory.ensure and the original executor for runtime checks.
        result = Promise.resolve().then(() => {
          signal.throwIfAborted()
          return tool.execute(command, { ...exec, signal })
        })
        return {
          cancel: reason => controller.abort(reason),
          done: result.then((value): Outcome => {
            // Bionilux returns bounded streams at exit, not live chunks.
            if (detached) {
              if (value.stdout) handle.append(value.stdout, { channel: 'stdout' })
              if (value.stderr) handle.append(value.stderr, { channel: 'stderr' })
              if (value.stdoutTruncated || value.stderrTruncated) handle.append('\n[Linux output truncated]\n', { channel: 'stderr' })
            }
            return outcome(value)
          }, (error: unknown): Outcome => ({
            status: 'failed', detail: error instanceof Error ? error.message.slice(0, 300) : 'Linux command failed',
          })),
        }
      },
    })
  } catch (error) {
    // A profile can compose jobs without the agent-facing controls. Preserve
    // its original synchronous path only on explicit preflight refusal.
    if (!detached && !result && (error as { code?: string })?.code === 'JOB_CONTROLLER_UNAVAILABLE') {
      return tool.execute(command, exec)
    }
    throw error
  }
  if (detached) return { stdout: '', stderr: '', jobId: id }
  // An active waiter suppresses duplicate completion notices. The guest
  // executor retains timeout ownership; a registry wait timeout is not an exit.
  let view
  do { view = await jobs.wait(id, 86_400_000, owner) }
  while (view.status === 'running' || view.status === 'stopping')
  jobs.remove(id, owner)
  if (!result) throw new Error('Linux starter did not run')
  return result
}

const BANNER = 'Execution environment: Debian/glibc Linux (linux_bash/linux_session); Android kernel and /proc are shared.'
const GUEST = 'Run a command in Bionilux (Debian/glibc): apt, Linux paths and builds. A fresh shell unless session is set; never falls back to Android.'

type RuntimeScope = {
  get?(key: string): unknown
  tools: { register(tool: Tool): unknown }
}

function registry(ctx: RuntimeScope) {
  const service = ctx.get?.('jobs') as Partial<Jobs> | undefined
  return service && typeof service.start === 'function' && typeof service.wait === 'function' &&
    typeof service.remove === 'function' ? service as Jobs : undefined
}

function adapt(ctx: RuntimeScope, tool: Tool): Tool {
  if (!['linux_bash', 'linux_session'].includes(tool.name) || typeof tool.output?.render !== 'function') return tool
  const output = {
    ...tool.output,
    render(args: Args, value: Result) {
      const parts = tool.output.render(args, value)
      // Match only the runtime's separate preamble, not command text or stderr.
      return parts.length > 1 && parts[0].type === 'text' && parts[0].text === BANNER ? parts.slice(1) : parts
    },
  }
  if (tool.name === 'linux_session') return { ...tool, output }
  if (!registry(ctx) || !tool.parameters.properties?.command || !output.schema.properties?.stdout ||
      tool.parameters.properties.run_in_background) return { ...tool, description: GUEST, output }
  return {
    ...tool, description: GUEST,
    parameters: { ...tool.parameters, properties: {
      ...tool.parameters.properties,
      run_in_background: { type: 'boolean', description: 'Without session only. Return jobId immediately; job_output reads output after exit, job_kill requests cancellation.' },
    } },
    output: { ...output, schema: { ...output.schema, properties: { ...output.schema.properties, jobId: { type: 'string' } } } },
    execute: (args, exec) => executeLinux(tool, registry(ctx), args, exec),
  }
}

export function linuxRuntimeScope<T>(scope: T): T {
  if (!scope || typeof scope !== 'object') return scope
  const ctx = scope as unknown as RuntimeScope
  return new Proxy(scope, {
    get(target, key) {
      if (key !== 'tools') return Reflect.get(target, key, target)
      const tools = ctx.tools
      return tools && new Proxy(tools, {
        get(service, property) {
          return property === 'register'
            ? (tool: Tool) => service.register(adapt(ctx, tool))
            : Reflect.get(service, property, service)
        },
      })
    },
  })
}
