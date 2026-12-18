/**
 * Public Host plugin contract for dsh-project-control.
 * Internal implementation modules live under ./lib/*.js with their own JSDoc.
 */

export interface ProjectControlConfig {
  /** Character budget for the layered brief injected before steps (default 1200). */
  maxBriefChars?: number
  /** Default hit count for project_recall (default 5, clamped 1-10). */
  maxRecallHits?: number
  /** Character budget for the post-compaction resume brief (default 300). */
  resumeBriefChars?: number
  autoHandoff?: boolean
  handoffEveryTurns?: number
  autoExport?: boolean
  autoExportDelayMs?: number
  autoRecall?: boolean
  autoRecallMaxHits?: number
  autoRecallChars?: number
  autoRecallMinScore?: number
  autoRecallLog?: boolean
  autoRecallStats?: boolean
  /** Privacy-preserving brief change summaries/digest history (default true). */
  briefHistory?: boolean
  subagentBriefChars?: number
  searchIndex?: boolean
  usageTracking?: boolean
  reviewEnabled?: boolean
  reviewConfidenceThreshold?: number
  auditStaleDays?: number
  auditNoteAgeDays?: number
  /** Days before clean, non-live worktrees are eligible for automatic cleanup; 0 disables (default). */
  worktreeAutoCleanupDays?: number
  /** Watch project state for direct manual edits and invalidate caches/auto-export (default true). */
  watchProjectFiles?: boolean
  readOnly?: boolean
}

/** Plugin name exported to Cordis. */
export declare const name: 'dsh-project'
/** Required Host service names. Optional services (`fs`, `subprocess`, `sandboxPolicy`, `sandbox`, `skills`, `webServer`, `worktrees`) are feature-detected. */
export declare const inject: readonly string[]
/** Mount the project-memory plugin on a Cordis context. */
export declare function apply(ctx: unknown, rawConfig?: ProjectControlConfig): void
