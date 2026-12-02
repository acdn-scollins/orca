import { expect, it } from 'vitest'
import type { ExternalAutomationManager } from '../../../shared/automations/external/external-automation'
import { ExternalAutomationManagerCache } from './external-automation-manager-cache'
import { ExternalAutomationProbeScheduler } from './external-automation-probe-scheduler'

const key = { ownerKey: 'desktop:self', provider: 'openclaw' }

function manager(label: string): ExternalAutomationManager {
  return {
    id: 'openclaw:local',
    provider: 'openclaw',
    label,
    targetLabel: 'This computer',
    target: { type: 'local' },
    status: 'available',
    error: null,
    canManage: true,
    jobs: []
  }
}

function setup() {
  const cache = new ExternalAutomationManagerCache()
  const scheduler = new ExternalAutomationProbeScheduler()
  const read = (run: () => Promise<ExternalAutomationManager>, refresh = false) =>
    cache.resolve(
      key,
      (generation, epoch) =>
        scheduler.schedule({ key: `${generation}#${epoch}`, scopeKey: key.ownerKey, run }),
      { refresh }
    )
  return { cache, read }
}

it('keeps a probe that starts before owner invalidation from answering later reads', async () => {
  const { cache, read } = setup()
  const stale = Promise.withResolvers<ExternalAutomationManager>()
  const before = read(() => stale.promise)
  cache.invalidateOwner(key.ownerKey)
  expect((await read(async () => manager('after action'))).manager?.label).toBe('after action')
  stale.resolve(manager('before action'))
  await before
  expect(cache.read(key)?.manager?.label).toBe('after action')
})

it('joins the current refresh instead of a stale probe and releases the refresh epoch after both finish', async () => {
  const { cache, read } = setup()
  const stale = Promise.withResolvers<ExternalAutomationManager>()
  const fresh = Promise.withResolvers<ExternalAutomationManager>()
  const before = read(() => stale.promise)
  const refresh = read(() => fresh.promise, true)
  const during = read(async () => manager('separate probe'))
  fresh.resolve(manager('after retry'))
  expect((await refresh).manager?.label).toBe('after retry')
  expect((await during).manager?.label).toBe('after retry')
  expect(cache.trackedRefreshEpochs).toBe(1)
  stale.resolve(manager('before retry'))
  await before
  expect(cache.trackedRefreshEpochs).toBe(0)
  expect(cache.read(key)?.manager?.label).toBe('after retry')
})

it('keeps the newest refresh when an earlier overlapping refresh ends later', async () => {
  const { cache, read } = setup()
  const stale = Promise.withResolvers<ExternalAutomationManager>()
  const before = read(() => stale.promise, true)
  expect((await read(async () => manager('second refresh'), true)).manager?.label).toBe(
    'second refresh'
  )
  stale.resolve(manager('first refresh'))
  await before
  expect(cache.read(key)?.manager?.label).toBe('second refresh')
})
