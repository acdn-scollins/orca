import type {
  CursorWorkerProfile,
  CursorWorkerProfilePreparation
} from '../../../shared/orchestration/workers/cursor-worker-profile'
import {
  providerDiagnostic,
  withProviderDiagnostic
} from '../../../shared/agent-session/failures/agent-session-failure'
import { AgentSessionOptionRejectedError } from '../../native-chat/agent-session-wire/options/structured-agent-session-option-error'
import type { SessionConfigOption } from '../generated/acp-protocol.generated'
import type { AcpStructuredConnection } from '../process/acp-structured-connection'
import type { AcpStructuredSession } from '../session/acp-structured-session-contract'
import { acpSelectChoices } from './acp-select-choices'
import type { AcpStructuredOptions } from './acp-structured-options'

type ProfileKey = keyof CursorWorkerProfile

function profileOption(options: readonly SessionConfigOption[], key: ProfileKey, value: string) {
  const matches = options.filter((option) => {
    switch (key) {
      case 'model':
        return option.category === 'model' || option.id === 'model'
      case 'effort':
        return option.id === 'reasoning_effort' || option.id === 'effort'
      case 'context':
        return option.id === 'context'
      case 'mode':
        return option.category === 'mode'
    }
  })
  const option = matches.length === 1 ? matches[0] : undefined
  if (
    option?.type !== 'select' ||
    !acpSelectChoices(option).some((choice) => choice.value === value)
  ) {
    throw new Error(`Cursor did not advertise ${key} ${JSON.stringify(value)} for this session.`)
  }
  return option
}

function confirmOption(options: readonly SessionConfigOption[], key: ProfileKey, value: string) {
  const actual = profileOption(options, key, value).currentValue
  if (actual !== value) {
    throw new Error(
      `Cursor reported ${key} ${JSON.stringify(actual)} instead of ${JSON.stringify(value)}.`
    )
  }
  return actual
}

function readVerifiedCursorWorkerProfile(
  options: readonly SessionConfigOption[],
  request: CursorWorkerProfile
): CursorWorkerProfile {
  const model = confirmOption(options, 'model', request.model)
  const effort = confirmOption(options, 'effort', request.effort)
  const context = request.context && confirmOption(options, 'context', request.context)
  const mode = request.mode && confirmOption(options, 'mode', request.mode)
  return { model, effort, ...(context ? { context } : {}), ...(mode === 'ask' ? { mode } : {}) }
}

async function configureCursorWorkerProfile(
  connection: Pick<AcpStructuredConnection, 'setConfigOption'>,
  options: AcpStructuredOptions,
  request: CursorWorkerProfile,
  deadline: number,
  assertCurrent: () => void
): Promise<CursorWorkerProfile> {
  // Selecting a model can replace its parameter descriptors and defaults.
  for (const key of ['model', 'effort', 'context', 'mode'] as const) {
    const value = request[key]
    if (value === undefined) {
      continue
    }
    assertCurrent()
    const option = profileOption(options.configOptions, key, value)
    if (option.currentValue !== value) {
      const { configOptions } = await connection
        .setConfigOption(
          option.id,
          value,
          undefined,
          ({ configOptions }) => options.adoptConfigOptions(configOptions),
          Math.max(1, deadline - Date.now())
        )
        .catch((error: unknown) => {
          throw new Error(
            `Cursor could not set ${key} ${JSON.stringify(value)}: ${String(error)}`,
            {
              cause: error
            }
          )
        })
      confirmOption(
        configOptions.filter((entry) => entry.id === option.id),
        key,
        value
      )
    }
  }
  assertCurrent()
  return readVerifiedCursorWorkerProfile(options.configOptions, request)
}

function cursorProfileSessionOpen(session: AcpStructuredSession): boolean {
  return (
    session.journalClosed === null &&
    !session.connection.closed &&
    !session.connection.exited &&
    !session.closeRequested
  )
}

export class AcpCursorWorkerProfiles {
  private readonly profiles = new WeakMap<AcpStructuredSession, CursorWorkerProfile | null>()
  private readonly prompted = new WeakSet<AcpStructuredSession>()

  async prepare(
    session: AcpStructuredSession,
    { generation, fence, profile, deadline }: CursorWorkerProfilePreparation,
    isCurrent: () => boolean
  ): Promise<CursorWorkerProfile> {
    if (
      session.spec.agent !== 'cursor' ||
      session.fence !== fence ||
      session.acquisitionGeneration !== generation ||
      !session.options.newSession ||
      this.prompted.has(session) ||
      this.profiles.has(session)
    ) {
      throw new Error('Cursor profile verification requires a new, unused provider session.')
    }
    this.profiles.set(session, null)
    const effective = await configureCursorWorkerProfile(
      session.connection,
      session.options,
      profile,
      deadline,
      () => {
        if (Date.now() >= deadline) {
          throw new Error('Timed out verifying the Cursor worker profile.')
        }
        if (!isCurrent() || !cursorProfileSessionOpen(session)) {
          throw new Error('The new Cursor provider session closed during profile verification.')
        }
      }
    )
    this.profiles.set(session, effective)
    return effective
  }

  /** This runs in the same admission step as the prompt write. */
  admit(session: AcpStructuredSession, generation: string | undefined, isCurrent: boolean): void {
    if (generation !== undefined || this.profiles.has(session)) {
      const profile = this.profiles.get(session)
      try {
        if (
          !profile ||
          generation !== session.acquisitionGeneration ||
          !isCurrent ||
          !cursorProfileSessionOpen(session)
        ) {
          throw new Error('The verified Cursor session is unavailable for this task.')
        }
        if (session.options.writing > 0) {
          throw new Error('Cursor configuration was changing when the task was ready to send.')
        }
        readVerifiedCursorWorkerProfile(session.options.configOptions, profile)
      } catch (error) {
        const refusal = new AgentSessionOptionRejectedError(error)
        throw withProviderDiagnostic(refusal, providerDiagnostic(refusal.message, 'person'))
      }
      this.profiles.delete(session)
    }
    this.prompted.add(session)
  }
}
