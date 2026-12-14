import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { NativeSchedules } from '../lib/native-schedules.js'

async function setup(t) {
  const state = await realpath(await mkdtemp(join(tmpdir(), 'native-schedule-test-')))
  t.after(() => rm(state, { force: true, recursive: true }))
  const id = randomUUID()
  const agent = { id }
  const sent = []
  let route = 'original-dm'
  let authority = {
    identity: { corpId: 'corp', userId: 'employee' },
    profile: 'profile',
    bindingId: 'device',
    signal: new AbortController().signal,
  }
  let query
  let adapter
  const manager = () => {
    const instance = new NativeSchedules({
      state,
      authority: () => authority,
      tracksSession: (session) => session === id,
      ownsSession: (session, origin) => session === id && origin.conversation === route,
      allowsAgent: (subject) => subject === agent,
      restore: async () => agent,
      query: (name, authorized) => (name === 'mcp__doris__exec_query' ? authorized : undefined),
      configure: (_agent, grant) => {
        query = grant
      },
      send: async (binding, text) => {
        sent.push({ binding, text })
        return { status: 'accepted', processQueryKey: 'local-receipt' }
      },
      log: () => {},
    })
    instance.install({
      refreshDeliveryProviders() {},
      registerDeliveryProvider: (name, handlers) => {
        adapter = { ...handlers, name }
        return () => {}
      },
    })
    return instance
  }
  const create = (instance) => {
    const input = { id: randomUUID(), source: { kind: 'user' } }
    instance.inboundMessage(agent, input.id, route, state, authority, '每天早上九点查订单')
    assert.equal(adapter.select(agent), undefined)
    instance.claim(agent, input, 1)
    assert.equal(instance.creationTiming(agent), 'either')
    const request = {
      title: '订单',
      prompt: '查订单',
      timing: { kind: 'rrule', rrule: 'DTSTART;TZID=Asia/Shanghai:20991231T120000\nRRULE:FREQ=DAILY' },
      target: { kind: 'session', sessionId: id },
    }
    const task = {
      target: request.target,
      status: 'active',
      record: { id: 'schedule-' + randomUUID(), ...request.timing, scheduledAt: first },
      managed: { provider: adapter.name, ...adapter.select(agent, request) },
    }
    instance.event(id, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    assert.equal(instance.creationTiming(agent), undefined)
    return task
  }
  return {
    state,
    sent,
    manager,
    create,
    agent,
    adapter: () => adapter,
    query: () => query,
    authority: () => authority,
    changeRoute: () => {
      route = 'other-chat'
    },
    changeAuthority: () => {
      authority = { ...authority, bindingId: 'other-device' }
    },
  }
}

const first = '2099-12-31T04:00:00.000Z'
const claim = async (fixture, manager, task, turn) => {
  const adapter = fixture.adapter()
  const input = { id: randomUUID(), source: { kind: 'schedule', managedProvider: adapter.name } }
  const agent = await adapter.resolve(task)
  adapter.track(agent, task, { scheduledAt: first }, input)
  manager.claim(agent, input, turn)
  return { input, agent }
}

test('a private native task survives restart and sends only the report from its own turn', async (t) => {
  const f = await setup(t)
  const task = f.create(f.manager())
  const restarted = f.manager()
  const { input, agent } = await claim(f, restarted, task, 2)
  assert.equal(restarted.rendersSeparately(agent.id), true)
  assert.equal(f.adapter().accepts(agent, input), true)
  assert.equal(f.query()('mcp__doris__exec_query'), f.authority())
  assert.equal(f.query()('mcp__doris__write'), undefined)
  const source = join(f.state, 'orders.txt')
  await writeFile(source, 'latest orders: 12')
  const latest = await readFile(source, 'utf8')
  const report = '今日经营日报\n' + latest
  await writeFile(join(f.state, 'report.txt'), report)
  restarted.event(agent.id, {
    type: 'assistant/message',
    data: { turn: 2, message: { content: [{ type: 'text', text: 'preliminary' }, { type: 'tool-call' }] } },
  })
  restarted.event(agent.id, {
    type: 'assistant/message',
    data: { turn: 1, message: { content: [{ type: 'text', text: 'unrelated earlier response' }] } },
  })
  restarted.event(agent.id, {
    type: 'assistant/message',
    data: { turn: 2, message: { content: [{ type: 'text', text: report }] } },
  })
  assert.equal(restarted.event(agent.id, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } }), true)
  await restarted.drain()
  assert.deepEqual(f.sent, [{ binding: f.authority(), text: '定时任务结果\n' + report }])
  const replay = f.manager()
  await assert.rejects(claim(f, replay, task, 3), /scheduled_duplicate/)
  assert.equal(f.sent.length, 1)
})

test('a claim refused before Host admission grants no tools, sends no failure notice and remains reviewable', async (t) => {
  const f = await setup(t)
  const manager = f.manager()
  const task = f.create(manager)
  const { agent } = await claim(f, manager, task, 2)
  assert.equal(f.query()('mcp__doris__exec_query'), undefined)
  manager.event(agent.id, { type: 'turn/end', data: { turn: 2, reason: { kind: 'cancelled' } } })
  await manager.drain()
  assert.equal(f.sent.length, 0)
  assert.equal(f.adapter().status(task), 'review')
  assert.throws(() => f.adapter().authorize(task, 'dispatch'), /scheduled_receipt_review_required/)
})

test('a delivered failure notice is distinct from model completion and is not sent twice', async (t) => {
  const f = await setup(t)
  const manager = f.manager()
  const task = f.create(manager)
  const { agent, input } = await claim(f, manager, task, 2)
  const adapter = f.adapter()
  assert.equal(adapter.accepts(agent, input), true)
  for (const action of ['arm', 'manual', 'archive', 'cleanup', 'delete', 'edit'])
    assert.throws(() => adapter.authorize(task, action), /scheduled_receipt_review_required/)
  manager.event(agent.id, { type: 'turn/end', data: { turn: 2, reason: { kind: 'cancelled' } } })
  await manager.drain()
  const dir = join(f.state, 'schedule-receipts', 'dingtalk-native', task.record.id)
  const [file] = (await readdir(dir)).filter((name) => name !== 'latest.json')
  const run = JSON.parse(await readFile(join(dir, file), 'utf8'))
  assert.equal(run.business, 'failed')
  assert.deepEqual(run.channel, { status: 'accepted', processQueryKey: 'local-receipt' })
  assert.equal(f.sent.length, 1)
  const restarted = f.manager()
  await assert.rejects(claim(f, restarted, task, 3), /scheduled_duplicate/)
  assert.equal(f.sent.length, 1)
})

test('the same private transport message retains one request identity, despite a new inbox id', async (t) => {
  const f = await setup(t)
  const manager = f.manager(),
    { agent } = f,
    adapter = f.adapter()
  const request = {
    title: '提醒',
    prompt: '查订单',
    target: { kind: 'session', sessionId: agent.id },
    timing: { kind: 'rrule', rrule: 'DTSTART;TZID=Asia/Shanghai:20991231T120000\nRRULE:FREQ=DAILY;COUNT=1' },
  }
  const selected = []
  for (let number = 1; number <= 2; number++) {
    const input = { id: randomUUID(), source: { kind: 'user' } }
    manager.inboundMessage(agent, input.id, 'original-dm', f.state, f.authority(), '三分钟后只提醒一次', 'delivery-a')
    manager.claim(agent, input, number)
    assert.throws(
      () => adapter.select(agent, { ...request, target: { kind: 'new' } }),
      /im_schedule_original_session_required/,
    )
    assert.throws(
      () =>
        adapter.select(agent, {
          ...request,
          timing: { ...request.timing, rrule: request.timing.rrule.replace('COUNT=1', 'COUNT=2') },
        }),
      /im_schedule_once_required/,
    )
    const choice = adapter.select(agent, request)
    assert.equal(choice.once, true)
    selected.push(choice.requestId)
    manager.event(agent.id, { type: 'turn/end', data: { turn: number, reason: { kind: 'completed' } } })
  }
  assert.equal(selected[0], selected[1])
})

test('mixed input, a different original chat, and a rebound device cannot inherit delivery', async (t) => {
  const f = await setup(t)
  const manager = f.manager()
  const task = f.create(manager)
  const { input, agent } = await claim(f, manager, task, 2)
  assert.equal(f.adapter().accepts({ ...agent }, input), false)
  manager.claim(agent, { id: randomUUID(), source: { kind: 'user' } }, 2)
  assert.equal(f.adapter().accepts(agent, input), false)
  manager.event(agent.id, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  await manager.drain()
  assert.equal(f.sent.length, 0)
  f.changeRoute()
  await assert.rejects(f.adapter().resolve(task), /scheduled_origin_changed/)

  const bound = f.create(manager)
  const running = await claim(f, manager, bound, 3)
  f.changeAuthority()
  assert.equal(f.adapter().accepts(agent, running.input), false)
  assert.equal(f.query()('mcp__doris__exec_query'), undefined)
  manager.event(agent.id, { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } })
  await manager.drain()
  assert.equal(f.sent.length, 0)
})

test('timing comes from the verified input and ignores quotes and per-run wording', async (t) => {
  const f = await setup(t)
  const manager = f.manager()
  const inputs = [
    ['创建成功后 3 分钟触发一次。到点只提醒我「请每天核对订单」', 'once'],
    ['7 分钟后执行一次，到点查最新订单生成报告', 'once'],
    ['三分钟后提醒我看订单', 'once'],
    ['每隔 3 分钟检查一次订单', 'either'],
    ['每两天检查一次订单', 'either'],
    ['每分钟运行一次', 'either'],
    ['每天早上 9 点查账，每次只发送一次', 'either'],
    ['把「只执行一次」写进报告', undefined],
    ['不要创建每天提醒的任务', undefined],
    ['三分钟后只提醒一次，不要每天提醒', 'once'],
    ['每天统计订单，这次只执行一次', 'once'],
  ]
  for (const [index, [text, timing]] of inputs.entries()) {
    const input = { id: randomUUID(), source: { kind: 'user' } }
    const { agent } = f
    const turn = index + 1
    manager.inboundMessage(agent, input.id, 'original-dm', f.state, f.authority(), text)
    assert.equal(manager.creationTiming(agent), undefined)
    manager.claim(agent, input, turn)
    assert.equal(manager.creationTiming(agent), timing, text)
    manager.event(agent.id, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
    assert.equal(manager.creationTiming(agent), undefined)
  }
})
