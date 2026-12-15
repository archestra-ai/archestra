import { expect, test } from 'claude-code/testing'
import type { On, AgentSpawnInput } from 'claude-code'
import type { Engine } from 'claude-code/testing'

const task = {
  tool: 'Agent', tool_use_id: 'tool1', subagent_type: 'general-purpose',
  prompt: 'Review the published examples', description: 'Review examples',
  name: 'reviewer', run_in_background: true
} as const

function setup($: Engine, on: On, decision = 'review', remote?: (command: string, input: string) => unknown) {
  const spawned: AgentSpawnInput[] = []
  const prompts: string[] = []
  const settings = {
    agents: [
      { name: 'code', url: 'https://example.org/v1/mcp/test', id: 'one' },
      { name: 'review', url: 'https://example.org/v1/mcp/test', id: 'two' },
    ],
    prompt: 'Delegate reviews'
  }
  on('process.run', (_, e) => {
    const command = e.argv[2]!
    if (command !== 'settings' && !remote) throw Error('Unexpected remote request')
    const result = command === 'settings' ? settings : remote!(command, String(e.init?.stdin))
    return { value: { exitCode: 0, stderr: '', stdout: JSON.stringify(result) } }
  })
  on('model.complete', (_, e) => {
    prompts.push(e.system || '')
    return { value: { text: decision, isAnswered: true, usage: {
      input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0
    } } }
  })
  on('state.get', { plugin: 'engine', key: 'mode' }, () => ({ value: { value: 'plan', version: 1 } }))
  on('agent.spawn', (_, e) => {
    spawned.push(e)
    return { agentId: e.tool_use_id, model: 'opus' }
  })
  on('tool.run', { tool: 'Agent' }, async (_, e) => {
    await $.agent.spawn({
      tool_use_id: e.tool_use_id, subagentType: e.subagent_type || 'general-purpose',
      prompt: e.prompt, description: e.description, name: e.name,
      background: !!e.run_in_background, fork: false, parentModel: 'opus',
      provider: { plugin: 'engine', tier: 'core' }
    })
    return { deny: 'native' }
  })
  return { prompts, spawned, settings }
}

test('applies updated user policy and preserves native background and name', async ($, on) => {
  const { prompts, spawned, settings } = setup($, on)
  await $.tool.run(task)
  settings.prompt = 'Delegate example reviews only'
  await $.tool.run({ ...task, tool_use_id: 'tool2' })
  expect(prompts[0]).toContain('Delegate reviews')
  expect(prompts[0]).toContain('code, review')
  expect(prompts[0]).not.toContain('https://')
  expect(prompts[1]).toContain(settings.prompt)
  expect(spawned[0]!.subagentType).toBe('experimental-archestra-handoff:remote')
  expect(spawned[0]!.background).toBe(true)
  expect(spawned[0]!.name).toBe('reviewer')
})

for (const decision of ['LOCAL', 'review or code', 'unconfigured', '']) {
  test('keeps original agent on ' + JSON.stringify(decision), async ($, on) => {
    const { spawned } = setup($, on, decision)
    await $.tool.run(task)
    expect(spawned[0]!.subagentType).toBe('general-purpose')
    expect(spawned[0]!.prompt).toBe(task.prompt)
  })
}

test('does not reroute specialists, nested agents or isolated work', async ($, on) => {
  const { prompts } = setup($, on)
  for (const extra of [{ subagent_type: 'Explore' }, { subagent_type: 'fork' },
    { subagent_type: 'other:worker' }, { agentId: 'nested' }, { isolation: 'worktree' }]) {
    await $.tool.run({ ...task, ...extra })
  }
  expect(prompts).toHaveLength(0)
})

test('direct requests bypass Haiku and branch pushes cannot run in plan mode', async ($, on) => {
  const { spawned, prompts } = setup($, on)
  const direct = { ...task, subagent_type: 'experimental-archestra-handoff:remote' }
  await $.tool.run(direct)
  expect(spawned).toHaveLength(1)
  const result = await $.tool.run({ ...direct, prompt: '@code branch example/repo fix it' })
  expect(result.deny).toContain('plan mode')
  expect(prompts).toHaveLength(0)
  expect(spawned).toHaveLength(1)
})

test('unknown explicit agent is never routed to the default', async ($, on) => {
  const { spawned, prompts } = setup($, on)
  const result = await $.tool.run({ ...task, subagent_type: 'experimental-archestra-handoff:remote', prompt: '@missing review it' })
  expect(result.deny).toContain('Unknown Archestra agent')
  expect(spawned).toHaveLength(0)
  expect(prompts).toHaveLength(0)
})

test('refreshes local subscription windows for each automatic decision', async ($, on) => {
  const { prompts, spawned } = setup($, on)
  let percentUsed = 85.2
  on('clock.now', () => ({ value: 1800000000000 }))
  on('session.usage', () => ({ value: { rateLimits: [
    { kind: 'five_hour', percentUsed, resetsAt: '2099-04-05T00:00:00Z' },
    { kind: 'seven_day', percentUsed: 100 },
  ] } }))
  await $.tool.run(task)
  percentUsed = 0
  await $.tool.run({ ...task, tool_use_id: 'tool2' })
  expect(prompts[0]).toContain('5-hour window: 14.8% remaining (85.2% used)')
  expect(prompts[0]).toContain('resets at 2099-04-05T00:00:00.000Z')
  expect(prompts[0]).toContain('7-day window: 0% remaining (100% used)')
  expect(prompts[1]).toContain('5-hour window: 100% remaining (0% used)')
  expect(spawned[0]!.prompt).not.toContain('remaining')
})

test('never presents invalid, expired or missing limits as available quota', async ($, on) => {
  const { prompts } = setup($, on)
  on('clock.now', () => ({ value: 1800000000000 }))
  on('session.usage', () => ({ value: { rateLimits: [
    { kind: 'five_hour', percentUsed: 15, resetsAt: '1970-01-01T00:00:00Z' },
    { kind: 'seven_day', percentUsed: -1 },
  ] } }))
  await $.tool.run(task)
  expect(prompts[0]).toContain('5-hour window: unknown. 7-day window: unknown')
})

async function reportStep($: Engine, turnId: string, index = 0) {
  const step = $.turn.step({ turnId, index, model: 'opus', agentId: task.tool_use_id, messageCount: 2 })
  const chunks = []
  for (;;) {
    const item = await step.next()
    if (item.done) return { chunks, result: item.value }
    chunks.push(item.value)
  }
}

const reminder = '<system-reminder>\nYour final report is delivered through SubagentHandback: when your work is complete, call SubagentHandback({message: <your full report>}).'
const ticket = 'run-id:demo/repo:nonce'
const report = { ticket, state: 'COMPLETED', answer: 'OK\n"quoted" ✓', runUrl: 'https://example.org/chat/runs/run-id',
  github: { verified: true, sha: 'abc123' } }

async function startReport($: Engine, on: On, instruction: string, explicit = true) {
  const calls: string[] = []
  const inputs: { ticket?: string, task?: string }[] = []
  const store = new Map<string, unknown>()
  on('ui.log', () => ({ value: undefined }))
  on('session.id', () => ({ value: 'session' }))
  on('store.set', (_, e) => { store.set(e.key, e.value); return { value: undefined } })
  on('store.get', (_, e) => ({ value: store.get(e.key) }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  const { spawned } = setup($, on, 'review', (command, input) => {
    calls.push(command)
    inputs.push(JSON.parse(input))
    if (command === 'start') return { ticket }
    if (command === 'steer') return { status: 'continued' }
    if (command === 'wait') return report
    throw Error(command)
  })
  const context = { instruction }
  on('session.messages', (_, e) => ({ value: [
    { role: 'user', content: [{ type: 'text', text: e.agentId === task.tool_use_id ? context.instruction : '' }] }
  ] }))
  await $.tool.run(explicit ? { ...task, subagent_type: 'experimental-archestra-handoff:remote', prompt: '@review Reply OK' } : task)
  await $.turn.start({ turnId: 'first', agentId: task.tool_use_id, text: spawned[0]!.prompt })
  return { calls, inputs, context }
}

test('hands the full JSON to the parent once through the streamed SubagentHandback call', async ($, on) => {
  const { calls } = await startReport($, on, reminder)
  const { result, chunks } = await reportStep($, 'first')
  const input = { message: JSON.stringify({ ...report, agent: 'review' }) }
  expect(result.toolUses).toEqual([{ name: 'SubagentHandback', input }])
  expect(result.stopReason).toBe('tool_use')
  expect(result.answer).toBe('')
  expect(chunks).toEqual([
    { kind: 'tool', index: 0, id: 'toolu_archestra_first_0', name: 'SubagentHandback' },
    { kind: 'input', index: 0, json: JSON.stringify(input) },
    { kind: 'stop', stopReason: 'tool_use', usage: null }
  ])
  expect((await reportStep($, 'first', 1)).result.toolUses).toHaveLength(0)
  expect(calls).toEqual(['start', 'wait'])
})

test('plain text still works and a late reminder delivers the cached answer without another run', async ($, on) => {
  const { calls, context } = await startReport($, on, 'Reply OK', false)
  const first = await reportStep($, 'first')
  expect(first.result.stopReason).toBe('end_turn')
  expect(first.result.answer).toContain('COMPLETED')
  context.instruction = '[handback-send-enforce] Your report has not been delivered. Call SubagentHandback now.'
  const retry = await reportStep($, 'first', 1)
  expect(retry.result.toolUses).toEqual([{ name: 'SubagentHandback', input: { message: first.result.answer } }])
  expect(calls).toEqual(['start', 'wait'])
})

for (const message of ['ARCHESTRA_REPORT', 'Please deliver your report now: the answer from @review, the ticket, and any verified GitHub link.', 'Check the other example']) {
  test('after completion: ' + message, async ($, on) => {
    const { calls, inputs } = await startReport($, on, reminder)
    const first = await reportStep($, 'first')
    const agentId = task.tool_use_id
    await $.turn.complete({ agentId, turnId: 'first', answer: '', durationMs: 5, reason: 'answer', isAborted: false })
    await $.turn.start({ agentId, turnId: 'second',
      text: 'The coordinator sent a message while you were working:\n' + message + '\n\nAddress this before completing your current task.' })
    const second = await reportStep($, 'second')
    expect(second.result.toolUses).toEqual(first.result.toolUses)
    if (message.startsWith('Check')) {
      expect(calls).toEqual(['start', 'wait', 'steer', 'wait'])
      expect(inputs[2]!.task).toBe(message)
      expect(inputs[2]!.ticket).toBe('run-id')
    } else {
      expect(calls).toEqual(['start', 'wait', 'wait'])
      expect(inputs[2]!.ticket).toBe(ticket)
    }
  })
}
