/** Host-only office template reads. No model, client or generic DWS call selects these commands. */
import { commandFor, integration } from '../catalog/index.js';
import type { InvokeInput, InvokeResult, JsonValue } from '../shared/models.js';
import { date, publicInvokeResult } from '../shared/validation.js';
import type { ManagedConnection } from './managed-connection.js';

type Window = { start: string; end: string };
type TemplateRead =
  | ({ kind: 'calendar' | 'todos' | 'minutes' } & Window)
  | ({ kind: 'messages'; conversationId: string; keyword: string } & Window)
  | { kind: 'summary' | 'actions'; meetingId: string };

interface Authority {
  readonly signal: AbortSignal;
  /** The owner checks the approved instance, execution and data scope, including each meeting id. */
  authorize(request: Readonly<TemplateRead>): boolean;
}

const denied = (): InvokeResult => ({ status: 'denied', reasonCode: 'permission_denied', retryable: false });
const invalid = (): never => { throw new TypeError('Invalid template read'); };
function identifier(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9.+/_=-]{0,255}$/.test(value)) return invalid();
  return value;
}

function parse(input: unknown): TemplateRead {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid();
  const row = input as Record<string, unknown>;
  const { kind } = row;
  const keys = Object.keys(row);
  if (kind === 'summary' || kind === 'actions') {
    if (keys.some(key => key !== 'kind' && key !== 'meetingId')) return invalid();
    return { kind, meetingId: identifier(row.meetingId) };
  }
  const start = date(row.start), end = date(row.end);
  const duration = Date.parse(end) - Date.parse(start);
  if (duration <= 0 || duration > 31 * 86400000) return invalid();
  const allowed = ['kind', 'start', 'end'];
  if (kind === 'messages') {
    if (keys.some(key => ![...allowed, 'conversationId', 'keyword'].includes(key))) return invalid();
    const { keyword } = row;
    if (typeof keyword !== 'string' || !keyword || keyword.trim() !== keyword || keyword.length > 256
      || keyword.startsWith('@') || /[\u0000-\u001f]/.test(keyword)) return invalid();
    return { kind, start, end, conversationId: identifier(row.conversationId), keyword };
  }
  if (keys.some(key => !allowed.includes(key))) return invalid();
  if (kind === 'calendar' || kind === 'todos' || kind === 'minutes') return { kind, start, end };
  return invalid();
}

function commandForRead(request: TemplateRead): InvokeInput {
  const execute = (command: string, parameters: Record<string, JsonValue>): InvokeInput => {
    const entry = commandFor(command);
    if (integration(entry) !== 'available' || entry.effect !== 'read' || entry.risk !== 'low') return invalid();
    return { operationId: 'dws.execute', args: { command, parameters } };
  };
  switch (request.kind) {
    case 'calendar': return execute('calendar event list', { start: request.start, end: request.end });
    case 'todos': return execute('todo task list', {
      'plan-finish-date-start': request.start, 'plan-finish-date-end': request.end,
    });
    case 'minutes': return execute('minutes list mine', { start: request.start, end: request.end });
    case 'messages': return execute('chat message search-advanced', {
      start: request.start, end: request.end, 'conversation-ids': request.conversationId, query: request.keyword,
    });
    case 'summary': return execute('minutes get summary', { id: request.meetingId });
    case 'actions': return execute('minutes get todos', { id: request.meetingId });
  }
}

/**
 * Create the template reader for one Host. Never inherit interactive approval exceptions.
 * @param managed - Current seat's bound account and identity-checking transport.
 * @returns A reader requiring fresh scope approval both at dispatch and before returning any result.
 */
export function templateReads(managed: Pick<ManagedConnection, 'identity' | 'invokeFor'>) {
  return {
    async read(input: unknown, authority: Authority): Promise<InvokeResult> {
      let request: TemplateRead, command: InvokeInput;
      try {
        request = Object.freeze(parse(input));
        command = commandForRead(request);
      } catch {
        return { status: 'failed', reasonCode: 'invalid_request', retryable: false };
      }
      const identity = managed.identity();
      if (!identity) return { status: 'auth_required', reasonCode: 'not_connected' };
      const { corpId, userId } = identity;
      const authorize = (): boolean => {
        try {
          const current = managed.identity();
          return !authority.signal.aborted && current?.corpId === corpId && current.userId === userId
            && authority.authorize(request) === true;
        } catch {
          return false;
        }
      };
      if (!authorize()) return denied();
      try {
        const result = await managed.invokeFor({ corpId, userId }, command, { signal: authority.signal, authorize });
        return authorize() ? publicInvokeResult(result) : denied();
      } catch {
        return { status: 'failed', reasonCode: 'service_unavailable', retryable: false };
      }
    },
  };
}
