import type { StructuredAgentSessionCaller } from '../host/structured-agent-session-host-types'
import type { StructuredAgentSessionAttachContext } from './structured-agent-session-attach-context'
import type { AgentSessionAttachParams } from './structured-agent-session-attach'
import { startStructuredAgentSessionAgent } from '../startup/structured-agent-session-agent-start'
import { waitForPromiseWithSignal } from '../../../../shared/concurrency/abort-signal-reason'
import type {
  CursorWorkerProfile,
  VerifiedCursorWorkerProfile
} from '../../../../shared/orchestration/workers/cursor-worker-profile'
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
    prepareCursorWorkerProfile: (
      sessionId: string,
      profile: CursorWorkerProfile,
      deadline: number
    ) => prepareCursorWorkerProfile(context(), sessionId, profile, deadline)
  }
}

/** Open without input and verify the exact child before Orca admits its first task. */
async function prepareCursorWorkerProfile(
  context: StructuredAgentSessionAttachContext,
  sessionId: string,
  profile: CursorWorkerProfile,
  deadline: number
): Promise<VerifiedCursorWorkerProfile> {
  const adapter = context.deps.agents.registration('cursor')?.adapter
  if (!adapter?.prepareCursorWorkerProfile) {
    throw new Error('This host cannot verify a native Cursor worker profile.')
  }
  const remaining = () => Math.max(0, deadline - Date.now())
  const signal = AbortSignal.timeout(remaining())
  const start = await waitForPromiseWithSignal(
    startStructuredAgentSessionAgent(context, sessionId),
    signal
  ).catch((error: unknown) => {
    if (error === signal.reason) {
      throw new Error('Timed out starting the Cursor session for profile verification.')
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
      throw new Error('Timed out waiting for Cursor session configuration.')
    }
  }
  if (
    !child?.generation ||
    child.phase !== 'ready' ||
    child.close ||
    context.sessions.get(sessionId)?.child !== child
  ) {
    throw new Error('The Cursor session closed before its profile could be verified.')
  }
  const { generation, fence } = child
  const effective = await adapter.prepareCursorWorkerProfile({
    sessionId,
    generation,
    fence,
    profile,
    deadline
  })
  return { generation, profile: effective }
}
