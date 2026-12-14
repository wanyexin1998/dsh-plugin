/** Per-seat receipts shared by native scheduled turns and direct deliveries. */
import { createHash, randomUUID } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { readState, saveState } from './relay/state.js'
import type { MediaReceipt } from './outbound.js'
import type { DeliveryStatus, Occurrence, ScheduleAction, ScheduleTask } from './schedule-provider.js'

export const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u

type Phase = 'queued' | 'started' | 'result' | 'sending' | 'accepted' | 'blocked' | 'failed' | 'unknown'
type Channel = 'dingtalk-native' | 'dingtalk-private'

export interface Artifact {
  file: string
  sha256: string
  bytes: number
}

interface Receipt extends Occurrence {
  version: 2
  taskId: string
  provider: Channel
  route: string
  messageId: string
  phase: Phase
  business?: 'completed' | 'failed'
  artifact?: Artifact
  channel?: MediaReceipt | { status: 'unknown' }
}

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function validInstant(value: string): boolean {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
}

function validate(occurrence: Occurrence): void {
  if (!validInstant(occurrence.scheduledAt) || (occurrence.requestId !== undefined && !uuid.test(occurrence.requestId)))
    throw new Error('scheduled_occurrence_invalid')
}

export function validateReceipt(receipt: MediaReceipt): MediaReceipt {
  if (
    receipt?.status !== 'accepted' ||
    typeof receipt.processQueryKey !== 'string' ||
    !receipt.processQueryKey.trim() ||
    receipt.processQueryKey.length > 2048
  )
    throw new Error('scheduled_receipt_invalid')
  return { status: 'accepted', processQueryKey: receipt.processQueryKey }
}

/** The binding fingerprint authorizes a receipt. It never changes the occurrence key. */
export class ScheduleLedger {
  private readonly root: string
  private readonly legacy: string

  constructor(
    state: string,
    private readonly provider: Channel,
    private readonly taskId: string,
    private readonly route: string,
  ) {
    if (!taskId.startsWith('schedule-') || !uuid.test(taskId.slice(9)) || !/^[a-f0-9]{64}$/u.test(route))
      throw new Error('scheduled_task_invalid')
    this.root = join(state, 'schedule-receipts', provider, taskId)
    this.legacy =
      provider === 'dingtalk-native'
        ? join(state, 'native-schedules', 'runs', taskId + '.json')
        : join(state, 'scheduled', taskId + '.json')
  }

  static forTask(state: string, provider: Channel, task: ScheduleTask): ScheduleLedger {
    if (task.managed.provider !== provider || task.target.kind !== 'session' || !task.target.sessionId)
      throw new Error('scheduled_route_invalid')
    const route = hash(JSON.stringify([task.target.sessionId, task.managed.payload]))
    return new ScheduleLedger(state, provider, task.record.id, route)
  }

  fingerprint(): string {
    return this.route
  }

  /** The Host sees disposition only. Actor ids, external receipts and report names stay in the seat. */
  status(task: ScheduleTask, running: boolean): DeliveryStatus {
    const current = this.latest()
    if (!current) return task.lastDelivery ? 'review' : undefined
    if (current.phase === 'accepted') return current.business === 'failed' ? 'notice' : 'accepted'
    if (
      (running && ['queued', 'started', 'result', 'sending'].includes(current.phase)) ||
      (current.phase === 'queued' && current.messageId === task.lastDelivery?.messageId)
    )
      return 'pending'
    return 'review'
  }

  /** Check the previous run before activation, manual execution, edits and bulk removal. */
  authorize(task: ScheduleTask, action: ScheduleAction): void {
    if ((action === 'manual' || action === 'dispatch') && task.status !== 'active')
      throw new Error('scheduled_task_inactive')
    const latest = this.latest()
    if (!latest && task.lastDelivery) throw new Error('scheduled_receipt_missing')
    if (latest && latest.phase !== 'accepted') {
      if (
        latest.phase === 'queued' &&
        latest.messageId === task.lastDelivery?.messageId &&
        (action === 'recover' || action === 'arm')
      )
        return
      throw new Error('scheduled_receipt_review_required')
    }
    if (action === 'manual' && (task.managed.once || task.record.kind === 'at' || task.record.kind === 'after'))
      throw new Error('scheduled_once_manual_denied')
  }

  private key(occurrence: Occurrence): string {
    validate(occurrence)
    return hash(
      occurrence.requestId === undefined ? 'timer:' + occurrence.scheduledAt : 'manual:' + occurrence.requestId,
    )
  }

  private read(key: string): Receipt | undefined {
    if (!/^[a-f0-9]{64}$/u.test(key)) throw new Error('scheduled_receipt_key_invalid')
    const result = readState<Receipt | undefined>(join(this.root, key + '.json'), undefined)
    if (result === undefined) return
    if (
      !result ||
      result.version !== 2 ||
      result.taskId !== this.taskId ||
      result.provider !== this.provider ||
      result.route !== this.route ||
      !uuid.test(result.messageId) ||
      this.key(result) !== key ||
      !['queued', 'started', 'result', 'sending', 'accepted', 'blocked', 'failed', 'unknown'].includes(result.phase)
    )
      throw new Error('scheduled_receipt_invalid')
    if (
      (result.business !== undefined && !['completed', 'failed'].includes(result.business)) ||
      (['result', 'sending', 'accepted', 'unknown', 'failed'].includes(result.phase) && !result.business) ||
      (result.phase === 'failed' && result.business !== 'failed') ||
      (result.phase === 'unknown' && result.channel?.status !== 'unknown') ||
      (result.artifact !== undefined &&
        (!result.artifact ||
          !/^scheduled-[a-f0-9]{16}\.xlsx$/u.test(result.artifact.file) ||
          !/^[a-f0-9]{64}$/u.test(result.artifact.sha256) ||
          !Number.isSafeInteger(result.artifact.bytes) ||
          result.artifact.bytes <= 0))
    )
      throw new Error('scheduled_receipt_invalid')
    if (result.phase === 'accepted') {
      if (result.channel?.status !== 'accepted') throw new Error('scheduled_receipt_invalid')
      validateReceipt(result.channel)
    } else if (result.channel !== undefined && result.phase !== 'unknown') throw new Error('scheduled_receipt_invalid')
    return result
  }

  private latest(): Receipt | undefined {
    const head = readState<{ key: string } | undefined>(join(this.root, 'latest.json'), undefined)
    if (head === undefined) {
      // A V2 directory with receipts and no head must not silently fall back to its V1 mirror.
      let entries: string[]
      try {
        entries = readdirSync(this.root)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return this.prior()
        throw error
      }
      if (entries.length > 0) throw new Error('scheduled_receipt_missing')
      return this.prior()
    }
    const receipt = this.read(head.key)
    if (!receipt) throw new Error('scheduled_receipt_missing')
    return receipt
  }

  private prior(): Receipt | undefined {
    const old = readState<{ at?: string; scheduledAt?: string; phase: string } | undefined>(this.legacy, undefined)
    if (old === undefined) return
    const native = this.provider === 'dingtalk-native'
    const at = native ? old.at : old.scheduledAt
    if (!at || !validInstant(at)) throw new Error('scheduled_legacy_receipt_invalid')
    // A native "failed" result meant that the failure notice was accepted by the channel.
    const accepted = old.phase === 'accepted' || (native && old.phase === 'failed')
    return {
      version: 2,
      taskId: this.taskId,
      provider: this.provider,
      route: this.route,
      messageId: hash(JSON.stringify([this.provider, this.taskId, at]))
        .slice(0, 32)
        .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/u, '$1-$2-$3-$4-$5'),
      business: old.phase === 'failed' ? 'failed' : 'completed',
      scheduledAt: at,
      phase: accepted ? 'accepted' : 'unknown',
    }
  }

  /** Return an existing success, but never retry an in-flight or unconfirmed delivery. */
  acknowledged(occurrence: Occurrence): string | undefined {
    const existing = this.read(this.key(occurrence))
    if (existing) {
      if (existing.phase !== 'accepted') throw new Error('scheduled_receipt_review_required')
      return existing.messageId
    }
    const latest = this.latest()
    if (latest && latest.phase !== 'accepted') throw new Error('scheduled_receipt_review_required')
    if (!occurrence.requestId) {
      const previous = this.prior()
      if (previous && previous.scheduledAt >= occurrence.scheduledAt) {
        if (previous.phase !== 'accepted' || previous.scheduledAt !== occurrence.scheduledAt)
          throw new Error('scheduled_receipt_review_required')
        return previous.messageId
      }
    }
    return undefined
  }

  begin(occurrence: Occurrence, phase: 'queued' | 'started', messageId: string = randomUUID()): Receipt {
    if (!uuid.test(messageId) || this.acknowledged(occurrence)) throw new Error('scheduled_duplicate')
    const receipt: Receipt = {
      version: 2,
      provider: this.provider,
      taskId: this.taskId,
      route: this.route,
      scheduledAt: occurrence.scheduledAt,
      ...(occurrence.requestId ? { requestId: occurrence.requestId } : {}),
      phase,
      messageId,
    }
    // Publish the pointer before external work. A crash between writes leaves a visible missing receipt.
    saveState(join(this.root, 'latest.json'), { key: this.key(occurrence) }, true)
    this.save(receipt)
    return receipt
  }

  /** Only the queued input that was persisted before enqueue can start this run. */
  claim(occurrence: Occurrence, messageId: string): void {
    const row = this.require(occurrence, messageId)
    if (row.phase !== 'queued') throw new Error('scheduled_input_not_pending')
    this.save({ ...row, phase: 'started' })
  }

  mark(
    occurrence: Occurrence,
    messageId: string,
    change: Pick<Receipt, 'phase' | 'business' | 'channel' | 'artifact'>,
  ): void {
    const row = this.require(occurrence, messageId)
    const transitions: Partial<Record<Phase, Phase[]>> = {
      started: ['result', 'failed', 'blocked'],
      result: ['sending', 'blocked'],
      sending: ['accepted', 'unknown'],
    }
    if (!transitions[row.phase]?.includes(change.phase)) throw new Error('scheduled_receipt_closed')
    this.save({ ...row, ...change })
  }

  private require(occurrence: Occurrence, messageId: string): Receipt {
    const row = this.read(this.key(occurrence))
    if (
      !row ||
      row.messageId !== messageId ||
      row.scheduledAt !== occurrence.scheduledAt ||
      this.latest()?.messageId !== messageId
    )
      throw new Error('scheduled_receipt_changed')
    return row
  }

  private save(receipt: Receipt): void {
    saveState(join(this.root, this.key(receipt) + '.json'), receipt, true)
    if (receipt.requestId) return
    const phase = receipt.business === 'failed' && receipt.phase === 'accepted' ? 'failed' : receipt.phase
    // Keep the previously shipped readers from replaying the same occurrence after a rollback.
    saveState(
      this.legacy,
      this.provider === 'dingtalk-native'
        ? { at: receipt.scheduledAt, phase }
        : { scheduledAt: receipt.scheduledAt, phase, ...(receipt.artifact ? { file: receipt.artifact.file } : {}) },
      true,
    )
  }
}
