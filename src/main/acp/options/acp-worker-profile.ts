import type {
  WorkerProfile,
  WorkerProfilePreparation
} from '../../../shared/orchestration/workers/worker-profile'
import { WorkerProfileGate } from '../../native-chat/agent-session-wire/providers/worker-profile-gate'
import type { SessionConfigOption } from '../generated/acp-protocol.generated'
import type { AcpStructuredSession } from '../session/acp-structured-session-contract'
import type { AcpStructuredChild } from '../session/children/acp-structured-child'
import { acpSelectChoices } from './acp-select-choices'

export const acpWorkerProfiles = new WorkerProfileGate<AcpStructuredSession>()

export function bindAcpWorkerProfile(
  agent: string,
  live: (sessionId: string) => AcpStructuredSession,
  children: { sessions: ReadonlyMap<string, AcpStructuredChild> }
) {
  if (agent !== 'cursor' && agent !== 'devin') {
    return undefined
  }
  return (input: WorkerProfilePreparation & { sessionId: string }) => {
    const { sessionId } = input
    const session = live(sessionId)
    return prepareAcpWorkerProfile(
      session,
      input,
      () => children.sessions.get(sessionId) === session
    )
  }
}

function profileOption(
  session: AcpStructuredSession,
  options: readonly SessionConfigOption[],
  key: string,
  value: string
) {
  const { agent } = session.spec
  const matches = options.filter((option) => {
    switch (key) {
      case 'model':
        return option.category === 'model' || option.id === 'model'
      case 'effort':
        return agent === 'cursor'
          ? option.id === 'reasoning_effort' || option.id === 'effort'
          : option.category === 'thought_level' || option.id === 'thought_level'
      case 'context':
        return option.id === 'context'
      case 'mode':
        return option.category === 'mode'
      default:
        return false
    }
  })
  const option = matches.length === 1 ? matches[0] : undefined
  if (
    option?.type !== 'select' ||
    !acpSelectChoices(option).some((choice) => choice.value === value)
  ) {
    throw new Error(`${agent} did not advertise ${key} ${JSON.stringify(value)} for this session.`)
  }
  return option
}

function confirmOption(
  session: AcpStructuredSession,
  options: readonly SessionConfigOption[],
  key: string,
  value: string
) {
  const actual = profileOption(session, options, key, value).currentValue
  if (actual !== value) {
    throw new Error(
      `${session.spec.agent} reported ${key} ${JSON.stringify(actual)} instead of ${JSON.stringify(value)}.`
    )
  }
  return actual
}

/** Devin uses its native mode to enforce the host's selected permission policy. */
function verifyPermissionMode(session: AcpStructuredSession): void {
  if (!session.spec.permissionModeConfig || session.permission === 'own') {
    return
  }
  const expected = session.permissionModes?.[session.permission]
  if (!expected) {
    throw new Error('The provider mode for the current Orca permission policy is unavailable.')
  }
  confirmOption(session, session.options.configOptions, 'mode', expected)
}

function readProfile(session: AcpStructuredSession, request: WorkerProfile): WorkerProfile {
  if (session.options.writing > 0) {
    throw new Error('Provider configuration is changing.')
  }
  verifyPermissionMode(session)
  const { configOptions } = session.options
  return {
    model: confirmOption(session, configOptions, 'model', request.model),
    effort: confirmOption(session, configOptions, 'effort', request.effort),
    config: Object.fromEntries(
      Object.entries(request.config).map(([key, value]) => [
        key,
        confirmOption(session, configOptions, key, value)
      ])
    )
  }
}

function prepareAcpWorkerProfile(
  session: AcpStructuredSession,
  request: WorkerProfilePreparation,
  registered: () => boolean
) {
  const { agent } = session.spec
  const profile = request.profile
  for (const key of Object.keys(profile.config)) {
    if (key !== 'mode' && !(key === 'context' && agent === 'cursor')) {
      throw new Error(`${agent} cannot verify session config ${key}.`)
    }
  }
  return acpWorkerProfiles.prepare(
    session,
    request,
    {
      fresh: session.options.newSession,
      current: () =>
        registered() &&
        session.journalClosed === null &&
        !session.closeRequested &&
        !session.connection.closed &&
        !session.connection.exited
    },
    () => readProfile(session, profile),
    async (check) => {
      // Changing the model can replace its parameter descriptors.
      const values: Readonly<Record<string, string>> = {
        ...profile.config,
        model: profile.model,
        effort: profile.effort
      }
      for (const key of ['model', 'effort', 'context', 'mode']) {
        const value = values[key]
        if (value === undefined) {
          continue
        }
        check()
        const option = profileOption(session, session.options.configOptions, key, value)
        if (option.currentValue === value) {
          continue
        }
        if (key === 'mode' && session.spec.permissionModeConfig) {
          throw new Error(
            `${agent} cannot set mode ${JSON.stringify(value)} through a worker profile. Its mode follows the current permission policy.`
          )
        }
        const { configOptions } = await session.connection
          .setConfigOption(
            option.id,
            value,
            undefined,
            ({ configOptions }) => session.options.adoptConfigOptions(configOptions),
            Math.max(1, request.deadline - Date.now())
          )
          .catch((error: unknown) => {
            throw new Error(
              `${agent} could not set ${key} ${JSON.stringify(value)}: ${String(error)}`,
              { cause: error }
            )
          })
        confirmOption(
          session,
          configOptions.filter((entry) => entry.id === option.id),
          key,
          value
        )
      }
    }
  )
}
