/** Exact Cursor ACP values requested for a new worker's opening dispatch. */
export type CursorWorkerProfile = {
  model: string
  effort: string
  context?: string
  mode?: 'ask'
}

export type CursorWorkerProfilePreparation = {
  sessionId: string
  generation: string
  fence: number
  profile: CursorWorkerProfile
  deadline: number
}

export type VerifiedCursorWorkerProfile = Pick<
  CursorWorkerProfilePreparation,
  'generation' | 'profile'
>
