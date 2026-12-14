import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ScheduleLedger, validateReceipt } from '../lib/schedule-ledger.js'

const first = { scheduledAt: '2099-12-31T04:00:00.000Z' }
const second = { scheduledAt: '2100-01-01T04:00:00.000Z' }
const channel = { status: 'accepted', processQueryKey: 'fixture-receipt' }

async function setup(t, provider = 'dingtalk-native') {
  const state = await mkdtemp(join(tmpdir(), 'receipt-test-'))
  t.after(() => rm(state, { recursive: true, force: true }))
  const task = {
    target: { kind: 'session', sessionId: randomUUID() },
    status: 'active',
    record: { id: 'schedule-' + randomUUID(), kind: 'every', scheduledAt: first.scheduledAt },
    managed: { provider, payload: 'fixture-owner' },
  }
  const ledger = () => ScheduleLedger.forTask(state, provider, task)
  const head = join(state, 'schedule-receipts', provider, task.record.id, 'latest.json')
  const path = async () => join(head, '..', JSON.parse(await readFile(head, 'utf8')).key + '.json')
  const legacy = async (data) => {
    const directory =
      provider === 'dingtalk-native' ? join(state, 'native-schedules', 'runs') : join(state, 'scheduled')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, task.record.id + '.json'), JSON.stringify(data))
  }
  return { task, ledger, head, path, legacy }
}

test('timers and manual requests have independent receipts and replays never reopen a completed run', async (t) => {
  const { task, ledger } = await setup(t)
  const manual = { ...first, requestId: randomUUID() }
  for (const occurrence of [first, manual, second]) {
    const { messageId } = ledger().begin(occurrence, 'queued')
    assert.equal(ledger().status(task, false), 'review')
    assert.throws(() => ledger().authorize(task, 'recover'), /review_required/)
    task.lastDelivery = { messageId, scheduledAt: occurrence.scheduledAt }
    assert.equal(ledger().status(task, false), 'pending')
    ledger().authorize(task, 'recover')
    assert.throws(() => ledger().authorize(task, 'manual'), /review_required/)
    ledger().claim(occurrence, messageId)
    assert.equal(ledger().status(task, false), 'review')
    assert.equal(ledger().status(task, true), 'pending')
    assert.throws(() => ledger().claim(occurrence, messageId), /not_pending/)
    assert.throws(() => ledger().mark(occurrence, messageId, { phase: 'accepted', channel }), /receipt_closed/)
    ledger().mark(occurrence, messageId, { phase: 'result', business: 'completed' })
    ledger().mark(occurrence, messageId, { phase: 'sending' })
    ledger().mark(occurrence, messageId, { phase: 'accepted', channel })
    assert.equal(ledger().status(task, false), 'accepted')
    assert.equal(ledger().acknowledged(occurrence), messageId)
    assert.throws(() => ledger().begin(occurrence, 'queued'), /scheduled_duplicate/)
    if (occurrence === manual) manual.messageId = messageId
  }
  assert.equal(ledger().acknowledged({ ...second, requestId: manual.requestId }), manual.messageId)
  task.status = 'paused'
  assert.throws(() => ledger().authorize(task, 'dispatch'), /inactive/)
  task.status = 'ended'
  assert.throws(() => ledger().authorize(task, 'manual'), /inactive/)
  task.status = 'active'
  task.managed.once = true
  assert.throws(() => ledger().authorize(task, 'manual'), /once_manual_denied/)
  task.managed.payload = 'other-owner'
  assert.throws(() => ledger().authorize(task, 'arm'), /receipt_invalid/)
})

test('a missing head or altered workbook and channel evidence require review, even with an accepted legacy mirror', async (t) => {
  const { task, ledger, head, path } = await setup(t, 'dingtalk-private')
  const { messageId } = ledger().begin(first, 'started')
  const artifact = { file: 'scheduled-0123456789abcdef.xlsx', sha256: '0'.repeat(64), bytes: 36 }
  ledger().mark(first, messageId, { phase: 'result', business: 'completed', artifact })
  ledger().mark(first, messageId, { phase: 'sending' })
  ledger().mark(first, messageId, { phase: 'accepted', channel })
  const file = await path()
  const valid = JSON.parse(await readFile(file, 'utf8'))
  for (const patch of [
    { business: 'ok' },
    { channel: { status: 'accepted', processQueryKey: ' ' } },
    { artifact: { ...artifact, bytes: 0 } },
    { artifact: { ...artifact, sha256: 'unverified' } },
  ]) {
    await writeFile(file, JSON.stringify({ ...valid, ...patch }))
    assert.throws(() => ledger().authorize(task, 'arm'), /receipt_invalid/)
  }
  await writeFile(file, JSON.stringify(valid))
  await unlink(head)
  assert.throws(() => ledger().authorize(task, 'arm'), /receipt_missing/)
  for (const bad of [undefined, {}, { status: 'unknown' }, { ...channel, processQueryKey: ' ' }])
    assert.throws(() => validateReceipt(bad), /receipt_invalid/)
})

test('V1 native failure notifications are accepted once while unknown direct outcomes and missing evidence block recovery', async (t) => {
  const native = await setup(t)
  await native.legacy({ phase: 'failed', at: first.scheduledAt })
  assert.equal(native.ledger().status(native.task, false), 'notice')
  const id = native.ledger().acknowledged(first)
  assert.ok(id)
  assert.equal(native.ledger().acknowledged(first), id)
  assert.equal(native.ledger().acknowledged(second), undefined)
  const direct = await setup(t, 'dingtalk-private')
  direct.task.lastDelivery = { messageId: randomUUID(), ...first }
  assert.equal(direct.ledger().status(direct.task, false), 'review')
  assert.throws(() => direct.ledger().authorize(direct.task, 'arm'), /receipt_missing/)
  await direct.legacy({ phase: 'unknown', ...first })
  assert.throws(() => direct.ledger().authorize(direct.task, 'arm'), /review_required/)
  assert.throws(() => direct.ledger().acknowledged(second), /review_required/)
})
