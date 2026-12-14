/** Host-only part of the Schedule V2 API used by the two private delivery routes. */
import type { HostAgent } from './host.js'

export interface ScheduleTask {
  record: { id: string; scheduledAt: string; kind: string; rrule?: string }
  target: { kind: 'session'; sessionId: string }
  status: 'active' | 'paused' | 'ended'
  managed: { provider: string; payload: string; requestId?: string; once?: boolean }
  lastDelivery?: { messageId: string; scheduledAt: string }
}

export type ScheduleAction =
  'arm' | 'create' | 'edit' | 'delete' | 'cleanup' | 'archive' | 'recover' | 'dispatch' | 'manual'

export interface Occurrence {
  scheduledAt: string
  /** Only an explicit manual action has a separate request id. */
  requestId?: string
}

export interface ScheduledInput {
  id: string
  source?: { kind: string; managedProvider?: string }
}

export interface Creation {
  title: string
  prompt: string
  timing: { kind: string; rrule?: string }
  target?: { kind: string; sessionId?: string }
}

export type DeliveryStatus = 'pending' | 'review' | 'accepted' | 'notice' | undefined

interface Route {
  status(task: ScheduleTask): DeliveryStatus
  acknowledged(task: ScheduleTask, occurrence: Occurrence): string | undefined
  authorize(task: ScheduleTask, action: ScheduleAction): void
}

interface DirectRoute extends Route {
  kind: 'direct'
  deliver(task: ScheduleTask, occurrence: Occurrence): Promise<string>
}

interface AgentRoute extends Route {
  kind: 'agent'
  ownsSession(id: string): boolean
  select(agent: HostAgent, request: Creation): { payload: string; requestId: string; once: boolean } | undefined
  resolve(task: ScheduleTask): Promise<HostAgent>
  track(agent: HostAgent, task: ScheduleTask, occurrence: Occurrence, input: ScheduledInput): void
  accepts(agent: HostAgent, input: ScheduledInput): boolean
}

export interface HostSchedule {
  refreshDeliveryProviders(): void
  registerDeliveryProvider(name: string, delivery: DirectRoute | AgentRoute): () => void
}

export interface NativeScheduleHost extends HostSchedule {
  createFromAgent(agent: HostAgent, request: Creation, signal?: AbortSignal): Promise<unknown>
}

export type ScheduleCreationTiming = 'once' | 'either'

/** Match the RC1 tool's explicit one-shot form. The Host parses the zone and enforces a future occurrence. */
export function oneShotRRule(rule: string): boolean {
  return /^DTSTART(?:;TZID=[A-Za-z0-9._+/-]+:\d{8}T\d{6}|:\d{8}T\d{6}Z)\r?\nRRULE:FREQ=DAILY;COUNT=1$/u.test(rule)
}

export function scheduleDenial(timing: ScheduleCreationTiming, args: unknown): string | undefined {
  const value = args as Record<string, unknown> | null
  if (
    !value ||
    typeof value !== 'object' ||
    Object.keys(value).some((field) => !['title', 'prompt', 'rrule', 'target'].includes(field)) ||
    typeof value.title !== 'string' ||
    !value.title.trim() ||
    value.title.trim().length > 120 ||
    typeof value.prompt !== 'string' ||
    !value.prompt.trim() ||
    typeof value.rrule !== 'string' ||
    !/^DTSTART(?:;TZID=[A-Za-z0-9._+/-]+:\d{8}T\d{6}|:\d{8}T\d{6}Z)\r?\nRRULE:[^\r\n]+$/u.test(value.rrule)
  )
    return 'im_schedule_invalid: 请填写标题、指令和带时区的 DTSTART、RRULE 两行规则。'
  if (value.target !== 'this_session') return 'im_schedule_original_session_required: 只能在当前钉钉私聊执行。'
  if (timing === 'once' && !oneShotRRule(value.rrule))
    return 'im_schedule_once_required: 用户只要求执行一次。本次未创建任务，请用 RRULE:FREQ=DAILY;COUNT=1。'
  return undefined
}
