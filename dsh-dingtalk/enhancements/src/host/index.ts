import type { Context } from '@deepseek-ai/cordis';
import { createConnectionService } from '../shared/service.js';
import type { DingtalkConnectionService } from '../shared/models.js';
import { parseHostConfig } from './confirmation.js';
import { loadLocalSettings } from '../adapters/local/settings.js';
import { loadPrivateSettings } from './private-settings.js';
import { createManagedConnection } from './managed-connection.js';
import { createRemoteConnectionFor } from '../adapters/remote/index.js';
import { browserAuthority, createUIRpc } from './ui-rpc.js';
import type { HostConnection } from './ui-rpc.js';
import { catalog } from '../catalog/index.js';
import type { ToolHost } from './tool.js';
import { dingtalkTool } from './tool.js';
import { templateReads } from './template-reads.js';
import { readFile } from 'node:fs/promises';

export interface ImToolFactory {
  identity(): { corpId: string; userId: string } | undefined;
  createTool(identity: () => { corpId: string; userId: string } | undefined, host: () => ToolHost): ReturnType<typeof dingtalkTool>;
}
declare module '@deepseek-ai/cordis' {
  interface Context { dingtalkConnection: DingtalkConnectionService; dingtalkImTools: ImToolFactory; dingtalkTemplateReads: ReturnType<typeof templateReads> }
}
export const name = 'dsh-dingtalk';
export const provide = ['dingtalkConnection', 'dingtalkImTools', 'dingtalkTemplateReads'];
export async function apply(ctx: Context, config: unknown): Promise<void> {
  const parsed = parseHostConfig(config);
  const firstOAuth = process.env.CELLGENT_DWS_FIRST_OAUTH === '1';
  if (firstOAuth && parsed.mode !== 'connector') throw new Error('dsh-dingtalk: first OAuth requires the managed Connector');
  const profile = ctx.get('profileContext') as { dir?: string } | undefined;
  // The backend is selected by explicit config. `connector` talks to the standalone server-side
  // Connector over its private channel; `local` keeps the existing single-user desktop behavior.
  const managed = parsed.mode === 'connector'
    ? await createRemoteConnectionFor(process.env, parsed.execution)
    : await createManagedConnection(await loadLocalSettings(), await loadPrivateSettings(profile?.dir), parsed.execution);
  const owner = createConnectionService(managed.backend);
  ctx.effect(() => () => owner.dispose());
  ctx.provide('dingtalkConnection', owner.service);
  ctx.provide('dingtalkTemplateReads', templateReads(managed));
  // Host-only service. IM gets the same managed reader, with its transport identity
  // checked on every call; no account selector is exposed to the model or Client.
  ctx.provide('dingtalkImTools', {
    identity: () => managed.identity(),
    createTool: (identity, host) => dingtalkTool({ invoke: (input, options) => {
      const principal = identity();
      return principal ? managed.invokeFor(principal, input, options)
        : Promise.resolve({ status: 'denied' as const, reasonCode: 'identity_mismatch' as const, retryable: false });
    } }, host, parsed.confirmationAllowlist),
  });
  ctx.inject(['connection', 'webServer'], scope => {
    const connection = (scope as unknown as { connection: HostConnection }).connection;
    const authorize = browserAuthority(scope, connection, firstOAuth || process.env.CELLGENT_EMPLOYEE_ID !== undefined);
    const relay = () => firstOAuth ? undefined : scope.get('dingtalkRelay') as import('./ui-rpc.js').RelayControl | undefined;
    scope.effect(() => createUIRpc(connection, managed, owner.service, relay, authorize));
  });
  ctx.inject(['tools'], scope => { (scope as unknown as { tools: { register(tool: ReturnType<typeof dingtalkTool>): unknown } }).tools.register(dingtalkTool(owner.service, () => ({ approval: scope.get('approval'), workingDirectory: scope.get('workingDirectory') } as ToolHost), parsed.confirmationAllowlist)); });
  ctx.inject(['skills'], async scope => {
    const guide = await readFile(new URL('../../skills/dingtalk-workspace/SKILL.md', import.meta.url), 'utf8');
    const registry = (scope as unknown as { skills: { register(skill: object): unknown } }).skills;
    registry.register({ name: 'dingtalk-workspace', description: '通过当前授权账号使用钉钉完整工作能力；发现、执行、文件和后台任务。', content: guide, source: 'bundled', provider: 'dsh-dingtalk' });
    for (const product of catalog.products) registry.register({ name: `dingtalk-${product.id}`, description: product.summary, content: `${guide}\n\n本技能对应官方产品：${product.id}。${product.summary}\n先调用 dws.catalog，args={"product":"${product.id}"}，按返回的 nextOffset 翻页；选中命令后调用 dws.describe。`, source: 'bundled', provider: 'dsh-dingtalk' });
  });
}
