import type {
  PreparedWorkerProfile,
  WorkerProfile,
  WorkerProfilePreparation
} from '../../../../shared/orchestration/workers/worker-profile'
import {
  providerDiagnostic,
  withProviderDiagnostic
} from '../../../../shared/agent-session/failures/agent-session-failure'
import { AgentSessionOptionRejectedError } from '../options/structured-agent-session-option-error'

type Child = { fence: number; acquisitionGeneration: string }

/** The first prompt holds a single-use proof from this exact provider child. */
export class WorkerProfileGate<T extends Child> {
  private readonly pending = new WeakMap<T, PreparedWorkerProfile | null>()
  private readonly used = new WeakSet<T>()

  async prepare(
    child: T,
    request: WorkerProfilePreparation,
    binding: { fresh: boolean; current: () => boolean },
    read: () => WorkerProfile,
    configure?: (check: () => void) => Promise<void>
  ): Promise<PreparedWorkerProfile> {
    if (
      !binding.fresh ||
      child.fence !== request.fence ||
      child.acquisitionGeneration !== request.generation ||
      this.used.has(child) ||
      this.pending.has(child)
    ) {
      throw new Error('Profile verification requires a new, unused provider session.')
    }
    const current = () => {
      if (!binding.current()) {
        throw new Error('The verified provider session is unavailable for this task.')
      }
    }
    const check = () => {
      if (Date.now() >= request.deadline) {
        throw new Error('Timed out verifying the worker profile.')
      }
      current()
    }
    this.pending.set(child, null)
    check()
    await configure?.(check)
    check()
    const profile = read()
    const prepared = {
      profile,
      assertCurrent: () => {
        if (this.pending.get(child) !== prepared) {
          throw new Error('The worker profile proof is no longer available.')
        }
        current()
        read()
      }
    }
    this.pending.set(child, prepared)
    return prepared
  }

  admit(child: T, generation: string | undefined, fence: number, opening = true) {
    let profile: WorkerProfile | undefined
    if (generation !== undefined || this.pending.has(child)) {
      const verify = this.pending.get(child)
      try {
        if (
          !verify ||
          generation !== child.acquisitionGeneration ||
          fence !== child.fence ||
          !opening
        ) {
          throw new Error('The verified provider session is unavailable for this task.')
        }
        verify.assertCurrent()
        profile = verify.profile
      } catch (error) {
        const refusal = new AgentSessionOptionRejectedError(error)
        throw withProviderDiagnostic(refusal, providerDiagnostic(refusal.message, 'person'))
      }
      this.pending.delete(child)
    }
    this.used.add(child)
    return profile
  }
}
