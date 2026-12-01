import type { StructuredAgentSessionCaller } from '../host/structured-agent-session-host-types'
import type { StructuredAgentSessionAttachContext } from './structured-agent-session-attach-context'
import type { AgentSessionAttachParams } from './structured-agent-session-attach'
import { startStructuredAgentSessionAgent } from '../startup/structured-agent-session-agent-start'
import { waitForPromiseWithSignal } from '../../../../shared/concurrency/abort-signal-reason'
import type {
  WorkerProfile,
  VerifiedWorkerProfile
} from '../../../../shared/orchestration/workers/worker-profile'
import { attachStructuredAgentSession } from './structured-agent-session-attach-orchestration'
import {
  createStructuredAgentSession,
  type StructuredAgentSessionCreateOptions
} from './structured-agent-session-create'

export function structuredAgentSessionEntryDelegates(
  context: () => StructuredAgentSessionAttachContext
) {
  return {
    attach: (
      caller: StructuredAgentSessionCaller,
      params: AgentSessionAttachParams,
      options?: Parameters<typeof attachStructuredAgentSession>[3]
    ) => attachStructuredAgentSession(context(), caller.callerKey, params, options),
    create: (
      caller: StructuredAgentSessionCaller,
      params: AgentSessionAttachParams,
      options?: StructuredAgentSessionCreateOptions
    ) => createStructuredAgentSession(context(), caller, params, options),
    prepareWorkerProfile: (sessionId: string, profile: WorkerProfile, deadline: number) =>
      prepareWorkerProfile(context(), sessionId, profile, deadline)
  }
}

/** Open without input and verify the exact child before Orca admits its first task. */
async function prepareWorkerProfile(
  context: StructuredAgentSessionAttachContext,
  sessionId: string,
  profile: WorkerProfile,
  deadline: number
): Promise<VerifiedWorkerProfile> {
  const { provider } = context.deps.store.requireWritableRecord(sessionId)
  const adapter = context.deps.agents.registration(provider)?.adapter
  if (!adapter?.prepareWorkerProfile) {
    throw new Error(`This host cannot verify a native ${provider} worker profile.`)
  }
  const remaining = () => Math.max(0, deadline - Date.now())
  const signal = AbortSignal.timeout(remaining())
  const start = await waitForPromiseWithSignal(
    startStructuredAgentSessionAgent(context, sessionId, undefined, profile),
    signal
  ).catch((error: unknown) => {
    if (error === signal.reason) {
      throw new Error('Timed out starting the provider session for profile verification.')
    }
    throw error
  })
  if (!start.ok) {
    throw new Error(start.refusal.message)
  }
  const child = context.sessions.get(sessionId)?.child
  if (child?.phase === 'starting') {
    const readiness = context.runtimeState.startupAttempts.readiness(sessionId, child)
    if ((await readiness?.wait(remaining())) === 'timeout') {
      throw new Error('Timed out waiting for provider session configuration.')
    }
  }
  if (
    !child?.generation ||
    child.phase !== 'ready' ||
    child.close ||
    context.sessions.get(sessionId)?.child !== child
  ) {
    throw new Error('The provider session closed before its profile could be verified.')
  }
  const { generation, fence } = child
  const effective = await adapter.prepareWorkerProfile({
    sessionId,
    generation,
    fence,
    profile,
    deadline
  })
  return {
    generation,
    fence,
    profile: effective.profile,
    assertCurrent: () => {
      if (
        context.sessions.get(sessionId)?.child !== child ||
        child.close ||
        child.phase !== 'ready'
      ) {
        throw new Error('The verified provider session changed before task admission.')
      }
      effective.assertCurrent()
    }
  }
}
