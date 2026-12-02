import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { WorkerProfile } from '../../../../../../shared/orchestration/workers/worker-profile'
import { FakeAcpChild } from '../../../../../acp/process/testing/acp-scripted-connection.test-fixture'
import {
  AcpScriptedAgent,
  tick
} from '../../../../../acp/process/testing/acp-scripted-agent.test-support'
import { AcpStructuredSessionAdapter } from '../../../../../acp/session/acp-structured-session-adapter'
import { acpStructuredAgentDefinition } from '../../../../../acp/session/acp-structured-agent-definitions'
import { CURSOR_LAUNCH_SPEC } from '../../../../../cursor/cursor-acp-launch-spec'
import { DEVIN_LAUNCH_SPEC } from '../../../../../devin/devin-acp-launch-spec'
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

const TASK = 'fixture task submitted only after provider verification'
const CONFIG_WRITE = z.object({ sessionId: z.string(), configId: z.string(), value: z.string() })
const NATIVE_SESSION = 'acp-profile-test'

// oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the fixture supplies the runtime methods used for this launch.
const stubRuntime = (members: Partial<OrcaRuntimeService>) => members as OrcaRuntimeService

it.each([
  ['cursor', 'confirmed'],
  ['cursor', 'mismatch'],
  ['cursor', 'drift'],
  ['devin', 'confirmed'],
  ['devin', 'mismatch']
] as const)('sends the first %s task only with a verified profile (%s)', async (agent, verdict) => {
  const cursor = agent === 'cursor'
  const spec = cursor ? CURSOR_LAUNCH_SPEC : DEVIN_LAUNCH_SPEC
  const profile: WorkerProfile = cursor
    ? { model: 'gemini-4-neon', effort: 'xhigh', config: { context: '300k', mode: 'ask' } }
    : { model: 'gemini-3-8-flash-medium', effort: 'high', config: { mode: 'ask' } }
  const root = await mkdtemp(join(tmpdir(), 'orca-worker-profile-'))
  const db = new OrchestrationDb(':memory:')
  const peer = new AcpScriptedAgent()
  const launch = async () => ({
    spec,
    command: `fake-${agent}`,
    prefixArgs: [],
    args: [],
    cwd: root,
    env: {},
    envToDelete: [],
    fullAccess: false,
    resume: null
  })
  const adapter = new AcpStructuredSessionAdapter({
    spec,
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
      { definition: acpStructuredAgentDefinition(spec), adapter }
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
      ['model', 'model', 'default', profile.model],
      [cursor ? 'reasoning_effort' : 'thought_level', 'thought_level', 'medium', profile.effort],
      ...(cursor ? [['context', 'context', '1m', '300k']] : []),
      ['mode', 'mode', cursor ? 'agent' : 'accept-edits', 'ask']
    ].map(([id, category, currentValue, alternative]) => ({
      id,
      name: id,
      category,
      type: 'select',
      currentValue,
      options: [currentValue, alternative].map((value) => ({ value, name: value }))
    }))
    peer.on('initialize', (frame) => peer.reply(frame, { protocolVersion: 1 }))
    const currentOptions = () =>
      configOptions.filter(
        (option) =>
          option.id === 'mode' ||
          option.id === 'model' ||
          configOptions[0]?.currentValue === profile.model
      )
    peer.on('session/new', (frame) =>
      peer.reply(frame, {
        sessionId: NATIVE_SESSION,
        configOptions: currentOptions()
      })
    )
    peer.on('session/set_config_option', (frame) => {
      const { sessionId, configId, value } = CONFIG_WRITE.parse(frame.params)
      expect(sessionId).toBe(NATIVE_SESSION)
      const option = configOptions.find((entry) => entry.id === configId)!
      if (cursor || verdict !== 'mismatch' || configId !== 'thought_level') {
        option.currentValue = value
      }
      if (cursor && verdict === 'mismatch' && configId === 'mode') {
        configOptions.find((entry) => entry.id === 'context')!.currentValue = '1m'
      }
      peer.reply(frame, { configOptions: currentOptions() })
    })
    peer.on('session/prompt', (frame) => peer.reply(frame, { stopReason: 'end_turn' }))
    if (verdict === 'drift') {
      const dispatch = adapter.dispatch.bind(adapter)
      adapter.dispatch = async (input) => {
        peer.notify('session/update', {
          sessionId: NATIVE_SESSION,
          update: { sessionUpdate: 'current_mode_update', currentModeId: 'agent' }
        })
        await tick()
        return dispatch(input)
      }
    }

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
        provider: agent,
        agent,
        accountHome: await spec.account
          .resolve({ launchEnv: {}, stateDirectory: root })
          .then((home) => ('variable' in home ? { variable: home.variable, path: root } : home)),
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
        getTerminalOrchestrationCliTarget: () => ({
          cliCommand: 'orca',
          runsOnNativeWindows: false
        }),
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
      agent,
      launchedAgent: agent,
      setupReceipt: EXISTING_WORKTREE_SETUP,
      launchReceipt: { requested: { agent, ...profile }, effective: null },
      workerProfile: profile,
      mode: decideWorkerStartMode({
        params: { agent },
        settings: null,
        requireStructured: true
      }),
      timeoutMs,
      readinessDeadline: HOST_TEST_NOW + timeoutMs,
      effects: [],
      terminalRevealWarning: undefined,
      onStage: () => {}
    })
    if (verdict === 'mismatch') {
      await expect(outcome).rejects.toThrow(
        cursor
          ? 'cursor reported context "1m" instead of "300k"'
          : 'devin reported effort "medium" instead of "high"'
      )
      const history = await host.history({ sessionId, direction: 'tail' })
      expect(history.ok && (history.page.submissions ?? [])).toEqual([])
    } else if (verdict === 'drift') {
      await expect(outcome).rejects.toThrow('cursor reported mode "agent" instead of "ask"')
    } else {
      await expect(outcome).resolves.toMatchObject({
        state: 'ready',
        launch: {
          effective: { agent, ...profile }
        }
      })
    }
    const prompts = peer.frames.filter((frame) => frame.method === 'session/prompt')
    expect(prompts).toHaveLength(verdict === 'confirmed' ? 1 : 0)
    if (verdict === 'confirmed') {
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
})
