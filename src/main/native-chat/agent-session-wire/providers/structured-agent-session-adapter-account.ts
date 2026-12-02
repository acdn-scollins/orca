// Which saved account a child launched on, for an agent whose saved accounts swap one login inside
// one home, so the home alone can't tell them apart.

import type { StructuredAgentSessionAdapterPermission } from './structured-agent-session-adapter-permission'
import type { StructuredAgentSessionAdapterStop } from './structured-agent-session-adapter-stop'
import type {
  PreparedWorkerProfile,
  WorkerProfilePreparation
} from '../../../../shared/orchestration/workers/worker-profile'

export type StructuredAgentSessionAdapterAccount = {
  /** The account key a start of this session would record now; a running child whose
   *  `accountKey` differs launched on another account. Null when the agent has none. */
  launchAccountKey?(sessionId: string): string | null
}

/** Controls for a provider's child processes and their launch settings. */
export type StructuredAgentSessionAdapterControls = StructuredAgentSessionAdapterStop &
  StructuredAgentSessionAdapterPermission &
  StructuredAgentSessionAdapterAccount & {
    prepareWorkerProfile?(input: WorkerProfilePreparation): Promise<PreparedWorkerProfile>
  }
