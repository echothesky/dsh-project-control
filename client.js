/**
 * dsh-project · Web board (client half).
 *
 * Registers one Conversation View tab, "Project memory", that reads the Host
 * JSON API (`/dsh-project/api/state` and `/dsh-project/api/entry`). The panel
 * is read-only: writes stay with the model tools and commands.
 *
 * Loader contract: a lazy factory whose id equals the package name; React comes
 * from the browser module table.
 */
window.__ModuleLoader__.load({
  id: 'dsh-project-control',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useMemo, useRef, useState } = React
    const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)'
    const STYLE_ID = 'dsh-project-control-feedback-styles'
    const FEEDBACK_CSS = `
      .dsh-pc-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        user-select: none;
        -webkit-tap-highlight-color: transparent;
        transition: transform 90ms ease, filter 120ms ease, box-shadow 120ms ease, background-color 120ms ease, border-color 120ms ease, color 120ms ease, opacity 120ms ease;
      }
      .dsh-pc-btn:hover:not(:disabled) {
        filter: brightness(1.06);
        transform: translateY(-1px);
        box-shadow: 0 3px 9px rgba(0, 0, 0, 0.14);
      }
      .dsh-pc-btn--secondary:hover:not(:disabled),
      .dsh-pc-btn--small:hover:not(:disabled) {
        border-color: var(--dsw-alias-brand-primary) !important;
        color: var(--dsw-alias-label-primary) !important;
      }
      .dsh-pc-btn:active:not(:disabled) {
        filter: brightness(0.92);
        transform: translateY(1px) scale(0.97);
        box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);
        transition-duration: 35ms;
      }
      .dsh-pc-btn:focus-visible,
      .dsh-pc-chip:focus-visible,
      .dsh-pc-row:focus-visible,
      .dsh-pc-toast-close:focus-visible,
      .dsh-pc-panel-target:focus-visible {
        outline: 2px solid var(--dsw-alias-brand-primary);
        outline-offset: 2px;
      }
      .dsh-pc-btn:disabled {
        cursor: not-allowed !important;
        opacity: 0.5;
        filter: none !important;
        transform: none !important;
        box-shadow: none !important;
      }
      .dsh-pc-btn[aria-busy="true"] {
        cursor: progress !important;
        opacity: 0.86;
      }
      .dsh-pc-spinner {
        display: inline-block;
        width: 11px;
        height: 11px;
        margin-right: 6px;
        flex: 0 0 auto;
        border: 2px solid currentColor;
        border-right-color: transparent;
        border-radius: 50%;
        vertical-align: -1px;
        animation: dsh-pc-spin 0.7s linear infinite;
      }
      @keyframes dsh-pc-spin {
        to { transform: rotate(360deg); }
      }
      .dsh-pc-chip {
        display: inline-flex;
        align-items: center;
        user-select: none;
        transition: transform 90ms ease, box-shadow 120ms ease, background-color 120ms ease, border-color 120ms ease, color 120ms ease;
      }
      .dsh-pc-chip:hover {
        border-color: var(--dsw-alias-brand-primary) !important;
        box-shadow: 0 2px 7px rgba(0, 0, 0, 0.12);
        transform: translateY(-1px);
      }
      .dsh-pc-chip[aria-pressed="false"]:hover {
        color: var(--dsw-alias-label-primary) !important;
        background: var(--dsw-alias-bg-layer-1) !important;
      }
      .dsh-pc-chip:active {
        transform: translateY(1px) scale(0.96);
        box-shadow: none;
        transition-duration: 35ms;
      }
      .dsh-pc-chip[aria-pressed="true"] {
        background: var(--dsw-alias-bg-layer-1) !important;
        background: color-mix(in srgb, var(--dsw-alias-brand-primary) 15%, var(--dsw-alias-bg-layer-1)) !important;
        border-color: var(--dsw-alias-brand-primary) !important;
        color: var(--dsw-alias-brand-primary) !important;
        font-weight: 600;
        box-shadow: inset 0 0 0 1px var(--dsw-alias-brand-primary);
      }
      .dsh-pc-chip-check {
        margin-right: 4px;
        font-size: 10px;
        font-weight: 700;
        line-height: 1;
      }
      .dsh-pc-row {
        transition: transform 100ms ease, box-shadow 130ms ease, border-color 130ms ease, background-color 130ms ease;
      }
      .dsh-pc-row:hover {
        border-color: var(--dsw-alias-brand-primary) !important;
        background: var(--dsw-alias-bg-layer-1) !important;
        background: color-mix(in srgb, var(--dsw-alias-brand-primary) 5%, var(--dsw-alias-bg-layer-1)) !important;
        box-shadow: 0 3px 10px rgba(0, 0, 0, 0.10);
      }
      .dsh-pc-row:active {
        transform: scale(0.996);
        transition-duration: 35ms;
      }
      .dsh-pc-row[aria-expanded="true"] {
        border-color: var(--dsw-alias-brand-primary) !important;
        background: var(--dsw-alias-bg-layer-1) !important;
        background: color-mix(in srgb, var(--dsw-alias-brand-primary) 9%, var(--dsw-alias-bg-layer-1)) !important;
        box-shadow: 0 0 0 1px var(--dsw-alias-brand-primary);
      }
      .dsh-pc-row[aria-busy="true"] {
        cursor: progress;
      }
      .dsh-pc-inline-busy {
        display: inline-flex;
        align-items: center;
      }
      .dsh-pc-panel-target:focus {
        outline: none;
      }
      .dsh-pc-panel-target:focus-visible {
        outline: 2px solid var(--dsw-alias-brand-primary);
        outline-offset: 2px;
      }
      .dsh-pc-toast-layer {
        position: fixed;
        right: 24px;
        bottom: 24px;
        z-index: 2147483000;
        display: flex;
        flex-direction: column;
        align-items: flex-end;
        gap: 8px;
        max-width: min(420px, calc(100vw - 32px));
        pointer-events: none;
      }
      .dsh-pc-toast {
        pointer-events: auto;
        display: flex;
        align-items: flex-start;
        gap: 9px;
        max-width: 100%;
        box-sizing: border-box;
        padding: 10px 10px 10px 12px;
        border: 1px solid var(--dsw-alias-border-l1);
        border-left-width: 4px;
        border-radius: 10px;
        background: var(--dsw-alias-bg-layer-1);
        color: var(--dsw-alias-label-primary);
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.20);
        font-size: 12px;
        line-height: 1.55;
        animation: dsh-pc-toast-in 180ms ease-out;
      }
      .dsh-pc-toast--success {
        border-color: var(--dsw-alias-state-success-primary);
      }
      .dsh-pc-toast--error {
        border-color: var(--dsw-alias-state-error-primary);
        color: var(--dsw-alias-state-error-primary);
      }
      .dsh-pc-toast-mark {
        flex: 0 0 auto;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 18px;
        height: 18px;
        border-radius: 50%;
        color: var(--dsw-alias-bg-base);
        background: var(--dsw-alias-state-success-primary);
        font-size: 11px;
        font-weight: 700;
        line-height: 1;
      }
      .dsh-pc-toast--error .dsh-pc-toast-mark {
        background: var(--dsw-alias-state-error-primary);
      }
      .dsh-pc-toast-text {
        flex: 1 1 auto;
        min-width: 0;
        overflow-wrap: anywhere;
        white-space: pre-wrap;
      }
      .dsh-pc-toast-close {
        flex: 0 0 auto;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 22px;
        height: 22px;
        padding: 0;
        border: 0;
        border-radius: 6px;
        background: transparent;
        color: inherit;
        opacity: 0.72;
        cursor: pointer;
        font: inherit;
        font-size: 17px;
        line-height: 1;
        transition: transform 90ms ease, opacity 120ms ease, background-color 120ms ease;
      }
      .dsh-pc-toast-close:hover {
        opacity: 1;
        background: color-mix(in srgb, currentColor 14%, transparent);
        transform: scale(1.06);
      }
      .dsh-pc-toast-close:active {
        transform: scale(0.88);
        transition-duration: 35ms;
      }
      @keyframes dsh-pc-toast-in {
        from { opacity: 0; transform: translateY(8px) scale(0.98); }
        to { opacity: 1; transform: translateY(0) scale(1); }
      }
      @media (prefers-reduced-motion: reduce) {
        .dsh-pc-btn,
        .dsh-pc-chip,
        .dsh-pc-row,
        .dsh-pc-toast,
        .dsh-pc-toast-close {
          transition: none !important;
          animation: none !important;
        }
        .dsh-pc-btn:hover,
        .dsh-pc-btn:active,
        .dsh-pc-chip:hover,
        .dsh-pc-chip:active,
        .dsh-pc-row:active,
        .dsh-pc-toast-close:hover,
        .dsh-pc-toast-close:active {
          transform: none !important;
        }
        .dsh-pc-spinner {
          animation: none !important;
        }
      }
    `

    function prefersReducedMotion() {
      return (
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia(REDUCED_MOTION_QUERY).matches
      )
    }

    function ensureFeedbackStyles() {
      if (typeof document === 'undefined' || !document.head) return
      let style = document.getElementById(STYLE_ID)
      if (!style) {
        style = document.createElement('style')
        style.id = STYLE_ID
        if (typeof document.head.appendChild === 'function') document.head.appendChild(style)
      }
      style.textContent = FEEDBACK_CSS
    }

    const EN = {
      tab: 'Project',
      title: 'Project memory',
      subtitle: 'Durable state from .dsh/project',
      refresh: 'Refresh',
      loading: 'Loading…',
      emptyTitle: 'No project entries yet',
      emptyBody: 'Ask the agent to remember a decision, or run project_remember. Entries appear here immediately.',
      noMatch: 'No entries match the filter.',
      errorTitle: 'Could not load project memory',
      retry: 'Retry',
      handoffTitle: 'Latest handoff',
      nextStep: 'Next step',
      activeFiles: 'Active files',
      generated: 'Generated',
      brief: 'Brief',
      chars: 'chars',
      entries: 'entries',
      decisions: 'decisions',
      constraints: 'constraints',
      questions: 'questions',
      modules: 'Modules',
      bound: 'Bound',
      projectLevel: 'project-level',
      allModules: 'All modules',
      search: 'Search title, tags, summary…',
      all: 'All',
      typeDecision: 'decision',
      typeConstraint: 'constraint',
      typeGlossary: 'glossary',
      typeQuestion: 'question',
      typeContract: 'contract',
      typeNote: 'note',
      statusActive: 'active',
      statusSuperseded: 'superseded',
      statusRejected: 'rejected',
      statusProposed: 'proposed',
      statusBreaking: 'breaking',
      entryBodyError: 'Could not load the entry body.',
      clickHint: 'Select an entry to read its full text',
      files: 'files',
      unset: '(unset)',
      none: '(none)',
      graphTitle: 'Module dependency graph',
      graphDirection: 'Arrows point from a module to the modules it depends on.',
      graphNoModules: 'No modules to graph yet.',
      graphErrors: 'Dependency errors',
      graphClean: 'No cycles or dangling dependencies.',
      graphBreaking: 'Breaking contract',
      graphAffected: 'On a breaking dependency chain',
      graphChainTitle: 'Breaking dependency chains',
      graphContracts: 'Breaking contracts',
      autoRecallTitle: 'Automatic recall',
      autoRecallOn: 'Enabled',
      autoRecallOff: 'Disabled',
      autoRecallStatsOff: 'Statistics are disabled (autoRecallStats: false).',
      autoRecallChecks: 'checks',
      autoRecallTokens: 'with tokens',
      autoRecallInjected: 'injected',
      autoRecallEntries: 'entries',
      autoRecallZeroHit: 'zero-hit',
      autoRecallDedup: 'deduped',
      autoRecallRestored: 'restored after compaction',
      autoRecallTop: 'Most recently injected entries',
      autoRecallUpdated: 'Updated',
      reviewAfter: 'Review after',
      expiresAt: 'Expires',
      confidence: 'Confidence',
      lastUsed: 'Last used',
      accessCount: 'recalls',
      scopeLabel: 'Scope',
      contractKey: 'Key',
      contractVersion: 'Version',
      breakingSummary: 'Breaking summary',
      migrationSteps: 'Migration steps',
      reviewDue: 'review due',
      expired: 'expired',
      addEntry: 'Add entry',
      editEntry: 'Edit',
      supersede: 'Supersede',
      reject: 'Reject',
      restore: 'Restore',
      markStale: 'Mark stale',
      save: 'Save',
      saving: 'Saving…',
      previewDiff: 'Preview diff',
      cancel: 'Cancel',
      exportNow: 'Re-export skills',
      working: 'Working…',
      addTitle: 'New memory entry',
      editTitle: 'Edit entry',
      supersedeTitle: 'Supersede entry',
      previewTitle: 'Diff preview',
      changesAdded: 'added',
      changesRemoved: 'removed',
      fieldType: 'Type',
      fieldStatus: 'Status',
      fieldTitle: 'Title',
      fieldBody: 'Body (Markdown)',
      fieldTags: 'Tags (comma separated)',
      fieldScope: 'Scope (comma separated)',
      fieldModule: 'Module',
      fieldConfidence: 'Confidence (0–1)',
      fieldReviewAfter: 'Review after (ISO date/time)',
      fieldExpiresAt: 'Expires at (ISO date/time)',
      fieldKey: 'Contract key',
      fieldVersion: 'Version',
      fieldBreaking: 'Breaking summary',
      fieldMigration: 'Migration steps',
      moduleAuto: 'Default (bound module / project level)',
      moduleNone: 'Project level (none)',
      noDiff: 'No changes.',
      saved: 'Saved.',
      exportedMsg: 'Skills re-exported.',
      entryActions: 'Entry actions',
      briefHistoryTitle: 'Recent brief changes',
      briefHistoryEmpty: 'No brief changes recorded yet.',
      briefHistoryInitial: 'Initial brief',
      briefAdded: 'added',
      briefRemoved: 'removed',
      autoRecallRecent: 'Recent auto-recall hits',
      workingOn: 'Working…',
      refreshing: 'Refreshing…',
      exporting: 'Re-exporting…',
      rejecting: 'Rejecting…',
      restoring: 'Restoring…',
      markingStale: 'Marking…',
      refreshDone: 'Refreshed.',
      previewReady: 'Preview updated — not saved yet.',
      savedNew: 'New entry saved:',
      savedChanges: 'Changes saved:',
      savedSuperseded: 'Entry superseded:',
      rejectedDone: 'Entry rejected.',
      restoredDone: 'Entry restored.',
      markedStaleDone: 'Entry marked stale.',
      dismiss: 'Dismiss',
    }

    const ZH = {
      tab: '项目记忆',
      title: '项目记忆',
      subtitle: '来自 .dsh/project 的持久化项目状态',
      refresh: '刷新',
      loading: '加载中…',
      emptyTitle: '还没有项目条目',
      emptyBody: '让 agent 记录一条决策，或调用 project_remember；条目会立即出现在这里。',
      noMatch: '没有匹配的条目。',
      errorTitle: '项目记忆加载失败',
      retry: '重试',
      handoffTitle: '最近交接',
      nextStep: '下一步',
      activeFiles: '活跃文件',
      generated: '生成于',
      brief: '简报',
      chars: '字',
      entries: '条目',
      decisions: '决策',
      constraints: '约束',
      questions: '问题',
      modules: '模块',
      bound: '绑定',
      projectLevel: '项目级',
      allModules: '全部模块',
      search: '搜索标题、标签、摘要…',
      all: '全部',
      typeDecision: '决策',
      typeConstraint: '约束',
      typeGlossary: '术语',
      typeQuestion: '问题',
      typeContract: '契约',
      typeNote: '笔记',
      statusActive: '生效',
      statusSuperseded: '已取代',
      statusRejected: '否决',
      statusProposed: '提议中',
      statusBreaking: '破坏性变更',
      entryBodyError: '条目正文加载失败。',
      clickHint: '点击条目查看完整正文',
      files: '文件',
      unset: '（未设置）',
      none: '（无）',
      graphTitle: '模块依赖图',
      graphDirection: '箭头从模块指向它依赖的模块。',
      graphNoModules: '还没有可绘制的模块。',
      graphErrors: '依赖错误',
      graphClean: '没有环依赖或悬空依赖。',
      graphBreaking: '破坏性契约',
      graphAffected: '位于破坏性依赖链上',
      graphChainTitle: '破坏性依赖链路',
      graphContracts: '破坏性契约',
      autoRecallTitle: '自动召回',
      autoRecallOn: '已开启',
      autoRecallOff: '已关闭',
      autoRecallStatsOff: '统计已关闭（autoRecallStats: false）。',
      autoRecallChecks: '次检查',
      autoRecallTokens: '含关键词',
      autoRecallInjected: '次注入',
      autoRecallEntries: '条目',
      autoRecallZeroHit: '零命中',
      autoRecallDedup: '去重跳过',
      autoRecallRestored: '压缩后恢复',
      autoRecallTop: '最近注入的条目',
      autoRecallUpdated: '更新于',
      reviewAfter: '复查时间',
      expiresAt: '过期时间',
      confidence: '置信度',
      lastUsed: '最近使用',
      accessCount: '次召回',
      scopeLabel: '范围',
      contractKey: '键',
      contractVersion: '版本',
      breakingSummary: '破坏性摘要',
      migrationSteps: '迁移步骤',
      reviewDue: '待复查',
      expired: '已过期',
      addEntry: '新增条目',
      editEntry: '编辑',
      supersede: '取代',
      reject: '否决',
      restore: '恢复',
      markStale: '标记过时',
      save: '保存',
      saving: '保存中…',
      previewDiff: '预览 diff',
      cancel: '取消',
      exportNow: '重新导出技能',
      working: '处理中…',
      addTitle: '新增记忆条目',
      editTitle: '编辑条目',
      supersedeTitle: '用新条目取代旧条目',
      previewTitle: 'Diff 预览',
      changesAdded: '新增',
      changesRemoved: '删除',
      fieldType: '类型',
      fieldStatus: '状态',
      fieldTitle: '标题',
      fieldBody: '正文（Markdown）',
      fieldTags: '标签（逗号分隔）',
      fieldScope: '范围 scope（逗号分隔）',
      fieldModule: '所属模块',
      fieldConfidence: '置信度（0–1）',
      fieldReviewAfter: '复查时间（ISO 日期/时间）',
      fieldExpiresAt: '过期时间（ISO 日期/时间）',
      fieldKey: '契约键 key',
      fieldVersion: '版本 version',
      fieldBreaking: '破坏性摘要 breaking',
      fieldMigration: '迁移步骤 migration',
      moduleAuto: '默认（绑定模块 / 项目级）',
      moduleNone: '项目级（none）',
      noDiff: '没有变化。',
      saved: '已保存。',
      exportedMsg: '技能已重新导出。',
      entryActions: '条目操作',
      briefHistoryTitle: '最近简报变化',
      briefHistoryEmpty: '还没有简报变化记录。',
      briefHistoryInitial: '首次简报',
      briefAdded: '新增',
      briefRemoved: '移除',
      autoRecallRecent: '最近自动召回命中',
      workingOn: '处理中…',
      refreshing: '刷新中…',
      exporting: '重新导出中…',
      rejecting: '否决中…',
      restoring: '恢复中…',
      markingStale: '标记中…',
      refreshDone: '已刷新。',
      previewReady: '预览已更新，尚未保存。',
      savedNew: '已新增条目：',
      savedChanges: '已保存修改：',
      savedSuperseded: '已取代条目：',
      rejectedDone: '已否决该条目。',
      restoredDone: '已恢复该条目。',
      markedStaleDone: '已标记为过时。',
      dismiss: '关闭提示',
    }

    const COLORS = {
      decision: 'var(--dsw-alias-brand-primary)',
      constraint: 'var(--dsw-alias-state-warn-primary)',
      glossary: 'var(--dsw-alias-label-secondary)',
      question: 'var(--dsw-alias-state-idle-primary)',
      contract: 'var(--dsw-alias-state-success-primary)',
      note: 'var(--dsw-alias-border-l2)',
    }
    const STATUS_COLORS = {
      active: 'var(--dsw-alias-state-success-primary)',
      superseded: 'var(--dsw-alias-state-idle-primary)',
      rejected: 'var(--dsw-alias-state-error-primary)',
      proposed: 'var(--dsw-alias-state-warn-primary)',
      breaking: 'var(--dsw-alias-state-error-primary)',
    }

    const styles = {
      root: {
        height: '100%',
        minHeight: 0,
        overflowY: 'auto',
        boxSizing: 'border-box',
        background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-primary)',
        padding: '20px 24px 48px',
        font: 'inherit',
      },
      header: { display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' },
      title: { margin: 0, fontSize: 16, fontWeight: 600 },
      subtitle: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      spacer: { flex: 1 },
      button: {
        fontSize: 12,
        padding: '4px 12px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        cursor: 'pointer',
      },
      panel: {
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
        borderRadius: 12,
        padding: '14px 16px',
        marginTop: 16,
      },
      panelTitle: { margin: '0 0 8px', fontSize: 13, fontWeight: 600 },
      chips: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 14 },
      chip: {
        fontSize: 12,
        padding: '3px 10px',
        borderRadius: 999,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
        cursor: 'pointer',
      },
      chipActive: {
        borderColor: 'var(--dsw-alias-brand-primary)',
        color: 'var(--dsw-alias-brand-primary)',
        fontWeight: 600,
        boxShadow: 'inset 0 0 0 1px var(--dsw-alias-brand-primary)',
      },
      search: {
        marginTop: 12,
        width: '100%',
        boxSizing: 'border-box',
        padding: '8px 12px',
        borderRadius: 10,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 13,
        outline: 'none',
      },
      list: { marginTop: 14, display: 'flex', flexDirection: 'column', gap: 8 },
      row: {
        display: 'block',
        width: '100%',
        textAlign: 'left',
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
        borderRadius: 10,
        padding: '10px 12px',
        cursor: 'pointer',
        color: 'inherit',
        font: 'inherit',
      },
      rowTop: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      rowTitle: { fontSize: 13, fontWeight: 600, flex: 1, minWidth: 160 },
      badge: {
        fontSize: 10,
        lineHeight: '16px',
        padding: '0 6px',
        borderRadius: 6,
        border: '1px solid currentColor',
      },
      meta: {
        display: 'flex',
        gap: 8,
        flexWrap: 'wrap',
        alignItems: 'center',
        marginTop: 6,
        fontSize: 11,
        color: 'var(--dsw-alias-label-secondary)',
      },
      summary: { marginTop: 6, fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      body: {
        marginTop: 10,
        paddingTop: 10,
        borderTop: '1px dashed var(--dsw-alias-border-l1)',
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        fontSize: 12,
        lineHeight: 1.6,
        color: 'var(--dsw-alias-label-primary)',
      },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 11 },
      muted: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      errorText: { fontSize: 12, color: 'var(--dsw-alias-state-error-primary)' },
      empty: { textAlign: 'center', padding: '40px 16px' },
      emptyTitle: { fontSize: 14, fontWeight: 600, margin: '0 0 6px' },
      graphScroll: {
        marginTop: 10,
        overflowX: 'auto',
        overflowY: 'hidden',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 10,
        background: 'var(--dsw-alias-bg-base)',
      },
      graphErrorBox: {
        marginTop: 10,
        padding: '8px 10px',
        border: '1px solid var(--dsw-alias-state-error-primary)',
        borderRadius: 8,
        color: 'var(--dsw-alias-state-error-primary)',
        fontSize: 12,
        lineHeight: 1.6,
      },
      graphOkBox: {
        marginTop: 10,
        fontSize: 12,
        color: 'var(--dsw-alias-state-success-primary)',
      },
      legend: {
        display: 'flex',
        gap: 14,
        flexWrap: 'wrap',
        marginTop: 10,
        fontSize: 11,
        color: 'var(--dsw-alias-label-secondary)',
      },
      legendSwatch: {
        display: 'inline-block',
        width: 10,
        height: 10,
        borderRadius: 3,
        border: '2px solid currentColor',
        marginRight: 5,
        verticalAlign: '-1px',
      },
      statGrid: { display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10 },
      statTile: {
        fontSize: 11,
        color: 'var(--dsw-alias-label-secondary)',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 8,
        padding: '5px 8px',
        background: 'var(--dsw-alias-bg-base)',
      },
      detailBox: {
        marginTop: 10,
        paddingTop: 10,
        borderTop: '1px dashed var(--dsw-alias-border-l1)',
        display: 'flex',
        flexDirection: 'column',
        gap: 5,
        fontSize: 12,
      },
      detailLine: { display: 'flex', gap: 8, alignItems: 'baseline', lineHeight: 1.5 },
      detailLabel: {
        flex: '0 0 auto',
        minWidth: 84,
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: 11,
      },
      detailValue: { whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
      warnText: { color: 'var(--dsw-alias-state-warn-primary)' },
      chainList: { marginTop: 8, fontSize: 12, color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.7 },
      headerActions: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' },
      buttonPrimary: {
        fontSize: 12,
        padding: '4px 12px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-brand-primary)',
        background: 'var(--dsw-alias-brand-primary)',
        color: 'var(--dsw-alias-bg-base)',
        cursor: 'pointer',
      },
      buttonDanger: {
        fontSize: 12,
        padding: '4px 12px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-state-error-primary)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-state-error-primary)',
        cursor: 'pointer',
      },
      buttonSmall: {
        fontSize: 11,
        padding: '2px 8px',
        borderRadius: 7,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-secondary)',
        cursor: 'pointer',
      },
      notice: { marginTop: 10, fontSize: 12, color: 'var(--dsw-alias-state-success-primary)' },
      errorBanner: {
        marginTop: 10,
        padding: '8px 10px',
        border: '1px solid var(--dsw-alias-state-error-primary)',
        borderRadius: 8,
        color: 'var(--dsw-alias-state-error-primary)',
        fontSize: 12,
        lineHeight: 1.5,
      },
      formGrid: {
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
        gap: 10,
        marginTop: 12,
      },
      field: { display: 'flex', flexDirection: 'column', gap: 4 },
      fieldWide: { display: 'flex', flexDirection: 'column', gap: 4, gridColumn: '1 / -1' },
      fieldLabel: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' },
      input: {
        width: '100%',
        boxSizing: 'border-box',
        padding: '6px 8px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        fontSize: 12,
        outline: 'none',
      },
      textarea: {
        width: '100%',
        boxSizing: 'border-box',
        padding: '6px 8px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-primary)',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        fontSize: 12,
        lineHeight: 1.5,
        resize: 'vertical',
        outline: 'none',
      },
      formActions: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 },
      diffBox: {
        marginTop: 10,
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 8,
        background: 'var(--dsw-alias-bg-base)',
        maxHeight: 360,
        overflow: 'auto',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        fontSize: 11,
        lineHeight: 1.55,
        padding: '6px 0',
      },
      diffLine: { whiteSpace: 'pre', padding: '0 10px' },
      diffAdd: { whiteSpace: 'pre', padding: '0 10px', color: 'var(--dsw-alias-state-success-primary)', background: 'rgba(46, 204, 113, 0.08)' },
      diffDel: { whiteSpace: 'pre', padding: '0 10px', color: 'var(--dsw-alias-state-error-primary)', background: 'rgba(231, 76, 60, 0.08)' },
      rowActions: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 10 },
      briefEvent: { marginTop: 8, fontSize: 12, lineHeight: 1.6 },
      briefDelta: { display: 'flex', flexDirection: 'column', gap: 2, marginTop: 4, paddingLeft: 8, borderLeft: '2px solid var(--dsw-alias-border-l1)' },
      footer: { marginTop: 18, display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' },
    }

    async function fetchJson(url, signal) {
      const response = await fetch(url, { signal, headers: { accept: 'application/json' } })
      const value = await response.json().catch(() => null)
      if (!response.ok || value === null || value.ok !== true) {
        const detail = value && typeof value.error === 'string' ? value.error : `HTTP ${response.status}`
        throw new Error(detail)
      }
      return value
    }

    async function mutateJson(payload) {
      const response = await fetch('/dsh-project/api/mutate', {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-dsh-project-api': 'mutate',
        },
        body: JSON.stringify(payload),
      })
      const value = await response.json().catch(() => null)
      if (!response.ok || value === null || value.ok !== true) {
        const detail = value && typeof value.error === 'string' ? value.error : `HTTP ${response.status}`
        throw new Error(detail)
      }
      return value
    }

    function makeView(t) {
      const typeLabel = (type) => t(`type${type.charAt(0).toUpperCase()}${type.slice(1)}`)
      const statusLabel = (status) => t(`status${status.charAt(0).toUpperCase()}${status.slice(1)}`)
      const typeFilters = ['', 'decision', 'constraint', 'glossary', 'question', 'contract', 'note']
      const shorten = (value, max) => {
        const text = String(value ?? '')
        return text.length > max ? `${text.slice(0, Math.max(1, max - 1))}…` : text
      }
      const busyContent = (active, text, idle) =>
        active
          ? [h('span', { key: 'spinner', className: 'dsh-pc-spinner', 'aria-hidden': 'true' }), text]
          : idle

      function layoutGraph(graph) {
        const nodes = Array.isArray(graph?.nodes) ? graph.nodes : []
        const byId = new Map(nodes.map((node) => [node.id, node]))
        const depsOf = (id) => (byId.get(id)?.deps ?? []).filter((dep) => byId.has(dep) && dep !== id)
        const depth = new Map()
        const visiting = new Set()
        const depthOf = (id) => {
          if (depth.has(id)) return depth.get(id)
          if (visiting.has(id)) return 0
          visiting.add(id)
          let value = 0
          for (const dep of depsOf(id)) value = Math.max(value, depthOf(dep) + 1)
          visiting.delete(id)
          value = Math.min(value, Math.max(0, nodes.length - 1))
          depth.set(id, value)
          return value
        }
        for (const node of nodes) depthOf(node.id)
        const columns = new Map()
        for (const node of [...nodes].sort((left, right) => left.id.localeCompare(right.id))) {
          const column = depth.get(node.id) ?? 0
          const list = columns.get(column) ?? []
          list.push(node)
          columns.set(column, list)
        }
        const nodeW = 176
        const nodeH = 50
        const gapX = 58
        const gapY = 20
        const pad = 16
        const maxCol = Math.max(0, ...columns.keys())
        const maxRows = Math.max(0, ...[...columns.values()].map((list) => list.length))
        const positions = new Map()
        for (const [column, list] of columns) {
          for (let row = 0; row < list.length; row += 1) {
            positions.set(list[row].id, {
              x: pad + column * (nodeW + gapX),
              y: pad + row * (nodeH + gapY),
            })
          }
        }
        const width = pad * 2 + (maxCol + 1) * nodeW + maxCol * gapX
        const height = pad * 2 + Math.max(1, maxRows) * nodeH + Math.max(0, maxRows - 1) * gapY
        return {
          nodes,
          edges: Array.isArray(graph?.edges) ? graph.edges : [],
          positions,
          nodeW,
          nodeH,
          width: Math.max(300, width),
          height: Math.max(82, height),
        }
      }

      function GraphPanel({ graph }) {
        if (!graph || !Array.isArray(graph.nodes) || graph.nodes.length === 0) {
          return h(
            'section',
            { style: styles.panel },
            h('h3', { style: styles.panelTitle }, t('graphTitle')),
            h('div', { style: styles.muted }, t('graphNoModules')),
          )
        }
        const layout = layoutGraph(graph)
        const edges = layout.edges
          .map((edge, index) => {
            const from = layout.positions.get(edge.from)
            const to = layout.positions.get(edge.to)
            if (!from || !to) return null
            const x1 = from.x
            const y1 = from.y + layout.nodeH / 2
            const x2 = to.x + layout.nodeW
            const y2 = to.y + layout.nodeH / 2
            const bend = Math.max(28, Math.abs(x1 - x2) * 0.35)
            return h('path', {
              key: `edge-${edge.from}-${edge.to}-${index}`,
              d: `M ${x1} ${y1} C ${x1 - bend} ${y1}, ${x2 + bend} ${y2}, ${x2} ${y2}`,
              fill: 'none',
              stroke: edge.breaking
                ? 'var(--dsw-alias-state-error-primary)'
                : 'var(--dsw-alias-border-l2)',
              strokeWidth: edge.breaking ? 2.4 : 1.2,
              markerEnd: edge.breaking
                ? 'url(#dsh-project-arrow-breaking)'
                : 'url(#dsh-project-arrow)',
            })
          })
          .filter(Boolean)
        const nodes = layout.nodes.map((node) => {
          const position = layout.positions.get(node.id)
          const ownBreaking = Array.isArray(node.breakingContracts) && node.breakingContracts.length > 0
          const stroke = ownBreaking
            ? 'var(--dsw-alias-state-error-primary)'
            : node.onBreakingChain
              ? 'var(--dsw-alias-state-warn-primary)'
              : 'var(--dsw-alias-border-l2)'
          return h(
            'g',
            { key: `node-${node.id}`, transform: `translate(${position.x},${position.y})` },
            h('rect', {
              width: layout.nodeW,
              height: layout.nodeH,
              rx: 10,
              fill: 'var(--dsw-alias-bg-layer-1)',
              stroke,
              strokeWidth: ownBreaking ? 2.4 : node.onBreakingChain ? 2 : 1.2,
            }),
            h(
              'text',
              { x: 10, y: 19, style: { fontSize: 11, fontWeight: 600, fill: 'var(--dsw-alias-label-primary)' } },
              shorten(node.id, 24),
            ),
            h(
              'text',
              { x: 10, y: 34, style: { fontSize: 10, fill: 'var(--dsw-alias-label-secondary)' } },
              shorten(`${node.title ?? ''}${node.status && node.status !== 'active' ? ` · ${node.status}` : ''}`, 28),
            ),
          )
        })
        const hasBreaking = layout.nodes.some(
          (node) => node.onBreakingChain || (Array.isArray(node.breakingContracts) && node.breakingContracts.length > 0),
        )
        const chains = Array.isArray(graph.breakingChains) ? graph.breakingChains : []
        return h(
          'section',
          { style: styles.panel },
          h('h3', { style: styles.panelTitle }, t('graphTitle')),
          h('div', { style: styles.muted }, t('graphDirection')),
          Array.isArray(graph.errors) && graph.errors.length > 0
            ? h(
                'div',
                { style: styles.graphErrorBox, role: 'alert' },
                h('strong', null, t('graphErrors')),
                ...graph.errors.map((error, index) => h('div', { key: `graph-error-${index}` }, `• ${error}`)),
              )
            : h('div', { style: styles.graphOkBox }, t('graphClean')),
          hasBreaking
            ? h(
                'div',
                { style: styles.legend },
                h(
                  'span',
                  null,
                  h('span', {
                    style: { ...styles.legendSwatch, color: 'var(--dsw-alias-state-error-primary)' },
                  }),
                  t('graphBreaking'),
                ),
                h(
                  'span',
                  null,
                  h('span', {
                    style: { ...styles.legendSwatch, color: 'var(--dsw-alias-state-warn-primary)' },
                  }),
                  t('graphAffected'),
                ),
              )
            : null,
          h(
            'div',
            { style: styles.graphScroll },
            h(
              'svg',
              {
                width: layout.width,
                height: layout.height,
                viewBox: `0 0 ${layout.width} ${layout.height}`,
                role: 'img',
                'aria-label': t('graphTitle'),
                style: { display: 'block' },
              },
              h(
                'defs',
                null,
                h(
                  'marker',
                  { id: 'dsh-project-arrow', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' },
                  h('path', { d: 'M 0 0 L 10 5 L 0 10 z', fill: 'var(--dsw-alias-border-l2)' }),
                ),
                h(
                  'marker',
                  { id: 'dsh-project-arrow-breaking', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' },
                  h('path', { d: 'M 0 0 L 10 5 L 0 10 z', fill: 'var(--dsw-alias-state-error-primary)' }),
                ),
              ),
              ...edges,
              ...nodes,
            ),
          ),
          chains.length > 0
            ? h(
                'div',
                { style: styles.chainList },
                h('strong', null, t('graphChainTitle')),
                ...chains.slice(0, 12).map((chain, index) =>
                  h(
                    'div',
                    { key: `chain-${index}` },
                    `${chain.path.join(' → ')} — ${chain.contracts
                      .map((contract) =>
                        `${contract.key ? `${contract.key}${contract.version ? `@${contract.version}` : ''} · ` : ''}${contract.title}`,
                      )
                      .join(' / ')}`,
                  ),
                ),
              )
            : null,
        )
      }

      function AutoRecallPanel({ autoRecall, entriesById }) {
        if (!autoRecall) return null
        const stats = autoRecall.stats
        const tiles = stats
          ? [
              [stats.checks, t('autoRecallChecks')],
              [stats.withTokens, t('autoRecallTokens')],
              [stats.injected, t('autoRecallInjected')],
              [stats.entriesInjected, t('autoRecallEntries')],
              [stats.zeroHit, t('autoRecallZeroHit')],
              [stats.duplicateSuppressed, t('autoRecallDedup')],
              [stats.restoredAfterCompaction, t('autoRecallRestored')],
            ]
          : []
        const recentRows = []
        if (stats && Array.isArray(stats.recent)) {
          for (const event of [...stats.recent].reverse()) {
            for (const item of event?.scores ?? []) {
              recentRows.push({
                at: event.at,
                id: item.id,
                score: item.score,
                restored: event.restored === true,
                info: stats.byEntry?.[item.id],
              })
              if (recentRows.length >= 6) break
            }
            if (recentRows.length >= 6) break
          }
        }
        if (recentRows.length === 0 && stats && stats.byEntry && typeof stats.byEntry === 'object') {
          for (const [id, info] of Object.entries(stats.byEntry)
            .sort((left, right) => String(right[1]?.lastInjectedAt ?? '').localeCompare(String(left[1]?.lastInjectedAt ?? '')))
            .slice(0, 6)) {
            recentRows.push({ at: info?.lastInjectedAt, id, score: info?.lastScore, restored: false, info })
          }
        }
        const entries = recentRows
        return h(
          'section',
          { style: styles.panel },
          h('h3', { style: styles.panelTitle }, t('autoRecallTitle')),
          h(
            'div',
            { style: styles.muted },
            `${autoRecall.enabled ? t('autoRecallOn') : t('autoRecallOff')} · max ${autoRecall.maxHits} / ${autoRecall.chars} chars · min score ${autoRecall.minScore}${autoRecall.log ? ' · log on' : ''}`,
          ),
          stats === null
            ? h('div', { style: { ...styles.muted, marginTop: 8 } }, t('autoRecallStatsOff'))
            : h(
                'div',
                { style: styles.statGrid },
                ...tiles.map(([value, label], index) =>
                  h('span', { key: `ar-stat-${index}`, style: styles.statTile }, `${value} ${label}`),
                ),
              ),
          stats && stats.updatedAt
            ? h(
                'div',
                { style: { ...styles.muted, marginTop: 8 } },
                `${t('autoRecallUpdated')} ${String(stats.updatedAt).slice(0, 19).replace('T', ' ')}`,
              )
            : null,
          entries.length > 0
            ? h(
                'div',
                { style: { ...styles.muted, marginTop: 10 } },
                h('div', { style: { marginBottom: 4 } }, t('autoRecallRecent')),
                ...entries.map((item, index) => {
                  const info = item.info
                  const sources = info?.lastSources
                    ? Object.entries(info.lastSources)
                        .filter(([, count]) => count > 0)
                        .map(([field]) => field)
                        .join('+')
                    : ''
                  const title = entriesById && entriesById.get(item.id) ? entriesById.get(item.id).title : ''
                  return h(
                    'div',
                    { key: `ar-entry-${index}`, style: styles.mono },
                    `${String(item.at ?? '').slice(11, 19)} · ${item.id}${title ? ` · ${shorten(title, 36)}` : ''}` +
                      ` · score ${item.score ?? info?.lastScore ?? '—'}${sources ? ` [${sources}]` : ''}` +
                      `${item.restored ? ' · restored' : ''}`,
                  )
                }),
              )
            : null,
        )
      }

      function extractEntryBody(raw) {
        const text = String(raw ?? '').replace(/\r\n/g, '\n')
        if (!text.startsWith('---')) return text
        const end = text.indexOf('\n---', 3)
        if (end < 0) return text
        return text.slice(end + 4).replace(/^\n+/, '')
      }

      function splitList(text) {
        return String(text ?? '')
          .split(/[,，\n]+/)
          .map((item) => item.trim())
          .filter((item) => item.length > 0)
      }

      function buildEntryPayload(fields) {
        const payload = {
          type: fields.type,
          title: fields.title,
          body: fields.body,
          tags: splitList(fields.tags),
          scope: splitList(fields.scope),
          status: fields.status,
          reviewAfter: String(fields.reviewAfter ?? '').trim() || null,
          expiresAt: String(fields.expiresAt ?? '').trim() || null,
        }
        if (fields.module !== undefined && fields.module !== '__auto__') payload.module = fields.module
        if (String(fields.confidence ?? '').trim() === '') payload.confidence = null
        else {
          const confidence = Number(fields.confidence)
          if (!Number.isFinite(confidence)) throw new Error('confidence must be a number between 0 and 1')
          payload.confidence = confidence
        }
        if (fields.type === 'contract') {
          payload.key = String(fields.key ?? '').trim() || null
          payload.version = String(fields.version ?? '').trim() || null
          payload.breaking = String(fields.breaking ?? '').trim() || null
          payload.migration = String(fields.migration ?? '').trim() || null
        }
        return payload
      }

      function EditorPanel({ editor, busy, moduleOptions, onField, onPreview, onSave, onCancel, panelRef }) {
        const fields = editor.fields
        const anyBusy = Boolean(busy)
        const title =
          editor.mode === 'create'
            ? t('addTitle')
            : editor.mode === 'edit'
              ? t('editTitle')
              : t('supersedeTitle')
        const typeOptions = ['decision', 'constraint', 'glossary', 'question', 'contract', 'note'].map((value) => ({
          value,
          label: typeLabel(value),
        }))
        const statusOptions = ['active', 'rejected', 'proposed', 'breaking'].map((value) => ({
          value,
          label: statusLabel(value),
        }))
        const textField = (label, name, options = {}) => {
          if (options.options) {
            return h(
              'label',
              { key: name, style: options.wide ? styles.fieldWide : styles.field },
              h('span', { style: styles.fieldLabel }, label),
              h(
                'select',
                {
                  style: styles.input,
                  value: fields[name],
                  disabled: options.disabled === true,
                  onChange: (event) => onField(name, event.target.value),
                },
                ...options.options.map((option) => h('option', { key: option.value, value: option.value }, option.label)),
              ),
            )
          }
          return h(
            'label',
            { key: name, style: options.wide ? styles.fieldWide : styles.field },
            h('span', { style: styles.fieldLabel }, label),
            options.multiline
              ? h('textarea', {
                  style: { ...styles.textarea, minHeight: options.rows ? options.rows * 18 : 120 },
                  value: fields[name],
                  rows: options.rows ?? 8,
                  placeholder: options.placeholder ?? '',
                  onChange: (event) => onField(name, event.target.value),
                })
              : h('input', {
                  style: styles.input,
                  type: options.inputType ?? 'text',
                  value: fields[name],
                  placeholder: options.placeholder ?? '',
                  'data-dsh-pc-autofocus': name === 'title' ? 'true' : undefined,
                  onChange: (event) => onField(name, event.target.value),
                }),
          )
        }
        return h(
          'section',
          {
            ref: panelRef,
            style: styles.panel,
            className: 'dsh-pc-panel-target',
            tabIndex: -1,
            'aria-label': title,
          },
          h('h3', { style: styles.panelTitle }, title),
          editor.mode === 'supersede'
            ? h('div', { style: styles.muted }, `${editor.id} → new entry (old entry becomes superseded)`)
            : null,
          h(
            'div',
            { style: styles.formGrid },
            textField(t('fieldType'), 'type', { options: typeOptions, disabled: editor.mode === 'edit' }),
            textField(t('fieldStatus'), 'status', { options: statusOptions }),
            textField(t('fieldModule'), 'module', { options: moduleOptions }),
            textField(t('fieldTitle'), 'title', { wide: true, placeholder: t('fieldTitle') }),
            textField(t('fieldBody'), 'body', { wide: true, multiline: true, rows: 8 }),
            textField(t('fieldTags'), 'tags', { placeholder: 'tag-a, tag-b' }),
            textField(t('fieldScope'), 'scope', { placeholder: 'packages/alpha, alpha, tag:frontend' }),
            textField(t('fieldConfidence'), 'confidence', { placeholder: '0–1' }),
            textField(t('fieldReviewAfter'), 'reviewAfter', { placeholder: '2026-12-31T00:00:00.000Z' }),
            textField(t('fieldExpiresAt'), 'expiresAt', { placeholder: '2027-01-31T00:00:00.000Z' }),
            fields.type === 'contract'
              ? [
                  textField(t('fieldKey'), 'key'),
                  textField(t('fieldVersion'), 'version'),
                  textField(t('fieldBreaking'), 'breaking', { wide: true }),
                  textField(t('fieldMigration'), 'migration', { wide: true }),
                ]
              : null,
          ),
          h(
            'div',
            { style: styles.formActions },
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-pc-btn dsh-pc-btn--primary',
                style: styles.buttonPrimary,
                disabled: anyBusy,
                'aria-busy': busy === 'save' ? 'true' : undefined,
                onClick: onSave,
              },
              busyContent(busy === 'save', t('saving'), t('save')),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-pc-btn dsh-pc-btn--secondary',
                style: styles.button,
                disabled: anyBusy,
                'aria-busy': busy === 'preview' ? 'true' : undefined,
                onClick: onPreview,
              },
              busyContent(busy === 'preview', t('working'), t('previewDiff')),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-pc-btn dsh-pc-btn--secondary',
                style: styles.button,
                disabled: anyBusy,
                onClick: onCancel,
              },
              t('cancel'),
            ),
          ),
        )
      }

      function DiffPanel({ diffState, panelRef }) {
        if (!diffState) return null
        const rows = Array.isArray(diffState.rows) ? diffState.rows : []
        return h(
          'section',
          {
            ref: panelRef,
            style: styles.panel,
            className: 'dsh-pc-panel-target',
            tabIndex: -1,
            role: 'region',
            'aria-label': diffState.title || t('previewTitle'),
          },
          h('h3', { style: styles.panelTitle }, diffState.title || t('previewTitle')),
          h(
            'div',
            { style: styles.muted },
            `+${diffState.summary?.added ?? 0} ${t('changesAdded')} · -${diffState.summary?.removed ?? 0} ${t('changesRemoved')}`,
          ),
          rows.length === 0
            ? h('div', { style: { ...styles.muted, marginTop: 8 } }, t('noDiff'))
            : h(
                'div',
                { style: styles.diffBox },
                ...rows.map((row, index) =>
                  h(
                    'div',
                    {
                      key: `diff-${index}`,
                      style:
                        row.type === 'add' ? styles.diffAdd : row.type === 'del' ? styles.diffDel : styles.diffLine,
                    },
                    `${row.type === 'add' ? '+' : row.type === 'del' ? '-' : ' '} ${row.text}`,
                  ),
                ),
              ),
        )
      }

      function BriefHistoryPanel({ history }) {
        if (!history) return null
        const events = Array.isArray(history.events) ? history.events : []
        const itemList = (event) => [
          ...(event.decisions || []).map((item) => ({ key: `d:${item.id}`, label: `[decision] ${shorten(item.title, 44)}` })),
          ...(event.questions || []).map((item) => ({ key: `q:${item.id}`, label: `[question] ${shorten(item.title, 44)}` })),
          ...(event.contracts || []).map((item) => ({ key: `c:${item.id}`, label: `[contract:${item.status}] ${shorten(item.title, 44)}` })),
        ]
        return h(
          'section',
          { style: styles.panel },
          h('h3', { style: styles.panelTitle }, t('briefHistoryTitle')),
          events.length === 0
            ? h('div', { style: styles.muted }, t('briefHistoryEmpty'))
            : h(
                'div',
                null,
                ...events
                  .map((event, index) => ({ event, previous: index > 0 ? events[index - 1] : null }))
                  .reverse()
                  .slice(0, 5)
                  .map(({ event, previous }, index) => {
                    const currentItems = itemList(event)
                    const previousItems = previous ? itemList(previous) : []
                    const previousKeys = new Set(previousItems.map((item) => item.key))
                    const currentKeys = new Set(currentItems.map((item) => item.key))
                    const added = currentItems.filter((item) => !previousKeys.has(item.key))
                    const removed = previousItems.filter((item) => !currentKeys.has(item.key))
                    const delta =
                      previous === null
                        ? t('briefHistoryInitial')
                        : `${t('briefAdded')} ${added.length} · ${t('briefRemoved')} ${removed.length}`
                    return h(
                      'div',
                      { key: `brief-${index}-${event.at}`, style: styles.briefEvent },
                      h(
                        'div',
                        null,
                        `${String(event.at ?? '').slice(0, 19).replace('T', ' ')} · ${event.form || 'brief'} · ${event.chars ?? 0} chars · ${t('entries')} ${event.counts?.activeTotal ?? event.counts?.total ?? 0}`,
                      ),
                      h('div', { style: styles.muted }, delta),
                      h(
                        'div',
                        { style: styles.briefDelta },
                        ...added.map((item) => h('span', { key: `add-${item.key}`, style: styles.warnText }, `+ ${item.label}`)),
                        ...removed.map((item) => h('span', { key: `del-${item.key}`, style: styles.errorText }, `- ${item.label}`)),
                      ),
                    )
                  }),
              ),
        )
      }

      function Toast({ kind, message, onDismiss, dismissLabel }) {
        return h(
          'div',
          {
            className: `dsh-pc-toast dsh-pc-toast--${kind}`,
            role: kind === 'error' ? 'alert' : 'status',
            'aria-atomic': 'true',
          },
          h('span', { className: 'dsh-pc-toast-mark', 'aria-hidden': 'true' }, kind === 'error' ? '!' : '✓'),
          h('span', { className: 'dsh-pc-toast-text' }, message),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-pc-toast-close',
              title: dismissLabel,
              'aria-label': dismissLabel,
              onClick: onDismiss,
            },
            '×',
          ),
        )
      }

      return function ProjectMemoryView(props) {
        const sessionId = props && props.sessionId ? props.sessionId : ''
        const [reloadKey, setReloadKey] = useState(0)
        const [state, setState] = useState({ status: 'loading', data: null, error: '' })
        const [query, setQuery] = useState('')
        const [typeFilter, setTypeFilter] = useState('')
        const [moduleFilter, setModuleFilter] = useState('')
        const [expandedPath, setExpandedPath] = useState('')
        const [bodies, setBodies] = useState({})
        const [bodyError, setBodyError] = useState('')
        const [editor, setEditor] = useState(null)
        const [diffState, setDiffState] = useState(null)
        const [busy, setBusy] = useState('')
        const [editorFocusKey, setEditorFocusKey] = useState(0)
        const [notice, setNotice] = useState('')
        const [actionError, setActionError] = useState('')
        const busyRef = useRef('')
        const manualRefreshRef = useRef(false)
        const editorRef = useRef(null)
        const diffRef = useRef(null)

        const beginBusy = (token) => {
          if (busyRef.current) return false
          busyRef.current = token
          setBusy(token)
          return true
        }

        const endBusy = (token) => {
          if (busyRef.current !== token) return
          busyRef.current = ''
          setBusy('')
        }

        useEffect(() => {
          if (!notice) return undefined
          const timer = setTimeout(() => setNotice(''), 5000)
          return () => clearTimeout(timer)
        }, [notice])

        useEffect(() => {
          if (!sessionId) {
            endBusy('refresh')
            setState({ status: 'error', data: null, error: 'No session id' })
            return undefined
          }
          const controller = new AbortController()
          let alive = true
          setState((previous) => ({
            status: previous.data ? 'refreshing' : 'loading',
            data: previous.data,
            error: '',
          }))
          fetchJson(`/dsh-project/api/state?sessionId=${encodeURIComponent(sessionId)}`, controller.signal)
            .then((data) => {
              if (!alive) return
              setState({ status: 'ready', data, error: '' })
              if (manualRefreshRef.current) {
                manualRefreshRef.current = false
                setNotice(t('refreshDone'))
              }
            })
            .catch((error) => {
              if (!alive || !error || error.name === 'AbortError') return
              setState({ status: 'error', data: null, error: String(error.message || error) })
              if (manualRefreshRef.current) {
                manualRefreshRef.current = false
                setActionError(String(error.message || error))
              }
            })
            .finally(() => {
              if (alive) endBusy('refresh')
            })
          return () => {
            alive = false
            controller.abort()
          }
        }, [sessionId, reloadKey])

        useEffect(() => {
          if (editorFocusKey === 0 || editor === null) return
          const node = editorRef.current
          if (!node) return
          if (typeof node.scrollIntoView === 'function') {
            node.scrollIntoView({ block: 'nearest', behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
          }
          const input =
            typeof node.querySelector === 'function' ? node.querySelector('[data-dsh-pc-autofocus="true"]') : null
          if (input && typeof input.focus === 'function') input.focus({ preventScroll: true })
        }, [editorFocusKey])

        useEffect(() => {
          if (diffState === null) return
          const node = diffRef.current
          if (!node) return
          if (typeof node.scrollIntoView === 'function') {
            node.scrollIntoView({ block: 'nearest', behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
          }
          if (typeof node.focus === 'function') node.focus({ preventScroll: true })
        }, [diffState])

        const entries = useMemo(() => {
          const data = state.data
          if (!data || !Array.isArray(data.entries)) return []
          const needle = query.trim().toLowerCase()
          return data.entries.filter((entry) => {
            if (typeFilter && entry.type !== typeFilter) return false
            if (moduleFilter !== '' && (entry.module || '') !== moduleFilter) return false
            if (!needle) return true
            const haystack = [
              entry.id,
              entry.title,
              entry.summary,
              entry.module || '',
              entry.key || '',
              ...(entry.tags || []),
              ...(entry.scope || []),
            ]
              .join(' ')
              .toLowerCase()
            return haystack.includes(needle)
          })
        }, [state.data, query, typeFilter, moduleFilter])

        const ensureBody = async (entry) => {
          if (bodies[entry.path] !== undefined) return bodies[entry.path]
          setBodyError('')
          const value = await fetchJson(
            `/dsh-project/api/entry?sessionId=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(entry.path)}`,
            undefined,
          )
          setBodies((previous) => ({ ...previous, [entry.path]: value.body }))
          return value.body
        }

        const openEntry = (entry) => {
          if (expandedPath === entry.path) {
            setExpandedPath('')
            return
          }
          setExpandedPath(entry.path)
          ensureBody(entry).catch((error) => setBodyError(String((error && error.message) || error)))
        }

        const startCreate = () => {
          setActionError('')
          setNotice('')
          setDiffState(null)
          setEditor({
            mode: 'create',
            id: null,
            fields: {
              type: 'decision',
              status: 'active',
              module: moduleFilter || '__auto__',
              title: '',
              body: '',
              tags: '',
              scope: '',
              confidence: '',
              reviewAfter: '',
              expiresAt: '',
              key: '',
              version: '',
              breaking: '',
              migration: '',
            },
          })
          setEditorFocusKey((key) => key + 1)
        }

        const startEdit = async (entry, mode) => {
          const token = `load:${mode}:${entry.id}`
          if (!beginBusy(token)) return
          setActionError('')
          setNotice('')
          setDiffState(null)
          try {
            const raw = await ensureBody(entry)
            setEditor({
              mode,
              id: entry.id,
              fields: {
                type: entry.type,
                status: mode === 'supersede' ? 'active' : entry.status,
                module: entry.module || 'none',
                title: entry.title || '',
                body: extractEntryBody(raw),
                tags: (entry.tags || []).join(', '),
                scope: (entry.scope || []).join(', '),
                confidence: entry.confidence === null || entry.confidence === undefined ? '' : String(entry.confidence),
                reviewAfter: mode === 'supersede' ? '' : entry.reviewAfter || '',
                expiresAt: mode === 'supersede' ? '' : entry.expiresAt || '',
                key: entry.key || '',
                version: entry.version || '',
                breaking: entry.breaking || '',
                migration: entry.migration || '',
              },
            })
            setEditorFocusKey((key) => key + 1)
          } catch (error) {
            setActionError(String((error && error.message) || error))
          } finally {
            endBusy(token)
          }
        }

        const onEditorField = (name, value) => {
          setEditor((previous) =>
            previous === null ? previous : { ...previous, fields: { ...previous.fields, [name]: value } },
          )
        }

        const runPreview = async () => {
          const draft = editor
          if (draft === null) return
          if (!beginBusy('preview')) return
          setActionError('')
          setNotice('')
          try {
            const result = await mutateJson({
              sessionId,
              action: 'preview',
              ...(draft.id ? { id: draft.id } : {}),
              ...(draft.mode === 'supersede' ? { mode: 'supersede' } : {}),
              entry: buildEntryPayload(draft.fields),
            })
            setDiffState({ title: t('previewTitle'), rows: result.diff, summary: result.summary })
            setNotice(t('previewReady'))
          } catch (error) {
            setActionError(String((error && error.message) || error))
          } finally {
            endBusy('preview')
          }
        }

        const saveEditor = async () => {
          const draft = editor
          if (draft === null) return
          if (!beginBusy('save')) return
          setActionError('')
          setNotice('')
          try {
            const action = draft.mode === 'create' ? 'create' : draft.mode === 'edit' ? 'update' : 'supersede'
            const result = await mutateJson({
              sessionId,
              action,
              ...(draft.id ? { id: draft.id } : {}),
              entry: buildEntryPayload(draft.fields),
            })
            const savedId = result.id || draft.id || ''
            setNotice(
              action === 'create'
                ? `${t('savedNew')} ${savedId}`.trim()
                : action === 'update'
                  ? `${t('savedChanges')} ${savedId}`.trim()
                  : `${t('savedSuperseded')} ${draft.id || ''} → ${savedId}`,
            )
            setDiffState({
              title: `${action} · ${savedId}`,
              rows: result.diff || [],
              summary: result.summary || { added: 0, removed: 0 },
            })
            setEditor(null)
            setBodies({})
            setExpandedPath('')
            setBodyError('')
            setReloadKey((key) => key + 1)
          } catch (error) {
            setActionError(String((error && error.message) || error))
          } finally {
            endBusy('save')
          }
        }

        const quickAction = async (action, entry) => {
          const token = `${action}:${entry.id}`
          if (!beginBusy(token)) return
          setActionError('')
          setNotice('')
          setDiffState(null)
          try {
            const result = await mutateJson({ sessionId, action, id: entry.id })
            const successKey =
              action === 'reject' ? 'rejectedDone' : action === 'restore' ? 'restoredDone' : action === 'mark-stale' ? 'markedStaleDone' : ''
            setNotice(successKey ? t(successKey) : result.message || t('saved'))
            if (Array.isArray(result.diff) && result.diff.length > 0) {
              setDiffState({
                title: `${action} · ${entry.id}`,
                rows: result.diff,
                summary: result.summary || { added: 0, removed: 0 },
              })
            }
            setBodies({})
            setExpandedPath('')
            setReloadKey((key) => key + 1)
          } catch (error) {
            setActionError(String((error && error.message) || error))
          } finally {
            endBusy(token)
          }
        }

        const exportSkillsNow = async () => {
          if (!beginBusy('export')) return
          setActionError('')
          setNotice('')
          try {
            const result = await mutateJson({ sessionId, action: 'export', target: 'all' })
            setNotice(`${t('exportedMsg')} (${result.written ? result.written.length : 0})`)
            setReloadKey((key) => key + 1)
          } catch (error) {
            setActionError(String((error && error.message) || error))
          } finally {
            endBusy('export')
          }
        }

        const refreshState = () => {
          if (state.status === 'loading' || state.status === 'refreshing') return
          if (!beginBusy('refresh')) return
          setActionError('')
          setNotice('')
          manualRefreshRef.current = true
          setReloadKey((key) => key + 1)
        }

        const data = state.data
        const counts = data && data.counts ? data.counts : { total: 0 }
        const brief = data && data.brief ? data.brief : null
        const handoff = data && data.handoff ? data.handoff : null
        const modules = data && Array.isArray(data.modules) ? data.modules : []
        const bound = data && data.binding ? data.binding : { moduleId: '', source: 'none' }
        const graph = data && data.graph ? data.graph : null
        const autoRecall = data && data.autoRecall ? data.autoRecall : null
        const briefHistory = data && data.briefHistory ? data.briefHistory : null
        const entriesById = useMemo(() => {
          const map = new Map()
          for (const entry of data && Array.isArray(data.entries) ? data.entries : []) map.set(entry.id, entry)
          return map
        }, [data])
        const moduleOptions = editor
          ? [
              ...(editor.mode === 'create' ? [{ value: '__auto__', label: t('moduleAuto') }] : []),
              { value: 'none', label: t('moduleNone') },
              ...modules.map((module) => ({ value: module.id, label: `${module.id} · ${module.title}` })),
            ]
          : []

        const stats = [
          `${counts.total || 0} ${t('entries')}`,
          modules.length > 0 ? `${modules.length} ${t('modules')}` : null,
          brief ? `${t('brief')} ${brief.chars} ${t('chars')}` : null,
          `${t('bound')}: ${bound.moduleId || t('projectLevel')}${bound.moduleId ? ` (${bound.source})` : ''}`,
        ].filter(Boolean)
        const loadingState = state.status === 'loading' || state.status === 'refreshing'
        const controlsBusy = Boolean(busy) || loadingState
        const refreshBusy = busy === 'refresh' || loadingState

        return h(
          'div',
          { style: styles.root },
          h(
            'div',
            { style: styles.header },
            h('h2', { style: styles.title }, t('title')),
            h('span', { style: styles.subtitle }, t('subtitle')),
            h('span', { style: styles.spacer }),
            h(
              'div',
              { style: styles.headerActions },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-pc-btn dsh-pc-btn--primary',
                  style: styles.buttonPrimary,
                  disabled: controlsBusy,
                  onClick: startCreate,
                },
                t('addEntry'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-pc-btn dsh-pc-btn--secondary',
                  style: styles.button,
                  disabled: controlsBusy,
                  'aria-busy': busy === 'export' ? 'true' : undefined,
                  onClick: exportSkillsNow,
                },
                busyContent(busy === 'export', t('exporting'), t('exportNow')),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-pc-btn dsh-pc-btn--secondary',
                  style: styles.button,
                  disabled: controlsBusy,
                  'aria-busy': refreshBusy ? 'true' : undefined,
                  onClick: refreshState,
                  title: t('refresh'),
                },
                busyContent(refreshBusy, t('refreshing'), t('refresh')),
              ),
            ),
          ),
          h(
            'div',
            { style: styles.meta },
            stats.map((text, index) => h('span', { key: `stat-${index}`, style: styles.muted }, text)),
          ),
          handoff
            ? h(
                'section',
                { style: styles.panel },
                h('h3', { style: styles.panelTitle }, t('handoffTitle')),
                h(
                  'div',
                  { style: styles.muted },
                  `${t('generated')} ${handoff.generated || '—'}`,
                  handoff.reason ? ` · ${handoff.reason}` : '',
                ),
                h(
                  'div',
                  { style: { ...styles.muted, marginTop: 8 } },
                  `${t('nextStep')}: ${handoff.nextStep || t('unset')}`,
                ),
                handoff.activeFiles && handoff.activeFiles.length > 0
                  ? h(
                      'div',
                      { style: { ...styles.muted, marginTop: 6 } },
                      `${t('activeFiles')}: `,
                      handoff.activeFiles.map((file, index) =>
                        h('span', { key: `file-${index}`, style: styles.mono }, `${index > 0 ? ', ' : ''}${file}`),
                      ),
                    )
                  : null,
              )
            : null,
          data && graph ? h(GraphPanel, { key: 'dependency-graph', graph }) : null,
          data && autoRecall
            ? h(AutoRecallPanel, { key: 'auto-recall', autoRecall, entriesById })
            : null,
          data && briefHistory ? h(BriefHistoryPanel, { key: 'brief-history', history: briefHistory }) : null,
          editor
            ? h(EditorPanel, {
                key: 'entry-editor',
                editor,
                busy,
                moduleOptions,
                onField: onEditorField,
                onPreview: runPreview,
                onSave: saveEditor,
                panelRef: editorRef,
                onCancel: () => {
                  setEditor(null)
                  setDiffState(null)
                  setActionError('')
                },
              })
            : null,
          diffState ? h(DiffPanel, { key: 'diff-panel', diffState, panelRef: diffRef }) : null,
          state.status === 'error'
            ? h(
                'section',
                { style: styles.panel },
                h('h3', { style: styles.panelTitle }, t('errorTitle')),
                h('div', { style: styles.errorText }, state.error),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-pc-btn dsh-pc-btn--primary',
                    style: { ...styles.buttonPrimary, marginTop: 10 },
                    disabled: controlsBusy,
                    'aria-busy': busy === 'refresh' ? 'true' : undefined,
                    onClick: refreshState,
                  },
                  busyContent(busy === 'refresh', t('refreshing'), t('retry')),
                ),
              )
            : null,
          h('input', {
            style: styles.search,
            type: 'search',
            value: query,
            placeholder: t('search'),
            onChange: (event) => setQuery(event.target.value),
            'aria-label': t('search'),
          }),
          h(
            'div',
            { style: styles.chips },
            typeFilters.map((value) =>
              h(
                'button',
                {
                  key: `filter-${value || 'all'}`,
                  type: 'button',
                  className: 'dsh-pc-chip',
                  style: { ...styles.chip, ...(typeFilter === value ? styles.chipActive : {}) },
                  'aria-pressed': typeFilter === value ? 'true' : 'false',
                  onClick: () => setTypeFilter(value),
                },
                typeFilter === value
                  ? h('span', { key: 'check', className: 'dsh-pc-chip-check', 'aria-hidden': 'true' }, '✓')
                  : null,
                value ? typeLabel(value) : t('all'),
              ),
            ),
          ),
          modules.length > 0
            ? h(
                'div',
                { style: { ...styles.chips, marginTop: 8 } },
                [
                  { id: '', label: t('allModules') },
                  ...modules.map((module) => ({
                    id: module.id,
                    label: `${module.id}${module.status === 'active' ? '' : `(${module.status})`}`,
                  })),
                ].map((option) =>
                  h(
                    'button',
                    {
                      key: `module-${option.id || 'all'}`,
                      type: 'button',
                      className: 'dsh-pc-chip',
                      style: { ...styles.chip, ...(moduleFilter === option.id ? styles.chipActive : {}) },
                      'aria-pressed': moduleFilter === option.id ? 'true' : 'false',
                      onClick: () => setModuleFilter(option.id),
                    },
                    moduleFilter === option.id
                      ? h('span', { key: 'check', className: 'dsh-pc-chip-check', 'aria-hidden': 'true' }, '✓')
                      : null,
                    option.label,
                  ),
                ),
              )
            : null,
          data && counts.total === 0
            ? h(
                'div',
                { style: styles.empty },
                h('h3', { style: styles.emptyTitle }, t('emptyTitle')),
                h('div', { style: styles.muted }, t('emptyBody')),
              )
            : null,
          h(
            'div',
            { style: styles.list },
            entries.map((entry) =>
              h(
                'div',
                {
                  key: entry.id,
                  style: styles.row,
                  className: 'dsh-pc-row',
                  role: 'button',
                  tabIndex: 0,
                  'aria-expanded': expandedPath === entry.path ? 'true' : 'false',
                  'aria-busy':
                    expandedPath === entry.path && bodies[entry.path] === undefined && !bodyError
                      ? 'true'
                      : undefined,
                  onClick: () => openEntry(entry),
                  onKeyDown: (event) => {
                    if (event.target !== event.currentTarget) return
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault()
                      openEntry(entry)
                    }
                  },
                },
                h(
                  'div',
                  { style: styles.rowTop },
                  h('span', { style: styles.rowTitle }, entry.title),
                  h(
                    'span',
                    { style: { ...styles.badge, color: COLORS[entry.type] || COLORS.note } },
                    typeLabel(entry.type),
                  ),
                  h(
                    'span',
                    { style: { ...styles.badge, color: STATUS_COLORS[entry.status] || STATUS_COLORS.active } },
                    statusLabel(entry.status),
                  ),
                ),
                h(
                  'div',
                  { style: styles.meta },
                  entry.module
                    ? h('span', { style: { ...styles.badge, color: 'var(--dsw-alias-brand-primary)' } }, entry.module)
                    : h('span', { style: { ...styles.badge, color: 'var(--dsw-alias-label-secondary)' } }, t('projectLevel')),
                  h('span', { style: styles.mono }, entry.id),
                  entry.updated ? h('span', null, entry.updated.slice(0, 16).replace('T', ' ')) : null,
                  entry.confidence !== null && entry.confidence !== undefined
                    ? h('span', { style: styles.mono }, `${t('confidence')} ${Math.round(entry.confidence * 100)}%`)
                    : null,
                  entry.reviewAfter
                    ? h(
                        'span',
                        {
                          style:
                            Date.parse(entry.reviewAfter) <= Date.now() ? styles.warnText : undefined,
                        },
                        `${t('reviewAfter')} ${String(entry.reviewAfter).slice(0, 16).replace('T', ' ')}${
                          Date.parse(entry.reviewAfter) <= Date.now() ? ` · ${t('reviewDue')}` : ''
                        }`,
                      )
                    : null,
                  entry.expiresAt
                    ? h(
                        'span',
                        {
                          style:
                            Date.parse(entry.expiresAt) <= Date.now() ? styles.errorText : undefined,
                        },
                        `${t('expiresAt')} ${String(entry.expiresAt).slice(0, 16).replace('T', ' ')}${
                          Date.parse(entry.expiresAt) <= Date.now() ? ` · ${t('expired')}` : ''
                        }`,
                      )
                    : null,
                  entry.accessCount > 0
                    ? h(
                        'span',
                        { style: styles.mono },
                        `${entry.accessCount} ${t('accessCount')}${
                          entry.lastUsedAt
                            ? ` · ${t('lastUsed')} ${String(entry.lastUsedAt).slice(0, 16).replace('T', ' ')}`
                            : ''
                        }`,
                      )
                    : null,
                  entry.tags && entry.tags.length > 0
                    ? h('span', null, entry.tags.map((tag) => `#${tag}`).join(' '))
                    : null,
                  entry.scope && entry.scope.length > 0
                    ? h(
                        'span',
                        { style: styles.mono },
                        `${t('scopeLabel')}: ${entry.scope.join(', ')}`,
                      )
                    : null,
                ),
                h('div', { style: styles.summary }, entry.summary),
                h(
                  'div',
                  {
                    style: styles.rowActions,
                    role: 'group',
                    'aria-label': t('entryActions'),
                    onClick: (event) => event.stopPropagation(),
                    onKeyDown: (event) => event.stopPropagation(),
                  },
                  entry.status !== 'superseded'
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'dsh-pc-btn dsh-pc-btn--small',
                          style: styles.buttonSmall,
                          disabled: controlsBusy,
                          'aria-busy': busy === `load:edit:${entry.id}` ? 'true' : undefined,
                          onClick: (event) => {
                            event.stopPropagation()
                            void startEdit(entry, 'edit')
                          },
                        },
                        busyContent(busy === `load:edit:${entry.id}`, t('loading'), t('editEntry')),
                      )
                    : null,
                  entry.status !== 'superseded'
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'dsh-pc-btn dsh-pc-btn--small',
                          style: styles.buttonSmall,
                          disabled: controlsBusy,
                          'aria-busy': busy === `load:supersede:${entry.id}` ? 'true' : undefined,
                          onClick: (event) => {
                            event.stopPropagation()
                            void startEdit(entry, 'supersede')
                          },
                        },
                        busyContent(busy === `load:supersede:${entry.id}`, t('loading'), t('supersede')),
                      )
                    : null,
                  entry.status !== 'rejected' && entry.status !== 'superseded'
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'dsh-pc-btn dsh-pc-btn--small',
                          style: styles.buttonSmall,
                          disabled: controlsBusy,
                          'aria-busy': busy === `reject:${entry.id}` ? 'true' : undefined,
                          onClick: (event) => {
                            event.stopPropagation()
                            void quickAction('reject', entry)
                          },
                        },
                        busyContent(busy === `reject:${entry.id}`, t('rejecting'), t('reject')),
                      )
                    : null,
                  entry.status === 'active'
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'dsh-pc-btn dsh-pc-btn--small',
                          style: styles.buttonSmall,
                          disabled: controlsBusy,
                          'aria-busy': busy === `mark-stale:${entry.id}` ? 'true' : undefined,
                          onClick: (event) => {
                            event.stopPropagation()
                            void quickAction('mark-stale', entry)
                          },
                        },
                        busyContent(busy === `mark-stale:${entry.id}`, t('markingStale'), t('markStale')),
                      )
                    : null,
                  entry.status === 'rejected' || entry.status === 'proposed'
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'dsh-pc-btn dsh-pc-btn--small',
                          style: styles.buttonSmall,
                          disabled: controlsBusy,
                          'aria-busy': busy === `restore:${entry.id}` ? 'true' : undefined,
                          onClick: (event) => {
                            event.stopPropagation()
                            void quickAction('restore', entry)
                          },
                        },
                        busyContent(busy === `restore:${entry.id}`, t('restoring'), t('restore')),
                      )
                    : null,
                ),
                expandedPath === entry.path
                  ? h(
                      'div',
                      { style: styles.body },
                      entry.type === 'contract' &&
                        (entry.key || entry.version || entry.breaking || entry.migration)
                        ? h(
                            'div',
                            { style: { ...styles.detailBox, marginTop: 0, paddingTop: 0, borderTop: 'none' } },
                            entry.key
                              ? h(
                                  'div',
                                  { style: styles.detailLine },
                                  h('span', { style: styles.detailLabel }, t('contractKey')),
                                  h('span', { style: styles.detailValue }, entry.key),
                                )
                              : null,
                            entry.version
                              ? h(
                                  'div',
                                  { style: styles.detailLine },
                                  h('span', { style: styles.detailLabel }, t('contractVersion')),
                                  h('span', { style: styles.detailValue }, entry.version),
                                )
                              : null,
                            entry.breaking
                              ? h(
                                  'div',
                                  { style: styles.detailLine },
                                  h('span', { style: styles.detailLabel }, t('breakingSummary')),
                                  h('span', { style: styles.detailValue }, entry.breaking),
                                )
                              : null,
                            entry.migration
                              ? h(
                                  'div',
                                  { style: styles.detailLine },
                                  h('span', { style: styles.detailLabel }, t('migrationSteps')),
                                  h('span', { style: styles.detailValue }, entry.migration),
                                )
                              : null,
                          )
                        : null,
                      bodyError
                        ? h('span', { style: styles.errorText }, `${t('entryBodyError')} ${bodyError}`)
                        : bodies[entry.path] !== undefined
                          ? h('span', { style: styles.detailValue }, extractEntryBody(bodies[entry.path]))
                          : h(
                              'span',
                              { className: 'dsh-pc-inline-busy' },
                              h('span', { className: 'dsh-pc-spinner', 'aria-hidden': 'true' }),
                              t('loading'),
                            ),
                    )
                  : null,
              ),
            ),
          ),
          data && counts.total > 0 && entries.length === 0
            ? h('div', { style: { ...styles.muted, marginTop: 14 } }, t('noMatch'))
            : null,
          h(
            'div',
            { style: styles.footer },
            h('span', { style: { ...styles.mono, color: 'var(--dsw-alias-label-secondary)' } }, data && data.projectDir ? data.projectDir : ''),
            h('span', { style: { ...styles.muted, flex: '1 1 auto', textAlign: 'right' } }, t('clickHint')),
          ),
          h(
            'div',
            { className: 'dsh-pc-toast-layer' },
            actionError
              ? h(Toast, {
                  key: 'error-toast',
                  kind: 'error',
                  message: actionError,
                  onDismiss: () => setActionError(''),
                  dismissLabel: t('dismiss'),
                })
              : null,
            notice
              ? h(Toast, {
                  key: 'success-toast',
                  kind: 'success',
                  message: notice,
                  onDismiss: () => setNotice(''),
                  dismissLabel: t('dismiss'),
                })
              : null,
          ),
        )
      }
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ensureFeedbackStyles()
        try {
          ctx.locale.register('dsh-project', 'en', EN)
          ctx.locale.register('dsh-project', 'zh', ZH)
        } catch {
          // a host without the locale service still renders the fallback keys
        }
        const t = ctx.locale && typeof ctx.locale.bind === 'function' ? ctx.locale.bind('dsh-project') : (key) => key
        ctx.slots.inject('conversation.view', () =>
          ctx.slots.register(
            {
              name: 'conversation.view',
              id: 'project',
              order: 40,
              label: () => t('tab'),
            },
            makeView(t),
          ),
        )
      },
    }
  },
})
