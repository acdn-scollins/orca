import { dispatchCodexTurn } from './codex-structured-turn-start'
import { prepareCodexMessageDispatch } from './codex-structured-message-options'
import type {
  AgentSessionDispatchOutcome,
  StructuredAgentSessionAdapter
} from '../../../native-chat/agent-session-wire/providers/structured-agent-session-adapter'
import type {
  CodexSession,
  CodexStructuredSessionAdapterDeps
} from '../session-lifecycle/codex-structured-session-state'
import { settleCodexRequestEndWaiters } from './codex-request-end-wait'

export async function dispatchCodexSessionMessage(
  session: CodexSession,
  input: Parameters<StructuredAgentSessionAdapter['dispatch']>[0],
  sessions: ReadonlyMap<string, CodexSession>,
  deps: Pick<CodexStructuredSessionAdapterDeps, 'requestTimeoutMs' | 'onEvent'>
): Promise<AgentSessionDispatchOutcome> {
  session.dispatchPending = true
  try {
    const prepared = await prepareCodexMessageDispatch(
      session,
      input,
      () => sessions.get(input.sessionId) === session
    )
    const outcome = await dispatchCodexTurn(session, prepared, deps.requestTimeoutMs)
    deps.onEvent?.({
      type: 'options-reported',
      sessionId: input.sessionId,
      fence: session.fence,
      acquisitionGeneration: session.acquisitionGeneration,
      reportedOptions: {
        model: '',
        reportedPermissionMode: session.reportedOptions.reportedPermissionMode
      }
    })
    return outcome
  } finally {
    session.dispatchPending = false
    settleCodexRequestEndWaiters(session)
  }
}
