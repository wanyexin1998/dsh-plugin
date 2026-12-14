import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import type { EmployeeWorkspace } from './employee-workspace.js'
import { messageIdentity, sameIdentity, type DingTalkIdentity } from './identity.js'
import type { ChannelBinding } from './relay/client.js'
import type { MediaReceipt } from './outbound.js'
import { ScheduleLedger, validateReceipt } from './schedule-ledger.js'
import type { HostSchedule, ScheduleTask, Occurrence } from './schedule-provider.js'
import { createScheduledReport } from './scheduled-report.js'

const provider = 'dingtalk-private'

interface TaskPayload {
  identity: DingTalkIdentity
  device: string
  directory: string
  directoryIdentity: string
  action: { kind: 'reminder'; text: string } | { kind: 'report'; input: string }
}

function targetIdentity(directory: string): string {
  const info = statSync(directory, { bigint: true })
  return [info.dev, info.ino].join(':')
}

function payloadOf(task: ScheduleTask): TaskPayload {
  const payload: unknown = JSON.parse(task.managed?.payload ?? 'null')
  if (typeof payload !== 'object' || payload === null) throw new Error('scheduled_task_invalid')
  const value = payload as Partial<TaskPayload>
  const identity = messageIdentity({ senderCorpId: value.identity?.corpId, senderStaffId: value.identity?.userId })
  const action = value.action
  if (
    !identity ||
    typeof value.device !== 'string' ||
    !value.device ||
    typeof value.directory !== 'string' ||
    typeof value.directoryIdentity !== 'string' ||
    !action ||
    (action?.kind === 'reminder'
      ? typeof action.text !== 'string'
      : action?.kind !== 'report' || typeof action.input !== 'string')
  )
    throw new Error('scheduled_task_invalid')
  return {
    identity,
    device: value.device,
    directory: value.directory,
    directoryIdentity: value.directoryIdentity,
    action,
  }
}

/** Trigger-time delivery for previously saved DingTalk reminders and reports. */
export class EmployeeSchedules {
  constructor(
    private readonly schedule: HostSchedule,
    private readonly workspace: EmployeeWorkspace,
    private readonly state: string,
    private readonly authority: () => ChannelBinding | undefined,
    private readonly send: (binding: ChannelBinding, text: string) => Promise<MediaReceipt>,
    private readonly python: string | undefined,
  ) {}

  private readonly running = new Set<string>()
  install(): () => void {
    return this.schedule.registerDeliveryProvider(provider, {
      kind: 'direct',
      status: (task) => {
        this.check(payloadOf(task))
        return ScheduleLedger.forTask(this.state, provider, task).status(task, this.running.has(task.record.id))
      },
      acknowledged: (task, occurrence) => ScheduleLedger.forTask(this.state, provider, task).acknowledged(occurrence),
      authorize: (task, action) => {
        const ledger = ScheduleLedger.forTask(this.state, provider, task)
        ledger.authorize(task, action)
        this.check(payloadOf(task))
      },
      deliver: async (task, occurrence) => {
        if (this.running.has(task.record.id)) throw new Error('scheduled_task_busy')
        this.running.add(task.record.id)
        try {
          return await this.deliver(task, occurrence)
        } finally {
          this.running.delete(task.record.id)
        }
      },
    })
  }

  private check(data: TaskPayload, signal?: AbortSignal): ChannelBinding {
    const live = this.authority()
    if (
      !live ||
      (signal && signal !== live.signal) ||
      live.signal.aborted ||
      live.bindingId !== data.device ||
      !sameIdentity(live.identity, data.identity) ||
      this.workspace.directory(data.directory) !== data.directory ||
      targetIdentity(data.directory) !== data.directoryIdentity
    )
      throw new Error('scheduled_authorization_changed')
    return live
  }

  private async deliver(task: ScheduleTask, occurrence: Occurrence): Promise<string> {
    const ledger = ScheduleLedger.forTask(this.state, provider, task)
    const data = payloadOf(task)
    const binding = this.check(data)
    const authorize = () => this.check(data, binding.signal)
    ledger.authorize(task, occurrence.requestId === undefined ? 'dispatch' : 'manual')
    const accepted = ledger.acknowledged(occurrence)
    if (accepted) return accepted
    const { messageId } = ledger.begin(occurrence, 'started')
    let text: string
    try {
      if (data.action.kind === 'report') {
        if (!this.python) throw new Error('scheduled_report_python_unavailable')
        const hash = createHash('sha256')
          .update(task.record.id + (occurrence.requestId ?? occurrence.scheduledAt))
          .digest('hex')
          .slice(0, 16)
        const workbook = 'scheduled-' + hash + '.xlsx'
        const artifact = await createScheduledReport(
          this.python,
          data.directory,
          data.action.input,
          workbook,
          binding.signal,
          authorize,
        )
        ledger.mark(occurrence, messageId, { phase: 'result', business: 'completed', artifact })
        text = '定时报表已生成。请登录 Cellgent，在创建任务的工作区查看 ' + workbook
      } else {
        text = '定时提醒\n' + data.action.text
        ledger.mark(occurrence, messageId, { phase: 'result', business: 'completed' })
      }
    } catch (error) {
      ledger.mark(occurrence, messageId, { phase: 'failed', business: 'failed' })
      throw error
    }
    try {
      authorize()
    } catch (error) {
      ledger.mark(occurrence, messageId, { phase: 'blocked' })
      throw error
    }
    ledger.mark(occurrence, messageId, { phase: 'sending' })
    let channel: MediaReceipt
    try {
      channel = validateReceipt(await this.send(binding, text))
    } catch (error) {
      ledger.mark(occurrence, messageId, { phase: 'unknown', channel: { status: 'unknown' } })
      throw new Error('scheduled_delivery_unconfirmed', { cause: error })
    }
    ledger.mark(occurrence, messageId, { phase: 'accepted', channel })
    return messageId
  }
}
