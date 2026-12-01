/** Exact provider settings for a new worker's opening dispatch. */
export type WorkerProfile = {
  model: string
  effort: string
  config: Readonly<Record<string, string>>
}

export type WorkerProfilePreparation = {
  sessionId: string
  generation: string
  fence: number
  profile: WorkerProfile
  deadline: number
}

export type PreparedWorkerProfile = {
  profile: WorkerProfile
  assertCurrent: () => void
}

export type VerifiedWorkerProfile = PreparedWorkerProfile &
  Pick<WorkerProfilePreparation, 'generation' | 'fence'>
