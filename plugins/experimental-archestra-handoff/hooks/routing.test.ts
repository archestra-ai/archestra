import { expect, test } from 'claude-code/testing'
import type { On, AgentSpawnInput } from 'claude-code'
import type { Engine } from 'claude-code/testing'

const task = {
  tool: 'Agent', tool_use_id: 'tool1', subagent_type: 'general-purpose',
  prompt: 'Review the published examples', description: 'Review examples',
  name: 'reviewer', run_in_background: true
} as const

function setup($: Engine, on: On, decision = 'review') {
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
    if (e.argv[2] !== 'settings') throw Error('Unexpected remote request')
    return { value: { exitCode: 0, stderr: '', stdout: JSON.stringify(settings) } }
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
