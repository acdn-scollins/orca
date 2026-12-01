import type {
  WorkerProfile,
  WorkerProfilePreparation
} from '../../../../shared/orchestration/workers/worker-profile'
import {
  verifiedWorkerGeneration,
  type AgentSessionExecutionOptions
} from '../../../../shared/agent-session/options/protocol/agent-session-execution-options'
import { WorkerProfileGate } from '../../../native-chat/agent-session-wire/providers/worker-profile-gate'
import type {
  CodexSession,
  CodexStructuredLaunch
} from '../session-lifecycle/codex-structured-session-state'
import { listCodexModelPages } from './codex-structured-model-catalog'

const profiles = new WorkerProfileGate<CodexSession>()

export function codexWorkerProfileLaunch(
  launch: CodexStructuredLaunch,
  profile: WorkerProfile
): CodexStructuredLaunch {
  if (launch.resumeThreadId !== null) {
    throw new Error('Codex worker profiles require a new thread.')
  }
  return {
    ...launch,
    model: profile.model,
    serviceTier: profile.config['service-tier'],
    threadConfig: { ...launch.threadConfig, model_reasoning_effort: profile.effort }
  }
}

function readProfile(session: CodexSession, requested: WorkerProfile): WorkerProfile {
  const reported = session.appliedSettings?.workerProfileReadback()
  const model = confirm('model', requested.model, reported?.model)
  const effort = confirm('effort', requested.effort, reported?.effort)
  const tier = requested.config['service-tier']
  return {
    model,
    effort,
    config:
      tier === undefined
        ? {}
        : { 'service-tier': confirm('service-tier', tier, reported?.serviceTier) }
  }
}

function confirm(key: string, wanted: string, actual: string | null | undefined) {
  if (actual !== wanted) {
    throw new Error(
      `Codex reported ${key} ${JSON.stringify(actual) ?? 'as unavailable'} instead of ${JSON.stringify(wanted)}.`
    )
  }
  return actual
}

export function prepareCodexWorkerProfile(
  session: CodexSession,
  input: WorkerProfilePreparation,
  registered: () => boolean
) {
  const { profile, deadline } = input
  const unsupported = Object.keys(profile.config).find((key) => key !== 'service-tier')
  if (unsupported !== undefined) {
    throw new Error(`Codex cannot verify session config ${unsupported}.`)
  }
  return profiles.prepare(
    session,
    input,
    {
      fresh:
        session.workerProfileStart === true &&
        !session.dispatchPending &&
        (session.activeTurnIds?.size ?? 0) === 0,
      current: () => registered() && !session.connection.closed && !session.ended
    },
    () => readProfile(session, profile),
    async (check) => {
      readProfile(session, profile)
      const { models } = await listCodexModelPages((params) => {
        check()
        return session.connection.request('model/list', params, {
          timeoutMs: Math.max(1, deadline - Date.now())
        })
      })
      const model = models.find(({ id }) => id === profile.model)
      if (!model) {
        throw new Error(`Codex did not advertise model ${JSON.stringify(profile.model)}.`)
      }
      if (!model.efforts.some(({ value }) => value === profile.effort)) {
        throw new Error(
          `Codex did not advertise effort ${JSON.stringify(profile.effort)} for the selected model.`
        )
      }
      const tier = profile.config['service-tier']
      if (tier !== undefined && !model.serviceTiers?.some(({ value }) => value === tier)) {
        throw new Error(
          `Codex did not advertise service-tier ${JSON.stringify(tier)} for the selected model.`
        )
      }
    }
  )
}

export function admitCodexWorkerPrompt(
  session: CodexSession,
  options: AgentSessionExecutionOptions | undefined,
  fence: number,
  opening: boolean
) {
  return profiles.admit(session, verifiedWorkerGeneration(options), fence, opening)
}
