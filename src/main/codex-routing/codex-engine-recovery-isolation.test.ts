import type { ServerResponse } from 'node:http'
import { afterEach, expect, it, vi } from 'vitest'
import { engineHostFixture } from './codex-engine-host-fixture'
import { CodexEngineRequestRecovery } from './codex-engine-request-recovery'

const fixtures: ReturnType<typeof engineHostFixture>[] = []
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    await fixture.cleanup()
  }
})
function deferred() {
  let resolve = () => {}
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
function post(launch: { baseUrl: string; apiKey: string }, input: string, signal?: AbortSignal) {
  return fetch(`${launch.baseUrl}/responses`, {
    method: 'POST',
    signal,
    headers: {
      authorization: `Bearer ${launch.apiKey}`,
      'content-type': 'application/json',
      'x-codex-turn-metadata': JSON.stringify({ thread_id: input, turn_id: 'retained' })
    },
    body: JSON.stringify({ model: 'synthetic', stream: true, input })
  })
}
function complete(response: ServerResponse) {
  response.writeHead(200, {
    'content-type': 'text/event-stream',
    trailer: 'x-orca-provider-terminal-v1'
  })
  response.addTrailers({ 'x-orca-provider-terminal-v1': '1' })
  response.end('event: response.completed\ndata: {"type":"response.completed"}\n\n')
}
function recovery(fixture: ReturnType<typeof engineHostFixture>) {
  const value = Reflect.get(fixture.host, 'requestRecovery')
  if (!(value instanceof CodexEngineRequestRecovery)) {
    throw new Error('Synthetic recovery is unavailable')
  }
  return value
}

it('retains accepted A exactly once while B and 32 independent chats progress, cancelling two queued retries', async () => {
  const healthySeen = deferred(),
    healthyDone = deferred()
  const forwarded: { input: string; model: unknown; metadata: unknown }[] = []
  const fixture = engineHostFixture(2000, {
    replay: true,
    respond: async (request, response, payload) => {
      if (
        !payload ||
        typeof payload !== 'object' ||
        !('input' in payload) ||
        typeof payload.input !== 'string' ||
        !('model' in payload)
      ) {
        throw new Error('Missing synthetic history')
      }
      forwarded.push({
        input: payload.input,
        model: payload.model,
        metadata: request.headers['x-codex-turn-metadata']
      })
      if (payload.input === 'accepted-A-with-history') {
        response.writeHead(502, { 'content-type': 'application/json' })
        response.end('{"error":"ambiguous synthetic provider acceptance"}')
      } else if (payload.input === 'healthy-B') {
        healthySeen.resolve()
        await healthyDone.promise
        complete(response)
      } else {
        complete(response)
      }
      return true
    }
  })
  fixtures.push(fixture)
  for (const member of fixture.state.policy?.members ?? []) {
    member.maxConcurrent = 64
  }
  const first = await fixture.launch('A'),
    second = await fixture.launch('B')
  const independent: Awaited<ReturnType<typeof fixture.launch>>[] = []
  for (let i = 0; i < 32; i++) {
    independent.push(await fixture.launch(`C-${i}`))
  }
  const healthy = post(second, 'healthy-B')
  await healthySeen.promise
  const failure = await post(first, 'accepted-A-with-history')
  expect(failure.status).toBe(502)
  await failure.text()
  const controllers = [new AbortController(), new AbortController()]
  const queued = controllers.map((controller) =>
    post(first, 'accepted-A-with-history', controller.signal).catch(() => null)
  )
  try {
    const waiters = Reflect.get(recovery(fixture), 'waiters')
    if (!(waiters instanceof Set)) {
      throw new Error('Missing synthetic recovery waiters')
    }
    await vi.waitFor(() => expect(waiters.size).toBe(2))
    expect(first.readActiveRequests()).toBe(1)
    const responses = await Promise.all(independent.map((launch, i) => post(launch, `C-${i}`)))
    for (const response of responses) {
      expect(response.status).toBe(200)
      await response.text()
    }
    expect(second.readActiveRequests()).toBe(1)
    expect(waiters.size).toBe(2)
    expect(fixture.stats.stopAttempts).toBe(0)
    expect(forwarded.filter((entry) => entry.input === 'accepted-A-with-history')).toHaveLength(1)
    controllers.forEach((controller) => controller.abort())
    expect(await Promise.all(queued)).toEqual([null, null])
    await vi.waitFor(() => expect(waiters.size).toBe(0))
    expect(first.readActiveRequests()).toBe(1)
    healthyDone.resolve()
    const completed = await healthy
    expect(completed.status).toBe(200)
    await completed.text()
    await vi.waitFor(() => expect(recovery(fixture).phase).toBe('ready'))
    expect(first.readActiveRequests()).toBe(0)
    expect(fixture.stats.starts).toBe(2)
    expect(fixture.stats.maximum).toBe(1)
    expect(forwarded).toHaveLength(34)
    expect(forwarded[1]).toMatchObject({
      input: 'accepted-A-with-history',
      metadata: JSON.stringify({ thread_id: 'accepted-A-with-history', turn_id: 'retained' })
    })
    expect(new Set(fixture.stats.bindings.map((binding) => binding.accountId))).toEqual(
      new Set([fixture.a.id])
    )
  } finally {
    controllers.forEach((controller) => controller.abort())
    healthyDone.resolve()
    await Promise.all(queued)
    const response = await healthy
    if (!response.bodyUsed) {
      await response.text()
    }
  }
})

it.each(['unverifiable-stop', 'failed-restart'] as const)(
  'does not forward more work while the writer exit stays unverifiable after %s',
  async (failure) => {
    let forwarded = 0
    const fixture = engineHostFixture(2000, {
      replay: true,
      respond: async (_request, response) => {
        forwarded++
        response.writeHead(502, { 'content-type': 'application/json' })
        response.end('{"error":"ambiguous synthetic provider acceptance"}')
        return true
      }
    })
    fixtures.push(fixture)
    const first = await fixture.launch('A'),
      third = await fixture.launch('C')
    if (failure === 'unverifiable-stop') {
      fixture.stats.stopVerdict = 'unverifiable'
    } else {
      fixture.stats.failAfterSpawn = true
    }
    const response = await post(first, 'accepted-A')
    await response.text()
    await vi.waitFor(() => expect(recovery(fixture).phase).toBe('fenced'))
    fixture.stats.stopVerdict = 'unverifiable'
    const deniedRequests = await Promise.all(
      [first, third].map((launch) => post(launch, 'must-not-forward'))
    )
    for (const denied of deniedRequests) {
      expect(denied.status).toBe(502)
      expect(await denied.text()).toContain('admission/UNCLASSIFIED')
    }
    expect(forwarded).toBe(1)
    expect(first.readActiveRequests()).toBe(failure === 'unverifiable-stop' ? 1 : 0)
    expect(fixture.stats.starts).toBe(failure === 'unverifiable-stop' ? 1 : 2)
    if (failure === 'failed-restart') {
      expect(fixture.stats.stopAttempts).toBe(2)
    }
    expect(fixture.stats.maximum).toBe(1)
  }
)

it('rejects C locally if the restart barrier wins after its readiness await, then accepts an explicit retry', async () => {
  const healthySeen = deferred(),
    healthyDone = deferred(),
    restartReady = deferred()
  let restarting = false
  let prefixes = new Set<string>()
  const forwarded: string[] = []
  const fixture = engineHostFixture(2000, {
    replay: true,
    readPrefixes: async () => {
      if (restarting) {
        await restartReady.promise
      }
      return prefixes
    },
    respond: async (_request, response, payload) => {
      if (
        !payload ||
        typeof payload !== 'object' ||
        !('input' in payload) ||
        typeof payload.input !== 'string'
      ) {
        throw new Error('Missing fixture input')
      }
      forwarded.push(payload.input)
      if (payload.input === 'A') {
        response.writeHead(502)
        response.end('ambiguous synthetic upstream')
      } else if (payload.input === 'B') {
        healthySeen.resolve()
        await healthyDone.promise
        complete(response)
      } else {
        complete(response)
      }
      return true
    }
  })
  fixtures.push(fixture)
  const connections = [
    fixture.host.readConnection(fixture.a.id),
    fixture.host.readConnection(fixture.b.id)
  ]
  prefixes = new Set(connections.flatMap((connection) => (connection ? [connection.prefix] : [])))
  const first = await fixture.launch('A'),
    second = await fixture.launch('B'),
    third = await fixture.launch('C')
  const healthy = post(second, 'B')
  await healthySeen.promise
  const failure = await post(first, 'A')
  await failure.text()
  const recovering = recovery(fixture)
  const wait = recovering.waitForReady.bind(recovering)
  vi.spyOn(recovering, 'waitForReady').mockImplementationOnce(async (signal, token) => {
    await wait(signal, token)
    restarting = true
    healthyDone.resolve()
    await vi.waitFor(() => expect(recovering.phase).toBe('restarting'))
  })
  try {
    const raced = await post(third, 'C')
    expect(raced.status).toBe(502)
    expect(await raced.text()).toContain('admission/UNCLASSIFIED')
    expect(forwarded).toEqual(['B', 'A'])
    expect(third.readActiveRequests()).toBe(0)
    restartReady.resolve()
    await vi.waitFor(() => expect(recovering.phase).toBe('ready'))
    const retry = await post(third, 'C')
    expect(retry.status).toBe(200)
    await retry.text()
    expect(forwarded).toEqual(['B', 'A', 'C'])
    expect(fixture.stats.maximum).toBe(1)
  } finally {
    restartReady.resolve()
    healthyDone.resolve()
    const response = await healthy
    await response.text()
  }
})

it.each(['retained-sessions', 'normal-launch'] as const)(
  'restores a failed runtime via %s',
  async (mode) => {
    const forwarded: string[] = []
    const fixture = engineHostFixture(2000, {
      replay: true,
      respond: async (_request, response, payload) => {
        if (
          !payload ||
          typeof payload !== 'object' ||
          !('input' in payload) ||
          typeof payload.input !== 'string'
        ) {
          throw new Error('Missing fixture input')
        }
        forwarded.push(payload.input)
        if (payload.input === 'accepted-A') {
          response.writeHead(502)
          response.end('ambiguous synthetic provider acceptance')
        } else {
          complete(response)
        }
        return true
      }
    })
    fixtures.push(fixture)
    const first = await fixture.launch('A'),
      third = await fixture.launch('C')
    fixture.stats.failAfterSpawn = true
    const failure = await post(first, 'accepted-A')
    await failure.text()
    await vi.waitFor(() => expect(recovery(fixture).phase).toBe('fenced'))
    expect(recovery(fixture).failureCode).toBe('restart-failed')
    expect(first.readActiveRequests()).toBe(0)
    expect(fixture.stats.starts).toBe(2)
    fixture.stats.failAfterSpawn = false
    const unknown = { ...third, baseUrl: third.baseUrl.replace(third.routingKey, 'a'.repeat(64)) }
    const denied = await post(unknown, 'unknown-session')
    expect(denied.status).toBe(502)
    await denied.text()
    expect(fixture.stats.starts).toBe(2)
    if (mode === 'normal-launch') {
      first.close('exited')
      await fixture.launch('replacement')
      expect(recovery(fixture).phase).toBe('fenced')
    }
    const requests = [post(third, 'retained-C-history')]
    if (mode === 'retained-sessions') {
      requests.push(post(first, 'next-A-turn'))
    }
    for (const continued of await Promise.all(requests)) {
      expect(continued.status).toBe(200)
      await continued.text()
    }
    expect(recovery(fixture).phase).toBe('ready')
    expect(forwarded[0]).toBe('accepted-A')
    expect(forwarded.slice(1).sort()).toEqual(
      mode === 'normal-launch' ? ['retained-C-history'] : ['next-A-turn', 'retained-C-history']
    )
    expect(fixture.stats.starts).toBe(3)
    expect(fixture.stats.maximum).toBe(1)
  }
)
