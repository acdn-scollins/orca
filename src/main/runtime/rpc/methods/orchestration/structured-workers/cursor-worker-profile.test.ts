import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { FakeAcpChild } from '../../../../../acp/process/testing/acp-scripted-connection.test-fixture'
import { AcpScriptedAgent } from '../../../../../acp/process/testing/acp-scripted-agent.test-support'
import { AcpStructuredSessionAdapter } from '../../../../../acp/session/acp-structured-session-adapter'
import { acpStructuredAgentDefinition } from '../../../../../acp/session/acp-structured-agent-definitions'
import { CURSOR_LAUNCH_SPEC } from '../../../../../cursor/cursor-acp-launch-spec'
import { StructuredAgentSessionHost } from '../../../../../native-chat/agent-session-wire/host/structured-agent-session-host'
import { createStructuredAgentSessionLogger } from '../../../../../native-chat/agent-session-wire/host/structured-agent-session-logger'
import {
  HOST_TEST_LOCATION,
  HOST_TEST_NOW
} from '../../../../../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import { StructuredAgentRegistry } from '../../../../../native-chat/agent-session-wire/providers/structured-agent-registry'
import {
  closeTestAgentSessionDatabase,
  openTestAgentSessionDatabase,
  openTestAgentSessionRecordStore
} from '../../../../agent-session/records/agent-session-record-store-test-harness'
import type { OrcaRuntimeService } from '../../../../orca-runtime'
import { OrchestrationDb } from '../../../../orchestration/db/orchestration-db'
import { mintAgentSessionOperationId } from '../../../../orchestration/mailbox/structured-pointer/structured-pointer-operation-id'
import { EXISTING_WORKTREE_SETUP } from '../worker/start/placement/worker-start-agent-placement'
import { deliverAndSettleWorkerStartReadiness } from '../worker/start/readiness/worker-start-readiness-settlement'
import { decideWorkerStartMode } from './orchestration-worker-start-mode'

const PROFILE = { model: 'gemini-4-neon', effort: 'xhigh', context: '300k', mode: 'ask' } as const
const TASK = 'fixture task submitted only after provider verification'
const CONFIG_WRITE = z.object({ sessionId: z.string(), configId: z.string(), value: z.string() })
const NATIVE_SESSION = 'cursor-profile-test'

// oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the fixture supplies the runtime methods used for this launch.
const stubRuntime = (members: Partial<OrcaRuntimeService>) => members as OrcaRuntimeService

it.each([false, true])(
  'sends the first Cursor task only with a verified profile (mismatch %s)',
  async (mismatch) => {
    const root = await mkdtemp(join(tmpdir(), 'orca-cursor-profile-'))
    const db = new OrchestrationDb(':memory:')
    const peer = new AcpScriptedAgent()
    const launch = async () => ({
      spec: CURSOR_LAUNCH_SPEC,
      command: 'fake-cursor',
      prefixArgs: [],
      args: [],
      cwd: root,
      env: {},
      envToDelete: [],
      fullAccess: false,
      resume: null
    })
    const adapter = new AcpStructuredSessionAdapter({
      spec: CURSOR_LAUNCH_SPEC,
      resolveLaunch: launch,
      readLaunch: launch,
      dataDirectory: root,
      connect: (process, options) => new FakeAcpChild(process, options, peer),
      readProcessStartTime: async () => 123,
      onDispatchSettledLate: (settlement) => {
        void host.settleLateDispatch(settlement)
      }
    })
    const host: StructuredAgentSessionHost = new StructuredAgentSessionHost({
      agents: new StructuredAgentRegistry([
        { definition: acpStructuredAgentDefinition(CURSOR_LAUNCH_SPEC), adapter }
      ]),
      adapter,
      logger: createStructuredAgentSessionLogger(),
      store: await openTestAgentSessionRecordStore(root),
      journalDatabase: await openTestAgentSessionDatabase(root),
      claimKeyId: 'fixture-owner',
      mintSpawnToken: () => 'fixture-spawn'
    })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(HOST_TEST_NOW)
    try {
      const configOptions = [
        ['model', 'model', 'default', PROFILE.model],
        ['reasoning_effort', 'thought_level', 'medium', PROFILE.effort],
        ['context', 'context', '1m', PROFILE.context],
        ['mode', 'mode', 'agent', PROFILE.mode]
      ].map(([id, category, currentValue, alternative]) => ({
        id,
        name: id,
        category,
        type: 'select',
        currentValue,
        options: [currentValue, alternative].map((value) => ({ value, name: value }))
      }))
      peer.on('initialize', (frame) => peer.reply(frame, { protocolVersion: 1 }))
      peer.on('session/new', (frame) =>
        peer.reply(frame, {
          sessionId: NATIVE_SESSION,
          configOptions: configOptions.slice(0, 1).concat(configOptions.slice(3))
        })
      )
      peer.on('session/set_config_option', (frame) => {
        const { sessionId, configId, value } = CONFIG_WRITE.parse(frame.params)
        expect(sessionId).toBe(NATIVE_SESSION)
        const option = configOptions.find((entry) => entry.id === configId)!
        option.currentValue = value
        if (mismatch && configId === 'mode') {
          configOptions.find((entry) => entry.id === 'context')!.currentValue = '1m'
        }
        peer.reply(frame, { configOptions })
      })
      peer.on('session/prompt', (frame) => peer.reply(frame, { stopReason: 'end_turn' }))

      const sessionId = randomUUID()
      const created = await host.create(
        { callerKey: 'fixture' },
        {
          envelope: {
            sessionId,
            clientOperationId: mintAgentSessionOperationId(HOST_TEST_NOW),
            expectedRuntimeFence: null,
            payloadFingerprint: 'a'.repeat(64)
          },
          location: HOST_TEST_LOCATION,
          provider: 'cursor',
          agent: 'cursor',
          accountHome: { variable: 'CURSOR_CONFIG_DIR', path: root },
          runtimeKind: 'native'
        }
      )
      expect(created.ok).toBe(true)
      const run = db.createRun({
        objective: TASK,
        coordinatorHandle: 'term_fixture',
        coordinatorPaneKey: null
      })
      const task = db.createTask({ runId: run.id, spec: TASK })
      const { dispatch } = db.createStartingWorkerDispatch({
        creator: { kind: 'system' },
        maxDepth: 1,
        taskId: task.id,
        startOptions: {}
      })
      const timeoutMs = 5_000
      const outcome = deliverAndSettleWorkerStartReadiness({
        runtime: stubRuntime({
          getNestedWorkerMaxDepth: () => 1,
          getTerminalOrchestrationCliCommand: () => 'orca',
          reportUnconfirmedWorkerStart: async () => {}
        }),
        db,
        run,
        task,
        structuredSession: {
          host,
          // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: this boundary needs only the session ID from placement.
          identity: { sessionId } as NonNullable<
            Parameters<typeof deliverAndSettleWorkerStartReadiness>[0]['structuredSession']
          >['identity'],
          fence: created.ok ? created.value.fence : 0
        },
        terminalHandle: 'worker_fixture',
        dispatchId: dispatch.id,
        dispatchDepth: 0,
        coordinatorHandle: '',
        devMode: undefined,
        requestId: dispatch.id,
        agent: 'cursor',
        launchedAgent: 'cursor',
        setupReceipt: EXISTING_WORKTREE_SETUP,
        launchReceipt: { requested: { agent: 'cursor', ...PROFILE }, effective: null },
        cursorProfile: PROFILE,
        mode: decideWorkerStartMode({
          params: { agent: 'cursor' },
          settings: null,
          requireStructured: true
        }),
        timeoutMs,
        readinessDeadline: HOST_TEST_NOW + timeoutMs,
        effects: [],
        terminalRevealWarning: undefined,
        onStage: () => {}
      })
      if (mismatch) {
        await expect(outcome).rejects.toThrow('Cursor reported context "1m" instead of "300k"')
        const history = await host.history({ sessionId, direction: 'tail' })
        expect(history.ok && (history.page.submissions ?? [])).toEqual([])
      } else {
        await expect(outcome).resolves.toMatchObject({
          state: 'ready',
          launch: {
            effective: {
              agent: 'cursor',
              model: 'gemini-4-neon',
              effort: 'xhigh',
              context: '300k',
              mode: 'ask'
            }
          }
        })
      }
      const prompts = peer.frames.filter((frame) => frame.method === 'session/prompt')
      expect(prompts).toHaveLength(mismatch ? 0 : 1)
      if (!mismatch) {
        expect(prompts[0]?.params).toMatchObject({ sessionId: NATIVE_SESSION })
        expect(JSON.stringify(prompts[0]?.params)).toContain(TASK)
      }
      expect(
        peer.frames
          .filter((frame) => frame.method !== 'session/prompt')
          .map((frame) => JSON.stringify(frame))
      ).not.toContainEqual(expect.stringContaining(TASK))
    } finally {
      clock.mockRestore()
      await host.flushAllStreamedEvents()
      await adapter.closeAll()
      peer.close()
      db.close()
      await closeTestAgentSessionDatabase(root)
      await rm(root, { recursive: true, force: true })
    }
  }
)
