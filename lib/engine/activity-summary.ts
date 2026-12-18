import type {
  EngineExecutionStatus,
  TriggerSource,
  WorkflowExecutionRecord,
} from './types';

function pluralize(count: number, singular: string, plural?: string): string {
  return count === 1 ? singular : plural ?? `${singular}s`;
}

export function formatTriggerSourceLabel(source?: TriggerSource | string): string {
  switch (source) {
    case 'gmail_push_notification':
      return 'New Gmail notification';
    case 'event_trigger_scan':
      return 'Automatic background check';
    case 'scheduled_trigger':
      return 'Scheduled run';
    case 'manual_retry':
      return 'Manual resume';
    case 'manual_run':
      return 'Manual run';
    default:
      return 'Automation run';
  }
}

export function countDuplicateItemsSkipped(
  exec: Partial<WorkflowExecutionRecord>
): number {
  if (
    typeof exec.duplicateSkippedCount === 'number' &&
    Number.isFinite(exec.duplicateSkippedCount)
  ) {
    return exec.duplicateSkippedCount;
  }
  const attSkipped = Array.isArray(exec.attachmentFilingResults)
    ? exec.attachmentFilingResults.filter((r) => r.status === 'skipped_duplicate')
        .length
    : 0;
  const invoiceSkipped = Array.isArray(exec.skippedDuplicates)
    ? exec.skippedDuplicates.length
    : 0;
  const driveGroups = exec.driveReport?.duplicateGroups?.length ?? 0;
  const sheetsSkipped = exec.sheetsPreview?.skippedDuplicateCount ?? 0;
  return attSkipped + invoiceSkipped + driveGroups + sheetsSkipped;
}

function stripTechnicalSummaryNoise(raw: string): string {
  let cleaned = raw.trim();
  if (!cleaned) return '';

  // Remove arrow destination paths like "→ My Drive / Folder Name"
  cleaned = cleaned.replace(/\s*→\s*[^.;\n]+/g, '');
  // Remove email addresses inside recipient lists ("to a@b.com, c@d.com")
  cleaned = cleaned.replace(
    /\s+to\s+[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}[^.\n]*/gi,
    ''
  );
  // Remove trailing parenthetical folder/filter notes like "(1 folder(s) reused)"
  cleaned = cleaned.replace(/\s*\((?:filters|[^)]*folder\(s\)[^)]*)\)/gi, '');
  // Normalize "(s)" awkward plurals
  cleaned = cleaned.replace(/\(s\)/gi, 's');
  cleaned = cleaned.replace(/\s{2,}/g, ' ').trim();

  if (cleaned.length > 140) {
    cleaned = `${cleaned.slice(0, 137).trimEnd()}...`;
  }
  if (cleaned && !/[.!?]$/.test(cleaned)) {
    cleaned = `${cleaned}.`;
  }
  return cleaned;
}

/**
 * Enforces the critical invariant: never report a workflow execution as succeeded
 * if any required action failed, nor report an awaiting_approval run as succeeded.
 */
export function resolveEffectiveExecutionStatus(
  exec: Pick<WorkflowExecutionRecord, 'status'> &
    Partial<
      Pick<
        WorkflowExecutionRecord,
        | 'summary'
        | 'shortSummary'
        | 'errorDetail'
        | 'failedStepLabel'
        | 'failureClassification'
        | 'failedActionCount'
        | 'actionLogs'
        | 'timeline'
        | 'attachmentFilingResults'
        | 'driveReport'
        | 'calendarReport'
        | 'sheetsAutomatedReport'
        | 'sheetsStructureAlert'
      >
    >
): EngineExecutionStatus {
  if (exec.status === 'failed') return 'failed';

  const hasRequiredFailure =
    (typeof exec.failedActionCount === 'number' && exec.failedActionCount > 0) ||
    Boolean(exec.failedStepLabel && exec.failedStepLabel.trim().length > 0) ||
    Boolean(exec.errorDetail && exec.errorDetail.trim().length > 0) ||
    Boolean(exec.failureClassification) ||
    Boolean(exec.sheetsStructureAlert?.detected) ||
    Boolean(exec.actionLogs?.some((l) => l.status === 'failed')) ||
    Boolean(exec.timeline?.some((t) => t.status === 'failed')) ||
    Boolean(exec.attachmentFilingResults?.some((r) => r.status === 'failed')) ||
    (exec.driveReport?.errorCount ?? 0) > 0 ||
    (exec.calendarReport?.failedCount ?? 0) > 0 ||
    Boolean(
      exec.sheetsAutomatedReport?.savedDestinations?.some(
        (d) => d.status === 'failed'
      )
    );

  if (exec.status === 'succeeded' && hasRequiredFailure) {
    return 'failed';
  }

  if (
    exec.status === 'succeeded' &&
    /waiting for your approval|needs approval|awaiting approval/i.test(
      `${exec.shortSummary ?? ''} ${exec.summary ?? ''}`
    )
  ) {
    return 'awaiting_approval';
  }

  return exec.status;
}

/**
 * Produces a short, clean, non-technical summary suitable for the main Activity list.
 * Technical details (file paths, filenames, execution IDs, full error stacks, stage lists)
 * are kept inside the "View Details" execution report instead.
 */
export function formatCleanActivitySummary(
  exec: Pick<
    WorkflowExecutionRecord,
    | 'status'
    | 'workflowName'
    | 'services'
    | 'summary'
    | 'shortSummary'
    | 'tasksProcessed'
    | 'stepsSucceeded'
    | 'stepsTotal'
    | 'duplicateSkippedCount'
    | 'failedStepLabel'
    | 'failureClassification'
    | 'nextRetryAtMs'
    | 'attachmentFilingResults'
    | 'savedDriveFiles'
    | 'skippedDuplicates'
    | 'driveReport'
    | 'drivePreview'
    | 'sheetsPreview'
    | 'sheetsSummaryReport'
    | 'sheetsAutomatedReport'
    | 'sheetsStructureAlert'
    | 'sheetsComparison'
    | 'calendarPreview'
    | 'calendarReport'
  > &
    Partial<
      Pick<
        WorkflowExecutionRecord,
        | 'attemptCount'
        | 'maxAttempts'
        | 'errorDetail'
        | 'failedActionCount'
        | 'actionLogs'
        | 'timeline'
      >
    >
): string {
  const status: EngineExecutionStatus = resolveEffectiveExecutionStatus(exec);

  if (
    status === exec.status &&
    exec.shortSummary &&
    exec.shortSummary.trim().length > 0
  ) {
    return stripTechnicalSummaryNoise(exec.shortSummary.trim());
  }

  const rawSummary = (exec.summary || '').trim();

  if (status === 'running') {
    return 'Processing your automation now.';
  }

  if (status === 'queued') {
    if (exec.failureClassification || /retry/i.test(rawSummary)) {
      const attemptPart =
        exec.attemptCount && exec.maxAttempts
          ? ` (attempt ${exec.attemptCount} of ${exec.maxAttempts})`
          : '';
      return `Temporary error detected; automatic retry queued${attemptPart}.`;
    }
    return 'Queued to run automatically.';
  }

  if (status === 'awaiting_approval') {
    const plannedDriveCount = (
      exec.driveReport?.plannedOperations ??
      exec.drivePreview ??
      []
    ).filter(
      (op) =>
        op.actionKind === 'move' ||
        op.actionKind === 'rename' ||
        op.actionKind === 'move_and_rename' ||
        op.actionKind === 'needs_clarification'
    ).length;
    if (plannedDriveCount > 0) {
      return `${plannedDriveCount} file ${pluralize(
        plannedDriveCount,
        'change'
      )} prepared for your approval.`;
    }
    if (exec.sheetsPreview && exec.sheetsPreview.readyChangeCount > 0) {
      const n = exec.sheetsPreview.readyChangeCount;
      return `${n} spreadsheet ${pluralize(n, 'update')} prepared for your approval.`;
    }
    if (exec.calendarPreview?.clarificationNeeded) {
      return 'Waiting for you to clarify the requested meeting date before proposing times.';
    }
    if (exec.calendarPreview?.emailSchedulingRequest) {
      if (
        exec.calendarPreview.replyDraft?.status === 'sent' &&
        !exec.calendarPreview.eventConfirmed
      ) {
        return 'Availability options sent; waiting for meeting time confirmation before creating calendar event.';
      }
      if (exec.calendarPreview.suggestedSlots.length > 0) {
        const s = exec.calendarPreview.suggestedSlots.length;
        return `${s} available meeting ${pluralize(
          s,
          'time'
        )} prepared for your approval before sending reply.`;
      }
    }
    if (exec.calendarPreview && exec.calendarPreview.operations.length > 0) {
      const n = exec.calendarPreview.operations.length;
      return `${n} calendar ${pluralize(n, 'change')} prepared for your approval.`;
    }
    return 'Waiting for your approval before applying changes.';
  }

  if (status === 'failed') {
    if (exec.sheetsStructureAlert?.detected) {
      return 'Workflow paused because spreadsheet columns changed; review structure to resume.';
    }
    if (exec.failureClassification) {
      const stepSuffix = exec.failedStepLabel
        ? ` at ${exec.failedStepLabel}`
        : '';
      return `${exec.failureClassification.label}${stepSuffix}: ${exec.failureClassification.explanation}`;
    }
    if (exec.failedStepLabel) {
      return `Stopped at ${exec.failedStepLabel} because an error occurred.`;
    }
    return 'Run did not complete because an error occurred.';
  }

  if (status === 'skipped') {
    return 'Checked for updates; everything is already up to date.';
  }

  // Succeeded cases
  if (
    Array.isArray(exec.attachmentFilingResults) &&
    exec.attachmentFilingResults.length > 0
  ) {
    const uploaded = exec.attachmentFilingResults.filter(
      (r) => r.status === 'uploaded'
    ).length;
    const skippedDup = exec.attachmentFilingResults.filter(
      (r) => r.status === 'skipped_duplicate'
    ).length;
    const failed = exec.attachmentFilingResults.filter(
      (r) => r.status === 'failed'
    ).length;

    if (uploaded > 0 && skippedDup > 0) {
      return `${uploaded} ${pluralize(uploaded, 'file')} filed successfully and ${skippedDup} ${pluralize(
        skippedDup,
        'duplicate'
      )} skipped.`;
    }
    if (uploaded > 0 && failed > 0) {
      return `${uploaded} ${pluralize(uploaded, 'file')} filed and ${failed} could not be saved.`;
    }
    if (uploaded > 0) {
      return `${uploaded} ${pluralize(uploaded, 'file')} organised successfully.`;
    }
    if (skippedDup > 0 && failed === 0) {
      return `${skippedDup} duplicate ${pluralize(skippedDup, 'file')} skipped.`;
    }
  }

  if (Array.isArray(exec.savedDriveFiles) && exec.savedDriveFiles.length > 0) {
    const savedCount = exec.savedDriveFiles.length;
    const skippedDup = Array.isArray(exec.skippedDuplicates)
      ? exec.skippedDuplicates.length
      : 0;
    const sheetRowsCount =
      exec.sheetsPreview?.appendedRows?.length ||
      exec.sheetsPreview?.readyChangeCount ||
      0;
    const sheetName = exec.sheetsPreview?.spreadsheetTitle?.trim() || 'spreadsheet';
    if (sheetRowsCount > 0) {
      return `${savedCount} ${pluralize(savedCount, 'file')} saved to Drive and ${sheetRowsCount} ${pluralize(
        sheetRowsCount,
        'row'
      )} added to ${sheetName}${
        skippedDup > 0
          ? ` (${skippedDup} ${pluralize(skippedDup, 'duplicate')} skipped)`
          : ''
      }.`;
    }
    if (skippedDup > 0) {
      return `${savedCount} ${pluralize(savedCount, 'file')} organised successfully and ${skippedDup} ${pluralize(
        skippedDup,
        'duplicate'
      )} skipped.`;
    }
    return `${savedCount} ${pluralize(savedCount, 'file')} organised successfully.`;
  }

  if (exec.driveReport) {
    const applied = exec.driveReport.appliedCount ?? 0;
    const classified = exec.driveReport.classifiedCount ?? 0;
    const dupGroups = exec.driveReport.duplicateGroups?.length ?? 0;
    if (applied > 0) {
      return `${applied} ${pluralize(applied, 'file')} organised successfully.`;
    }
    if (classified > 0) {
      return `${classified} ${pluralize(classified, 'file')} classified successfully.`;
    }
    if (dupGroups > 0) {
      return `Found ${dupGroups} duplicate file ${pluralize(dupGroups, 'group')}.`;
    }
    if (exec.driveReport.searchedCount > 0) {
      const n = exec.driveReport.searchedCount;
      return `Reviewed ${n} Google Drive ${pluralize(n, 'file')} successfully.`;
    }
  }

  if (exec.sheetsAutomatedReport) {
    const rev = exec.sheetsAutomatedReport.metrics.find(
      (m) => m.id === 'total_revenue'
    );
    const ord = exec.sheetsAutomatedReport.metrics.find(
      (m) => m.id === 'order_count'
    );
    if (rev && ord) {
      return `Automated report prepared: ${rev.formattedCurrent} revenue across ${ord.formattedCurrent} orders.`;
    }
    return 'Automated spreadsheet report generated and notification sent.';
  }
  if (exec.sheetsSummaryReport) {
    return 'Spreadsheet summary report generated successfully.';
  }
  if (exec.sheetsComparison) {
    return 'Spreadsheet data comparison completed successfully.';
  }
  if (exec.sheetsPreview) {
    const changed =
      exec.sheetsPreview.readyChangeCount ||
      exec.sheetsPreview.appendedRows?.length ||
      0;
    if (changed > 0) {
      return `${changed} spreadsheet ${pluralize(changed, 'item')} updated successfully.`;
    }
  }
  if (exec.calendarReport) {
    const cr = exec.calendarReport;
    if (cr.createdCount > 0 && cr.replyDraft?.status === 'sent') {
      return `Meeting reply sent and ${cr.createdCount} calendar ${pluralize(
        cr.createdCount,
        'event'
      )} created successfully.`;
    }
    if (cr.createdCount > 0) {
      return `${cr.createdCount} calendar ${pluralize(cr.createdCount, 'event')} created successfully.`;
    }
    if (
      cr.replyDraft?.status === 'draft_saved_in_gmail' &&
      cr.suggestedSlotCount > 0
    ) {
      return `Prepared reply draft with ${cr.suggestedSlotCount} available meeting ${pluralize(
        cr.suggestedSlotCount,
        'time'
      )} in your working hours.`;
    }
    if (cr.updatedCount > 0) {
      return `${cr.updatedCount} calendar ${pluralize(cr.updatedCount, 'event')} rescheduled successfully.`;
    }
    if (cr.cancelledCount > 0) {
      return `${cr.cancelledCount} calendar ${pluralize(cr.cancelledCount, 'event')} cancelled successfully.`;
    }
    if (cr.reminderUpdatedCount > 0) {
      return `Reminders updated on ${cr.reminderUpdatedCount} calendar ${pluralize(cr.reminderUpdatedCount, 'event')}.`;
    }
    if (cr.conflictCount > 0 && cr.suggestedSlotCount > 0) {
      return `Found ${cr.conflictCount} scheduling ${pluralize(cr.conflictCount, 'conflict')} and ${cr.suggestedSlotCount} open time ${pluralize(cr.suggestedSlotCount, 'slot')}.`;
    }
    if (cr.conflictCount > 0) {
      return `Found ${cr.conflictCount} scheduling ${pluralize(cr.conflictCount, 'conflict')} across ${cr.eventsReadCount} events.`;
    }
    if (cr.suggestedSlotCount > 0) {
      return `Suggested ${cr.suggestedSlotCount} available time ${pluralize(cr.suggestedSlotCount, 'slot')}.`;
    }
    if (cr.eventsReadCount > 0) {
      return `Checked ${cr.eventsReadCount} upcoming calendar ${pluralize(cr.eventsReadCount, 'event')}; 0 conflicts found.`;
    }
  }

  // Pattern match existing legacy Gmail / Drive / Calendar summaries safely
  const savedMatch = rawSummary.match(/^Saved\s+(\d+)\s+files?/i);
  if (savedMatch) {
    const count = Number(savedMatch[1]);
    const dupMatch = rawSummary.match(/(\d+)\s+duplicate/i);
    if (dupMatch) {
      const dup = Number(dupMatch[1]);
      return `${count} ${pluralize(count, 'file')} organised successfully and ${dup} ${pluralize(dup, 'duplicate')} skipped.`;
    }
    return `${count} ${pluralize(count, 'file')} organised successfully.`;
  }
  if (/^Saved\s+.+?\s+→\s+/i.test(rawSummary)) {
    const dupMatch = rawSummary.match(/(\d+)\s+duplicate/i);
    if (dupMatch) {
      const dup = Number(dupMatch[1]);
      return `1 file organised successfully and ${dup} ${pluralize(dup, 'duplicate')} skipped.`;
    }
    return '1 file organised successfully.';
  }

  const replyMatch = rawSummary.match(/^Sent\s+(\d+)\s+Gmail\s+repl(?:y|ies)/i);
  if (replyMatch) {
    const count = Number(replyMatch[1]);
    return `${count} ${pluralize(count, 'email')} processed and ${count} ${pluralize(
      count,
      'reply',
      'replies'
    )} sent.`;
  }

  const draftCreatedMatch = rawSummary.match(
    /(?:Created|Prepared)\s+(\d+)\s+(?:Gmail\s+)?(?:follow-?up\s+)?drafts?/i
  );
  if (draftCreatedMatch) {
    const drafts = Number(draftCreatedMatch[1]);
    const processed = Math.max(drafts, exec.tasksProcessed || drafts);
    return `${processed} ${pluralize(processed, 'email')} processed and ${drafts} ${pluralize(
      drafts,
      'follow-up'
    )} prepared.`;
  }

  const draftMatch = rawSummary.match(/(\d+)\s+follow-?ups?\s+prepared/i);
  if (draftMatch) {
    return stripTechnicalSummaryNoise(rawSummary);
  }

  if (
    exec.services?.includes('calendar') &&
    !/gmail|drive|sheets/i.test(exec.services.join(','))
  ) {
    const count = Math.max(1, exec.tasksProcessed || 1);
    if (/event/i.test(rawSummary) || exec.tasksProcessed > 0) {
      return `${count} calendar ${pluralize(count, 'event')} created successfully.`;
    }
  }

  // Generic "Completed X/Y actions (Z items processed)." -> friendlier language
  const genericCompleted = rawSummary.match(
    /^Completed\s+\d+\/\d+\s+actions\s+\((\d+)\s+items?\s+processed\)\.?$/i
  );
  if (genericCompleted) {
    const count = Number(genericCompleted[1]);
    if (exec.services?.includes('calendar')) {
      return count > 0
        ? `${count} calendar ${pluralize(count, 'event')} created successfully.`
        : 'Calendar check completed successfully.';
    }
    if (exec.services?.includes('gmail') && exec.services.length === 1) {
      return count > 0
        ? `${count} ${pluralize(count, 'email')} processed successfully.`
        : 'Inbox check completed successfully.';
    }
    if (exec.services?.includes('sheets') && !exec.services.includes('drive')) {
      return count > 0
        ? `Spreadsheet updated (${count} ${pluralize(count, 'row', 'rows')} processed).`
        : 'Spreadsheet task completed successfully.';
    }
    if (count > 0) {
      return `${count} ${pluralize(count, 'item')} processed successfully.`;
    }
    return 'Completed successfully.';
  }

  const sanitized = stripTechnicalSummaryNoise(rawSummary);
  if (sanitized) return sanitized;

  const fallbackCount = exec.tasksProcessed ?? 0;
  return fallbackCount > 0
    ? `${fallbackCount} ${pluralize(fallbackCount, 'item')} processed successfully.`
    : 'Completed successfully.';
}

export function formatExecutionDateTime(
  ms?: number,
  options?: { timeZone?: string; locale?: string }
): string {
  if (!ms || !Number.isFinite(ms)) return 'Just now';
  try {
    return new Intl.DateTimeFormat(options?.locale || 'en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      ...(options?.timeZone ? { timeZone: options.timeZone } : {}),
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
  }
}

export function formatExecutionDuration(
  startedAtMs?: number,
  completedAtMs?: number,
  explicitDurationMs?: number
): string | null {
  const diffMs =
    typeof explicitDurationMs === 'number' &&
    Number.isFinite(explicitDurationMs) &&
    explicitDurationMs >= 0
      ? explicitDurationMs
      : startedAtMs && completedAtMs && completedAtMs >= startedAtMs
        ? completedAtMs - startedAtMs
        : null;

  if (diffMs === null) {
    return null;
  }

  if (diffMs > 0 && diffMs < 1000) {
    if (diffMs < 100) return '<0.1s';
    return `${(diffMs / 1000).toFixed(1)}s`;
  }

  const sec = Math.max(0, Math.round(diffMs / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`;
}
