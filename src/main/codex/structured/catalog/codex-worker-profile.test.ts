import { expect, it, vi } from 'vitest'
import { tmpdir } from 'node:os'
import type {
  CodexAppServerConnection,
  CodexAppServerConnectionHandlers
} from '../../app-server/codex-app-server-connection-types'
import { CodexStructuredSessionAdapter } from '../session-lifecycle/codex-structured-session-adapter'
import type { WorkerProfile } from '../../../../shared/orchestration/workers/worker-profile'

const PROFILE: WorkerProfile = {
  model: 'gpt-5.6-sol',
  effort: 'xhigh',
  config: { 'service-tier': 'priority' }
}
const TASK = 'profile fixture assignment'
const NOW = 1_800_000_000_000
const THREAD = 'fixture-thread'

it.each(['confirmed', 'missing', 'generation'] as const)(
  'opens the exact Codex thread before sending any task (%s)',
  async (verdict) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW)
    const frames: { method: string; params?: Record<string, unknown> }[] = []
    let handlers: CodexAppServerConnectionHandlers | undefined
    const connection: CodexAppServerConnection = {
      pid: 4242,
      closed: false,
      notify: () => {},
      respond: () => {},
      respondWithError: () => {},
      close: async () => true,
      request: async (method, params, options) => {
        frames.push({ method, params })
        switch (method) {
          case 'thread/start': {
            const opened = {
              thread: { id: THREAD },
              model: 'gpt-5.6-sol',
              reasoningEffort: 'xhigh',
              serviceTier: 'priority'
            }
            options?.onReply?.(opened)
            if (verdict === 'missing') {
              handlers?.onNotification?.('thread/settings/updated', {
                threadId: THREAD,
                threadSettings: { model: 'gpt-5.6-sol', serviceTier: 'priority' }
              })
            }
            return opened
          }
          case 'model/list':
            return {
              data: [
                {
                  model: 'gpt-5.6-sol',
                  displayName: 'GPT-5.6 Sol',
                  supportedReasoningEfforts: [{ reasoningEffort: 'xhigh' }],
                  serviceTiers: [{ id: 'priority', name: 'Priority' }]
                }
              ],
              nextCursor: null
            }
          case 'turn/start':
            return { turn: { id: 'first-turn' } }
          case 'skills/list':
            return { data: [] }
          default:
            return {}
        }
      }
    }
    const adapter = new CodexStructuredSessionAdapter({
      resolveLaunch: async () => ({
        command: 'fake-codex',
        args: [],
        cwd: tmpdir(),
        codexHome: null,
        resumeThreadId: null
      }),
      openConnection: async (_launch, callbacks) => {
        handlers = callbacks
        await handlers?.onSpawned?.(4242)
        return connection
      },
      readProcessStartTime: async () => 123
    })
    try {
      const sessionId = 'orca-profile-fixture'
      const fence = 2
      const acquired = await adapter.acquire({
        identity: {
          sessionId,
          agent: 'codex',
          hostId: 'local',
          workspaceId: 'workspace-1',
          providerHandle: null
        },
        fence,
        spawnToken: 'fixture',
        workerProfile: PROFILE
      })
      const generation = acquired.acquisitionGeneration!
      await adapter.open({
        sessionId,
        fence,
        acquisitionGeneration: generation,
        signal: new AbortController().signal
      })
      const verification = adapter.prepareWorkerProfile({
        sessionId,
        generation,
        fence,
        profile: PROFILE,
        deadline: NOW + 5_000
      })
      expect(frames).toContainEqual(
        expect.objectContaining({
          method: 'thread/start',
          params: expect.objectContaining({
            model: 'gpt-5.6-sol',
            config: { model_reasoning_effort: 'xhigh' },
            serviceTier: 'priority'
          })
        })
      )
      if (verdict === 'missing') {
        await expect(verification).rejects.toThrow('Codex reported effort as unavailable')
      } else {
        const proof = await verification
        expect(proof.profile).toEqual(PROFILE)
        proof.assertCurrent()
      }
      const dispatch = adapter.dispatch({
        sessionId,
        fence,
        clientMessageId: 'fixture-input',
        requestedAt: NOW,
        body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: TASK }] },
        executionOptions: {
          model: PROFILE.model,
          effort: PROFILE.effort,
          verifiedWorkerProfile: verdict === 'generation' ? 'another-generation' : generation
        }
      })
      await (verdict === 'confirmed'
        ? expect(dispatch).resolves.toMatchObject({ state: 'admitted' })
        : expect(dispatch).rejects.toThrow('verified provider session is unavailable'))
      const prompts = frames.filter(
        ({ method }) => method === 'turn/start' || method === 'turn/steer'
      )
      expect(prompts).toHaveLength(verdict === 'confirmed' ? 1 : 0)
      if (verdict === 'confirmed') {
        expect(prompts[0]?.params).toMatchObject({
          threadId: THREAD,
          model: 'gpt-5.6-sol',
          effort: 'xhigh',
          serviceTier: 'priority',
          input: [{ type: 'text', text: TASK }]
        })
      }
      expect(
        frames.filter((frame) => !prompts.includes(frame)).map((frame) => JSON.stringify(frame))
      ).not.toContainEqual(expect.stringContaining(TASK))
    } finally {
      await adapter.closeAll()
      clock.mockRestore()
    }
  }
)
