/** Load RC1's actual Session projections and native registry for isolated DSH checks. */
export async function installNativeTools(root, load) {
  for (const [name, config] of [
    ['session-data-persisted'],
    ['session-projection'],
    ['system-prompt', {}],
    ['tools'],
    ['tool-registry-native'],
  ]) {
    const plugin = await load('@deepseek-ai/dsh-' + name)
    await root.plugin(plugin.default ?? plugin, config)
  }
  if (!root.get('tools')) throw new Error('RC1 native registry unavailable')
}

/** Dispatch a single model call through RC1's batch pipeline, including guards and approvals. */
export async function executeNativeTool(tools, input) {
  const { callId, name, arguments: args, ...owner } = input
  const { results } = await tools.execute({
    ...owner,
    calls: [{ type: 'tool-call', name, id: callId, arguments: JSON.stringify(args) }],
  })
  if (results.length !== 1 || results[0].callId !== callId) throw new Error('Expected one correlated tool result')
  return results[0].result
}
