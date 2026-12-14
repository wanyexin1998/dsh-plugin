import type { HostAgent, HostAgentContext, HostToolDefinition } from './host.js'
import type { ToolCall } from './employee-channel-tools.js'

interface Entry {
  readonly name: string
}

interface Registry {
  guard?(check: (execution: ToolCall) => string | undefined): () => void
  restrict?(filter: { allow: readonly string[] }): () => void
  get?(name: string, agent: HostAgent): Entry | undefined
  getAll?(agent: HostAgent): readonly Entry[]
  schemas?(agent: HostAgent): readonly Entry[]
  presentAs?(mode: 'native'): () => void
}

const owners = new WeakMap<object, HostAgent>()

/** Pin the channel's actual definition in the same Agent that receives its private route. */
export function registerChannelTool(ctx: HostAgentContext, agent: HostAgent, tool: HostToolDefinition): () => void {
  if (owners.has(tool)) throw new Error('im_tool_identity_changed')
  owners.set(tool, agent)
  try {
    const dispose = ctx.tools.register(tool)
    return () => {
      owners.delete(tool)
      dispose()
    }
  } catch (error) {
    owners.delete(tool)
    throw error
  }
}

const privateNames = new Set(['dingtalk_call', 'ask_user_question', 'send_file', 'send_image', 'working_directory'])

/** RC1 roots return definitions. The previous profile returned display schemas and used a scope mode. */
export function channelToolView(ctx: HostAgentContext, agent: HostAgent) {
  const tools: Registry & HostAgentContext['tools'] = ctx.tools
  if (typeof tools.guard !== 'function' || typeof tools.restrict !== 'function')
    throw new Error('im_tool_boundary_unavailable')
  const guard = tools.guard.bind(tools)
  const restrict = tools.restrict.bind(tools)
  const registry = typeof tools.getAll === 'function'
  if (
    registry
      ? typeof tools.get !== 'function'
      : typeof tools.schemas !== 'function' || typeof tools.presentAs !== 'function'
  )
    throw new Error('im_tool_boundary_unavailable')
  const listed = () => {
    if (!registry) return tools.schemas!(agent)
    const list = tools.getAll!(agent)
    if (list.some((tool) => tool.name === 'run_code')) throw new Error('im_native_registry_required')
    return list
  }
  // Eager registrations are the only inherited definitions eligible in this Agent's lifetime.
  const approved = new Map<string, Entry>()
  if (registry)
    for (const entry of listed()) {
      if (approved.has(entry.name) || tools.get!(entry.name, agent) !== entry)
        throw new Error('im_tool_identity_changed')
      approved.set(entry.name, entry)
    }
  return {
    registry,
    guard,
    restrict,
    present: () => (registry ? undefined : tools.presentAs!('native')),
    inherited(allowed: (name: string) => boolean): string[] {
      const names: string[] = []
      for (const entry of listed()) {
        const { name } = entry
        if (
          name === 'dingtalk_call' ||
          name === 'ask_user_question' ||
          name === 'send_file' ||
          name === 'send_image' ||
          !allowed(name)
        )
          continue
        if (registry && (approved.get(name) !== entry || tools.get!(name, agent) !== entry))
          throw new Error('im_tool_identity_changed')
        names.push(name)
      }
      return names
    },
    deny(exec: ToolCall): string | undefined {
      if (
        exec.parent !== undefined ||
        exec.host !== undefined ||
        (exec.rootCallId !== undefined && exec.rootCallId !== exec.callId)
      )
        return 'im_native_registry_required'
      if (!registry) return undefined
      const resolved = tools.get!(exec.name, agent)
      if (!resolved || exec.definition !== resolved || resolved.name !== exec.name) return 'im_tool_identity_changed'
      if (privateNames.has(exec.name)) return owners.get(resolved) === agent ? undefined : 'im_tool_identity_changed'
      return approved.get(exec.name) === resolved ? undefined : 'im_tool_identity_changed'
    },
  }
}
