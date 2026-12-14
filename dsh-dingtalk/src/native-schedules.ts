import { rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { HostAgent, HostSessionEvent } from './host.js'
import { messageIdentity, sameIdentity, type DingTalkIdentity } from './identity.js'
import { readState, saveState } from './relay/state.js'
import type { WorkspaceAuthority } from './workspace-tool-policy.js'

import { createHash } from 'node:crypto'
import type { MediaReceipt } from './outbound.js'
import { ScheduleLedger, uuid, validateReceipt } from './schedule-ledger.js'
import { oneShotRRule, scheduleDenial } from './schedule-provider.js'
import type {
  Creation,
  NativeScheduleHost,
  Occurrence,
  ScheduledInput,
  ScheduleCreationTiming,
  ScheduleTask,
} from './schedule-provider.js'

const provider = 'dingtalk-native'

/** Route data comes only from the authenticated conversation and the selected workspace. */
export interface ScheduledOrigin {
  identity: DingTalkIdentity
  binding: string
  profile: string
  conversation: string
  directory: string
  directoryIdentity: string
}

interface Delivery extends Occurrence {
  task: string
  session: string
  route: string
  origin: ScheduledOrigin
}

interface InteractiveInput {
  id: string
  origin: ScheduledOrigin
  timing: ScheduleCreationTiming | undefined
  requestId: string
}

interface Turn {
  agent: HostAgent
  number: number
  count: number
  interactive?: InteractiveInput
  scheduled?: { input: string; delivery?: Delivery; admitted?: boolean }
  final: string[]
}

type Authority = (name: string) => WorkspaceAuthority | undefined

/** A quoted example or a negative instruction cannot grant repeating execution. */
function requestedTiming(text: string): ScheduleCreationTiming | undefined {
  const instruction = text.replace(/「[^」]*」|『[^』]*』|“[^”]*”|‘[^’]*’|"[^"\n]*"|`[^`]*`/gu, ' ')
  if (
    /(?:不要|不用|别|取消|禁止|无需)\s*(?:再)?(?:给我)?(?:创建|新建|设置|安排|提醒|定时|执行|运行)|\b(?:cancel|do not|don't)\s+(?:schedule|remind|create)\b/iu.test(
      instruction,
    )
  )
    return undefined
  if (
    /(?:只|仅)(?:需|要)?\s*(?:触发|执行|运行|提醒(?:我)?|跑)?\s*(?:一次|一遍)|一次性(?:的)?(?:定时任务|提醒)|不(?:要)?(?:重复|循环|每天|定期)|\b(?:only once|just once|run once|one[- ]time)\b/iu.test(
      instruction.replace(/每次只(?:执行|触发|发送|提醒)一次/gu, ''),
    )
  )
    return 'once'
  if (
    /每(?:隔|日|天|个?工作日|周|星期|月|年|\s*[0-9一二两三四五六七八九十半]*\s*(?:秒|分钟|小时|天|日|周|星期|月|年))|定期|周期性|\b(?:every|daily|weekly|monthly)\b/iu.test(
      instruction,
    )
  )
    return 'either'
  return /定时|提醒|闹钟|(?:触发|执行|运行)\s*一次|[0-9一二两三四五六七八九十半]+\s*(?:秒钟?|分钟|小时|天)后\s*(?:再)?(?:触发|执行|运行)|\b(?:schedule|remind)\b/iu.test(
    instruction,
  )
    ? 'once'
    : undefined
}

function directoryIdentity(path: string): string {
  const info = statSync(path, { bigint: true })
  return [info.dev, info.ino].join(':')
}

function originOf(value: string): ScheduledOrigin {
  const parsed = JSON.parse(value) as Partial<ScheduledOrigin> | null
  const identity = messageIdentity({ senderCorpId: parsed?.identity?.corpId, senderStaffId: parsed?.identity?.userId })
  if (
    !parsed ||
    !identity ||
    typeof parsed.conversation !== 'string' ||
    !parsed.conversation ||
    typeof parsed.binding !== 'string' ||
    typeof parsed.profile !== 'string' ||
    typeof parsed.directory !== 'string' ||
    typeof parsed.directoryIdentity !== 'string'
  )
    throw new Error('scheduled_origin_invalid')
  return { ...parsed, identity } as ScheduledOrigin
}

/** Keep one DingTalk message within the gateway's UTF-8 byte limit. */
function resultText(text: string): string {
  const prefix = '定时任务结果\n'
  const suffix = '\n完整结果可在 Cellgent 的任务会话查看。'
  if (Buffer.byteLength(prefix + text) <= 2048) return prefix + text
  const budget = 2048 - Buffer.byteLength(prefix + suffix)
  let bytes = 0
  let content = ''
  for (const char of text) {
    bytes += Buffer.byteLength(char)
    if (bytes > budget) break
    content += char
  }
  return prefix + content + suffix
}

/** Connect one employee's native scheduled turns to that employee's original direct conversation. */
export class NativeSchedules {
  private readonly inbound = new WeakMap<HostAgent, InteractiveInput>()
  private readonly turns = new Map<string, Turn>()
  private readonly sending = new Set<Promise<void>>()
  private readonly running = new Set<string>()

  constructor(
    private readonly deps: {
      state: string
      authority(): WorkspaceAuthority | undefined
      tracksSession(id: string): boolean
      ownsSession(id: string, origin: ScheduledOrigin, binding: WorkspaceAuthority): boolean
      allowsAgent(agent: HostAgent): boolean
      restore(id: string, origin: ScheduledOrigin, binding: WorkspaceAuthority): Promise<HostAgent>
      query(name: string, binding: WorkspaceAuthority): WorkspaceAuthority | undefined
      configure(agent: HostAgent, grant?: Authority): void
      send(binding: WorkspaceAuthority, text: string): Promise<MediaReceipt>
      log(message: string): void
    },
  ) {}

  private host?: NativeScheduleHost
  install(host: NativeScheduleHost): () => void {
    const dispose = host.registerDeliveryProvider(provider, {
      kind: 'agent',
      ownsSession: (id) => this.deps.tracksSession(id),
      select: (agent, request) => this.select(agent, request),
      status: (task) => {
        this.check(task.target.sessionId, this.origin(task))
        return ScheduleLedger.forTask(this.deps.state, provider, task).status(task, this.running.has(task.record.id))
      },
      acknowledged: (task, occurrence) =>
        ScheduleLedger.forTask(this.deps.state, provider, task).acknowledged(occurrence),
      authorize: (task, action) => {
        this.check(task.target.sessionId, this.origin(task))
        ScheduleLedger.forTask(this.deps.state, provider, task).authorize(task, action)
      },
      resolve: async (task) => {
        const origin = this.origin(task)
        const id = task.target.sessionId
        return this.deps.restore(id, origin, this.check(id, origin))
      },
      track: (agent, task, occurrence, input) => {
        const origin = this.origin(task)
        this.check(agent.id, origin)
        if (agent.id !== task.target.sessionId || !this.deps.allowsAgent(agent))
          throw new Error('scheduled_agent_changed')
        const ledger = ScheduleLedger.forTask(this.deps.state, provider, task)
        ledger.authorize(task, occurrence.requestId === undefined ? 'dispatch' : 'manual')
        if (input.source?.kind !== 'schedule' || input.source.managedProvider !== provider)
          throw new Error('scheduled_route_invalid')
        ledger.begin(occurrence, 'queued', input.id)
        saveState(
          this.inputPath(input.id),
          {
            task: task.record.id,
            session: agent.id,
            ...occurrence,
            origin,
            route: ledger.fingerprint(),
          } satisfies Delivery,
          true,
        )
      },
      accepts: (agent, input) => {
        const turn = this.turns.get(agent.id)
        const scheduled = turn?.scheduled
        const allowed =
          !!scheduled?.delivery &&
          turn?.agent === agent &&
          turn.count === 1 &&
          scheduled.input === input.id &&
          !!this.live(agent, scheduled.delivery.origin)
        if (scheduled && turn?.agent === agent && scheduled.input === input.id) scheduled.admitted = allowed
        return allowed
      },
    })
    this.host = host
    return () => {
      if (this.host === host) this.host = undefined
      dispose()
    }
  }

  inboundMessage(
    agent: HostAgent,
    id: string,
    conversation: string,
    directory: string,
    live: WorkspaceAuthority,
    text: string,
    transportId = id,
  ): void {
    this.inbound.set(agent, {
      id,
      timing: requestedTiming(text),
      requestId: createHash('sha256')
        .update(JSON.stringify([conversation, transportId]))
        .digest('hex'),
      origin: {
        identity: live.identity,
        binding: live.bindingId,
        profile: live.profile,
        conversation,
        directory,
        directoryIdentity: directoryIdentity(directory),
      },
    })
  }

  /** Return the timing allowed by the verified private input claimed for this turn. */
  creationTiming(agent: HostAgent): ScheduleCreationTiming | undefined {
    const turn = this.turns.get(agent.id)
    const input = turn?.interactive
    if (!input || turn?.agent !== agent || turn.count !== 1 || !this.live(agent, input.origin)) return undefined
    return input.timing
  }

  /** Observe actual inbox claims so scheduled output cannot attach to a different turn. */
  claim(agent: HostAgent, input: ScheduledInput, number: number): void {
    let turn = this.turns.get(agent.id)
    if (turn?.agent !== agent || turn.number !== number) {
      if (turn?.scheduled?.delivery) this.running.delete(turn.scheduled.delivery.task)
      turn = { agent, number, count: 0, final: [] }
      this.turns.set(agent.id, turn)
    }
    turn.count++
    if (input.source?.kind === 'schedule' && input.source.managedProvider === provider) {
      turn.scheduled ??= { input: input.id }
      try {
        const delivery = readState<Delivery | undefined>(this.inputPath(input.id), undefined)
        if (delivery?.session === agent.id && this.live(agent, delivery.origin)) {
          const ledger = this.ledger(delivery)
          ledger.claim(delivery, input.id)
          if (turn.scheduled.input === input.id) {
            turn.scheduled.delivery = delivery
            this.running.add(delivery.task)
          } else ledger.mark(delivery, input.id, { phase: 'blocked' })
        }
      } catch {
        this.deps.log('scheduled input state unavailable')
      }
    } else if (input.source?.kind === 'user') {
      const arrived = this.inbound.get(agent)
      if (arrived?.id === input.id) {
        turn.interactive = arrived
        this.inbound.delete(agent)
      }
    }
    const scheduled = turn.scheduled
    this.deps.configure(
      agent,
      scheduled
        ? (name) => {
            const delivery = scheduled.delivery
            if (turn.count !== 1 || !delivery || !scheduled.admitted) return undefined
            const binding = this.live(agent, delivery.origin)
            return binding && this.deps.query(name, binding)
          }
        : undefined,
    )
  }

  /** Return true for the scheduled turn so the interactive renderer leaves it to the proactive sender. */
  event(id: string, event: HostSessionEvent): boolean {
    const turn = this.turns.get(id)
    if (!turn) return false
    const scheduled = turn.scheduled
    if (event.type === 'turn/end' && event.data?.turn === turn.number) {
      this.turns.delete(id)
      this.deps.configure(turn.agent)
      if (scheduled) {
        const work = this.finish(turn, scheduled, event.data?.reason?.kind === 'completed')
        this.sending.add(work)
        void work
          .catch(() => this.deps.log('scheduled result could not be recorded'))
          .finally(() => {
            if (scheduled.delivery) this.running.delete(scheduled.delivery.task)
            this.sending.delete(work)
            this.host?.refreshDeliveryProviders()
          })
      }
    } else if (scheduled && event.type === 'assistant/message' && event.data?.turn === turn.number) {
      const blocks: unknown = event.data?.message?.content
      if (Array.isArray(blocks)) {
        if (blocks.some((block) => block?.type === 'tool-call')) turn.final = []
        else
          turn.final.push(
            blocks
              .filter((block) => block?.type === 'text' && typeof block.text === 'string')
              .map((block) => block.text)
              .join(''),
          )
      }
    }
    return scheduled !== undefined
  }

  rendersSeparately(id: string): boolean {
    return this.turns.get(id)?.scheduled !== undefined
  }

  dispose(agent: HostAgent): void {
    const turn = this.turns.get(agent.id)
    if (turn?.agent !== agent) return
    if (turn.scheduled?.delivery) this.running.delete(turn.scheduled.delivery.task)
    this.turns.delete(agent.id)
  }

  async drain(): Promise<void> {
    await Promise.allSettled(this.sending)
  }

  private select(agent: HostAgent, request: Creation) {
    const input = this.turns.get(agent.id)?.interactive
    const timing = this.creationTiming(agent)
    if (!input || !timing) return
    const rule = request.timing.rrule
    const original = request.target?.kind === 'session' && request.target.sessionId === agent.id
    const reason = scheduleDenial(timing, {
      title: request.title,
      prompt: request.prompt,
      rrule: rule,
      target: original ? 'this_session' : undefined,
    })
    if (reason || !rule || request.timing.kind !== 'rrule') throw new Error(reason ?? 'im_schedule_invalid')
    return { payload: JSON.stringify(input.origin), requestId: input.requestId, once: oneShotRRule(rule) }
  }

  private origin(task: ScheduleTask): ScheduledOrigin {
    if (task.managed.provider !== provider) throw new Error('invalid_schedule_provider')
    if (
      task.managed.once &&
      !['after', 'at'].includes(task.record.kind) &&
      (task.record.kind !== 'rrule' || !task.record.rrule || !oneShotRRule(task.record.rrule))
    )
      throw new Error('im_schedule_once_required')
    return originOf(task.managed.payload)
  }

  private check(session: string, origin: ScheduledOrigin): WorkspaceAuthority {
    const binding = this.deps.authority()
    if (
      !binding ||
      binding.signal.aborted ||
      binding.bindingId !== origin.binding ||
      binding.profile !== origin.profile ||
      !sameIdentity(binding.identity, origin.identity) ||
      !this.deps.ownsSession(session, origin, binding) ||
      directoryIdentity(origin.directory) !== origin.directoryIdentity
    )
      throw new Error('scheduled_origin_changed')
    return binding
  }

  private live(agent: HostAgent, origin: ScheduledOrigin): WorkspaceAuthority | undefined {
    try {
      return this.deps.allowsAgent(agent) ? this.check(agent.id, origin) : undefined
    } catch {
      return undefined
    }
  }

  private inputPath(input: string): string {
    if (!uuid.test(input)) throw new Error('scheduled_input_invalid')
    return join(this.deps.state, 'native-schedules', 'inputs', input + '.json')
  }

  private ledger(delivery: Delivery): ScheduleLedger {
    return new ScheduleLedger(this.deps.state, provider, delivery.task, delivery.route)
  }

  private async finish(turn: Turn, scheduled: NonNullable<Turn['scheduled']>, completed: boolean): Promise<void> {
    const { delivery, input } = scheduled
    if (!delivery) return
    const ledger = this.ledger(delivery)
    const binding = scheduled.admitted && turn.count === 1 && this.live(turn.agent, delivery.origin)
    if (!binding) ledger.mark(delivery, input, { phase: 'blocked' })
    else {
      const text = turn.final.join('\n\n').trim()
      const result = completed && text ? resultText(text) : '定时任务未生成结果，请查看 Cellgent 的任务会话。'
      ledger.mark(delivery, input, { phase: 'result', business: completed && text ? 'completed' : 'failed' })
      ledger.mark(delivery, input, { phase: 'sending' })
      let channel: MediaReceipt
      try {
        channel = validateReceipt(await this.deps.send(binding, result))
      } catch {
        ledger.mark(delivery, input, { phase: 'unknown', channel: { status: 'unknown' } })
        this.deps.log('scheduled result delivery unconfirmed')
        return
      }
      ledger.mark(delivery, input, { phase: 'accepted', channel })
    }
    rmSync(this.inputPath(input), { force: true })
  }
}
