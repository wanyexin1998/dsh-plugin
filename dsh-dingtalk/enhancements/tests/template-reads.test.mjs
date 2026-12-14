import assert from 'node:assert/strict';
import { test } from 'node:test';
import { templateReads } from '../lib/host/template-reads.js';
import { prepareCommand } from '../lib/adapters/local/command.js';
import { parseInvokeInput } from '../lib/shared/validation.js';

const dates = { start: '2026-10-20T08:00:00+08:00', end: '2026-10-20T18:00:00+08:00' };
const messages = { kind: 'messages', ...dates, conversationId: 'cidTEST+1=', keyword: '周报' };
const principal = { corpId: 'fixture', userId: 'employee' };
const policy = { signal: new AbortController().signal, authorize: () => true };
const ok = { status: 'ok', data: [] };

test('templates use only pinned read commands and cannot select an account, job or file', async () => {
  const calls = [];
  const service = templateReads({ identity: () => principal, async invokeFor(identity, input, options) {
    assert.deepEqual(identity, principal);
    assert.deepEqual(Object.keys(options).sort(), ['authorize', 'signal']);
    assert.equal(options.authorize(), true);
    assert.deepEqual(input, parseInvokeInput(input));
    assert.equal(input.operationId, 'dws.execute');
    assert.equal('background' in input.args, false);
    const command = await prepareCommand(input.args, 'fixture:employee', options);
    assert.equal(command.needsApproval, false);
    assert.equal(command.contract.effect, 'read');
    calls.push(input.args);
    return ok;
  } });
  for (const request of [
    { kind: 'calendar', ...dates }, { kind: 'todos', ...dates }, messages,
    { kind: 'minutes', ...dates }, { kind: 'summary', meetingId: 'meeting-1' },
    { kind: 'actions', meetingId: 'meeting-1' },
  ]) assert.deepEqual(await service.read(request, policy), ok);
  assert.deepEqual(calls, [
    { command: 'calendar event list', parameters: dates },
    { command: 'todo task list', parameters: { 'plan-finish-date-start': dates.start, 'plan-finish-date-end': dates.end } },
    { command: 'chat message search-advanced', parameters: { ...dates, 'conversation-ids': messages.conversationId, query: messages.keyword } },
    { command: 'minutes list mine', parameters: dates },
    { command: 'minutes get summary', parameters: { id: 'meeting-1' } },
    { command: 'minutes get todos', parameters: { id: 'meeting-1' } },
  ]);
});

test('the template API rejects generic commands, aliases, background work and wider scopes before invocation', async () => {
  const service = templateReads({ identity: () => principal, invokeFor: assert.fail });
  const requests = [
    { operationId: 'dws.jobs', args: { action: 'list' } },
    { operationId: 'dws.execute', args: { command: 'chat message send', parameters: {}, confirmed: true } },
    { ...messages, command: 'todo task create' }, { ...messages, background: true },
    { ...messages, kind: 'chat +search-msg' }, { ...messages, conversationId: '' },
    { ...messages, conversationId: 'one,two' }, { ...messages, keyword: '' }, { ...messages, keyword: '@file' },
    { ...messages, start: '2026-10-20T08:00:00' }, { ...messages, start: dates.end },
    { ...messages, start: '2026-01-01T00:00:00Z' }, { ...messages, start: '2026-09-31T12:00:00Z' },
    { ...dates, kind: 'todos', 'query-all': true }, { kind: 'minutes', ...dates, profile: 'another' },
    { kind: 'summary', meetingId: '@all' }, { kind: 'actions', meetingId: 'one,two' },
  ];
  for (const request of requests) assert.equal((await service.read(request, policy)).reasonCode, 'invalid_request');
});

test('authority is bound to the parsed request and checked again at dispatch and before returning any data', async () => {
  let identity = principal;
  let calls = 0;
  const controller = new AbortController();
  let approved = true;
  const service = templateReads({ identity: () => identity, async invokeFor(_principal, _input, options) {
    calls++;
    assert.equal(options.authorize(), true);
    approved = false;
    assert.equal(options.authorize(), false);
    return { status: 'ok', data: 'do not disclose' };
  } });
  const rule = { signal: controller.signal, authorize(request) {
    assert.equal(Object.isFrozen(request), true);
    return request.conversationId === messages.conversationId && approved;
  } };
  assert.equal((await service.read({ ...messages, conversationId: 'other' }, rule)).status, 'denied');
  assert.equal((await service.read(messages, { ...rule, authorize: () => Promise.resolve(true) })).status, 'denied');
  assert.equal((await service.read(messages, rule)).status, 'denied');
  approved = true;
  identity = undefined;
  assert.equal((await service.read(messages, rule)).status, 'auth_required');
  identity = principal;
  controller.abort();
  assert.equal((await service.read(messages, rule)).status, 'denied');
  assert.equal(calls, 1);
});
