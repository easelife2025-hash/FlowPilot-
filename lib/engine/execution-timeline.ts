import type { WorkflowApprovalTask } from '@/lib/automations/workflow-review';
import { formatInvoiceAmountDisplay } from '@/lib/automations/invoice-config';
import {
  GOOGLE_INTEGRATION_BY_ID,
  type GoogleServiceId,
} from '@/lib/integrations/google/catalog';
import {
  formatTriggerSourceLabel,
  resolveEffectiveExecutionStatus,
} from './activity-summary';
import type {
  ActionExecutionLog,
  EngineExecutionStatus,
  ExecutionTimelineEntry,
  TimelineStepStatus,
  WorkflowExecutionRecord,
} from './types';

export interface TimelineBuildExtras {
  extractedRecords?: Record<string, string>[];
  sentMessages?: { id: string; to: string; subject: string }[];
  pendingApprovalTasks?: WorkflowApprovalTask[];
  spreadsheetTitle?: string;
  gmailMessages?: {
    id: string;
    from?: string;
    subject?: string;
    attachments?: { filename: string; mimeType?: string }[];
  }[];
  forceRebuild?: boolean;
}

export interface ExecutionActionCountsSummary {
  completedCount: number;
  failedCount: number;
  pendingApprovalCount: number;
  skippedCount: number;
  durationMs: number | null;
}

export type ActivityStatusFilter =
  | 'all'
  | 'succeeded'
  | 'failed'
  | 'running'
  | 'awaiting_approval';

export type ActivityServiceFilter = 'all' | GoogleServiceId;

export type ActivityDateRangePreset =
  | 'all'
  | 'today'
  | 'last_7_days'
  | 'last_30_days'
  | 'custom';

export interface ExecutionFilterCriteria {
  status: ActivityStatusFilter;
  service: ActivityServiceFilter;
  datePreset: ActivityDateRangePreset;
  fromDate?: string;
  toDate?: string;
  searchQuery?: string;
  nowMs?: number;
}

function cleanDriveFolderDisplay(folderPathOrName?: string): string {
  const raw = (folderPathOrName || '').trim();
  if (!raw) return 'Drive';
  if (/^My Drive\s*\/\s*/i.test(raw)) {
    return `Drive / ${raw.replace(/^My Drive\s*\/\s*/i, '')}`;
  }
  if (/^Drive\s*\//i.test(raw)) {
    return raw;
  }
  return `Drive / ${raw}`;
}

function ensurePeriod(text: string): string {
  const clean = text.trim();
  if (!clean) return '';
  return /[.!?]$/.test(clean) ? clean : `${clean}.`;
}

function extractVendorName(
  record?: Record<string, string>,
  fromHeader?: string
): string {
  const recVendor = record?.vendor?.trim();
  if (recVendor) return recVendor;
  if (fromHeader) {
    const clean = fromHeader
      .replace(/<[^>]+>/g, '')
      .replace(/["']/g, '')
      .trim();
    if (clean) return clean;
  }
  return 'Vendor';
}

function resolveRecordAmountDisplay(record?: Record<string, string>): string {
  if (!record) return '';
  if (record.formattedAmount && record.formattedAmount.trim()) {
    return record.formattedAmount.trim();
  }
  const num = record.totalAmount ? Number(record.totalAmount) : NaN;
  if (Number.isFinite(num) && num > 0) {
    const formatted = formatInvoiceAmountDisplay(
      record.currency || record.currencySymbol,
      num,
      record.amount
    );
    if (formatted) return formatted;
  }
  return record.amount?.trim() || '';
}

function formatHumanActionLog(log: ActionExecutionLog): ExecutionTimelineEntry {
  const status: TimelineStepStatus =
    log.status === 'failed'
      ? 'failed'
      : log.status === 'awaiting_approval'
        ? 'awaiting_approval'
        : log.status === 'skipped_condition' || log.status === 'skipped_duplicate'
          ? 'skipped'
          : 'completed';

  let title = '';
  const detail = log.error?.trim() || log.detail?.trim() || undefined;

  if (status === 'failed') {
    title = `${log.actionLabel} failed.`;
  } else if (status === 'awaiting_approval') {
    title = `Waiting for approval before ${log.actionLabel.toLowerCase()}.`;
  } else if (log.status === 'skipped_duplicate') {
    title = `Skipped duplicate step: ${log.actionLabel}.`;
  } else if (log.status === 'skipped_condition') {
    title = `Skipped ${log.actionLabel} based on workflow condition.`;
  } else {
    switch (log.actionType) {
      case 'gmail_search_messages':
        title =
          log.itemsProcessed > 0
            ? `Found ${log.itemsProcessed} matching email${log.itemsProcessed === 1 ? '' : 's'} in Gmail.`
            : 'Checked Gmail inbox — no matching emails found.';
        break;
      case 'gmail_classify_and_label':
        title = `Categorised ${log.itemsProcessed || 0} email${log.itemsProcessed === 1 ? '' : 's'}.`;
        break;
      case 'gmail_extract_fields':
        title =
          log.itemsProcessed > 0
            ? `Extracted structured details from ${log.itemsProcessed} item${log.itemsProcessed === 1 ? '' : 's'}.`
            : 'Inspected email & attachment details.';
        break;
      case 'gmail_detect_followups':
        title = `Identified ${log.itemsProcessed} email${log.itemsProcessed === 1 ? '' : 's'} needing follow-up.`;
        break;
      case 'gmail_create_draft':
        title =
          log.itemsProcessed > 0
            ? `Saved ${log.itemsProcessed} draft repl${log.itemsProcessed === 1 ? 'y' : 'ies'} in Gmail.`
            : 'Checked Gmail drafts.';
        break;
      case 'gmail_send_email':
        title =
          log.itemsProcessed > 0
            ? `Sent ${log.itemsProcessed} Gmail repl${log.itemsProcessed === 1 ? 'y' : 'ies'}.`
            : 'Checked outgoing Gmail reply rules.';
        break;
      case 'drive_save_attachment':
        title =
          log.itemsProcessed > 0
            ? `Saved ${log.itemsProcessed} attachment${log.itemsProcessed === 1 ? '' : 's'} to Google Drive.`
            : 'Checked email attachments for Google Drive filing.';
        break;
      case 'drive_organize_or_rename_file':
        title = `Organised ${log.itemsProcessed} file${log.itemsProcessed === 1 ? '' : 's'} in Google Drive.`;
        break;
      case 'sheets_append_row':
        title =
          log.itemsProcessed > 0
            ? `Added ${log.itemsProcessed} row${log.itemsProcessed === 1 ? '' : 's'} to Google Sheets.`
            : 'Checked Google Sheets for new rows to append.';
        break;
      case 'sheets_update_cells':
      case 'sheets_clean_or_deduplicate':
      case 'sheets_generate_calculations':
        title = `Updated ${log.itemsProcessed} spreadsheet cell${log.itemsProcessed === 1 ? '' : 's'}.`;
        break;
      case 'sheets_generate_summary_report':
        title = 'Generated Google Sheets summary report.';
        break;
      case 'sheets_compare_data':
        title = 'Compared spreadsheet worksheets.';
        break;
      case 'calendar_read_events':
      case 'calendar_check_availability':
      case 'calendar_detect_conflicts':
      case 'calendar_suggest_slots':
      case 'calendar_send_reminder_summary':
        title = ensurePeriod(log.detail || log.actionLabel);
        break;
      case 'calendar_create_event_proposal':
      case 'calendar_update_event':
      case 'calendar_cancel_event':
      case 'calendar_set_reminders':
        title = ensurePeriod(log.detail || `${log.actionLabel} completed`);
        break;
      default:
        title = ensurePeriod(log.actionLabel);
        break;
    }
  }

  return {
    id: `log-${log.id}`,
    stepNumber: log.stepNumber,
    serviceId: log.serviceId,
    status,
    title,
    ...(detail && detail !== title ? { detail } : {}),
    timestampMs: log.createdAtMs,
    durationMs: log.durationMs,
  };
}

/**
 * Produces a concise, chronological, human-readable timeline for any workflow run.
 * Mirrors domain milestones (e.g. "Invoice received from ABC Company.",
 * "PDF attachment identified.", "Saved to Drive / Business / Invoices.",
 * "Invoice amount extracted: ₹12,500.", "Expenses spreadsheet updated successfully.")
 * without exposing raw IDs, stack traces, or technical internals as the primary UI.
 */
export function buildReadableExecutionTimeline(
  exec: WorkflowExecutionRecord,
  extras?: TimelineBuildExtras
): ExecutionTimelineEntry[] {
  const effectiveStatus = resolveEffectiveExecutionStatus(exec);

  if (
    !extras?.forceRebuild &&
    Array.isArray(exec.timeline) &&
    exec.timeline.length > 0
  ) {
    const baseTimeline = exec.timeline.map((item) => ({ ...item }));
    const existingApprovalIds = new Set(
      baseTimeline
        .filter((e) => e.status === 'awaiting_approval')
        .map((e) => e.title.toLowerCase())
    );
    const matchingTasks = (extras?.pendingApprovalTasks ?? []).filter(
      (t) =>
        t.status === 'pending' &&
        (t.executionId
          ? t.executionId === exec.id
          : effectiveStatus === 'awaiting_approval' && t.workflowId === exec.workflowId)
    );
    for (const task of matchingTasks) {
      const candidateTitle = ensurePeriod(`Waiting for approval: ${task.actionLabel}`);
      if (
        !existingApprovalIds.has(candidateTitle.toLowerCase()) &&
        !baseTimeline.some((e) => e.status === 'awaiting_approval')
      ) {
        baseTimeline.push({
          id: `approval-task-${task.id}`,
          serviceId: task.serviceId,
          status: 'awaiting_approval',
          title: candidateTitle,
          detail: task.summary,
          timestampMs: task.createdAtMs,
        });
      }
    }
    if (
      effectiveStatus === 'failed' &&
      !baseTimeline.some((item) => item.status === 'failed')
    ) {
      baseTimeline.push({
        id: 'effective-failure',
        status: 'failed',
        title: exec.failedStepLabel
          ? `Failed at ${exec.failedStepLabel}.`
          : 'Required action failed.',
        detail:
          exec.failureClassification?.explanation ||
          exec.errorDetail ||
          'One or more required actions could not be completed.',
        timestampMs: exec.completedAtMs ?? exec.updatedAtMs,
      });
    }
    return baseTimeline;
  }

  const entries: ExecutionTimelineEntry[] = [];
  const coveredActionTypes = new Set<string>();
  const actionLogs = exec.actionLogs ?? [];
  const findLog = (actionType: string) =>
    actionLogs.find((l) => l.actionType === actionType);

  const extractedRecords = extras?.extractedRecords ?? [];
  const activeInvoices = extractedRecords.filter(
    (r) => r.isInvoice !== 'no' && r.duplicateStatus !== 'duplicate_skipped'
  );
  const firstInvoice = activeInvoices[0] ?? extractedRecords[0];

  const uploadedAttachments = (exec.attachmentFilingResults ?? []).filter(
    (r) => r.status === 'uploaded'
  );
  const skippedDupAttachments = (exec.attachmentFilingResults ?? []).filter(
    (r) => r.status === 'skipped_duplicate'
  );
  const failedAttachments = (exec.attachmentFilingResults ?? []).filter(
    (r) => r.status === 'failed'
  );
  const savedFiles = exec.savedDriveFiles ?? [];

  const pdfAttached =
    uploadedAttachments.some((a) =>
      /pdf/i.test(`${a.fileType} ${a.mimeType} ${a.attachmentFilename}`)
    ) ||
    savedFiles.some((f) => /\.pdf$/i.test(f.fileName)) ||
    Boolean(
      extras?.gmailMessages?.some((m) =>
        m.attachments?.some((a) =>
          /pdf/i.test(`${a.mimeType ?? ''} ${a.filename}`)
        )
      )
    );

  // 1. Trigger / Incoming Invoice or Email Discovery
  if (activeInvoices.length > 0 || firstInvoice) {
    coveredActionTypes.add('gmail_search_messages');
    const vendor = extractVendorName(
      firstInvoice,
      extras?.gmailMessages?.[0]?.from
    );
    const invLog = findLog('gmail_search_messages');
    if (activeInvoices.length <= 1) {
      entries.push({
        id: 'invoice-received',
        stepNumber: invLog?.stepNumber ?? 1,
        serviceId: 'gmail',
        status: 'completed',
        title: `Invoice received from ${vendor}.`,
        detail: firstInvoice?.invoiceNumber
          ? `Invoice #${firstInvoice.invoiceNumber}${
              firstInvoice.date ? ` · Date ${firstInvoice.date}` : ''
            }`
          : undefined,
        timestampMs: invLog?.createdAtMs ?? exec.startedAtMs ?? exec.queuedAtMs,
        durationMs: invLog?.durationMs,
      });
    } else {
      entries.push({
        id: 'invoices-received',
        stepNumber: invLog?.stepNumber ?? 1,
        serviceId: 'gmail',
        status: 'completed',
        title: `${activeInvoices.length} invoices received via Gmail.`,
        detail: activeInvoices
          .slice(0, 3)
          .map((r) => extractVendorName(r))
          .join(', '),
        timestampMs: invLog?.createdAtMs ?? exec.startedAtMs ?? exec.queuedAtMs,
        durationMs: invLog?.durationMs,
      });
    }

    if (pdfAttached) {
      entries.push({
        id: 'pdf-identified',
        serviceId: 'gmail',
        status: 'completed',
        title: 'PDF attachment identified.',
        detail:
          uploadedAttachments[0]?.attachmentFilename ||
          savedFiles[0]?.fileName ||
          undefined,
        timestampMs: invLog?.createdAtMs ?? exec.startedAtMs ?? exec.queuedAtMs,
      });
    }
  } else if (findLog('gmail_search_messages')) {
    const log = findLog('gmail_search_messages')!;
    coveredActionTypes.add('gmail_search_messages');
    entries.push(formatHumanActionLog(log));
  } else if (exec.stages && exec.stages.length > 0) {
    const trig = exec.stages.find((s) => s.stageKey === 'trigger_check');
    if (trig) {
      entries.push({
        id: 'trigger-start',
        serviceId: exec.services[0],
        status: trig.status === 'failed' ? 'failed' : 'completed',
        title: ensurePeriod(
          `${formatTriggerSourceLabel(exec.triggerSource)} started`
        ),
        detail: trig.detail,
        timestampMs: trig.timestampMs,
      });
    }
  }

  // 2. Drive Attachment Filing / Saved Files
  const driveSaveLog = findLog('drive_save_attachment');
  if (
    uploadedAttachments.length > 0 ||
    skippedDupAttachments.length > 0 ||
    failedAttachments.length > 0
  ) {
    coveredActionTypes.add('drive_save_attachment');
    if (uploadedAttachments.length === 1) {
      const only = uploadedAttachments[0];
      entries.push({
        id: 'drive-saved-single',
        stepNumber: driveSaveLog?.stepNumber,
        serviceId: 'drive',
        status: 'completed',
        title: `Saved to ${cleanDriveFolderDisplay(only.folderPath || only.folderName)}.`,
        detail: only.attachmentFilename,
        timestampMs: driveSaveLog?.createdAtMs,
        durationMs: driveSaveLog?.durationMs,
      });
    } else if (uploadedAttachments.length > 1) {
      const folders = Array.from(
        new Set(
          uploadedAttachments.map((a) =>
            cleanDriveFolderDisplay(a.folderPath || a.folderName)
          )
        )
      );
      entries.push({
        id: 'drive-saved-multi',
        stepNumber: driveSaveLog?.stepNumber,
        serviceId: 'drive',
        status: 'completed',
        title:
          folders.length === 1
            ? `Saved ${uploadedAttachments.length} files to ${folders[0]}.`
            : `Saved ${uploadedAttachments.length} files across ${folders.length} Drive folders.`,
        detail: uploadedAttachments
          .slice(0, 3)
          .map((a) => a.attachmentFilename)
          .join(', '),
        timestampMs: driveSaveLog?.createdAtMs,
        durationMs: driveSaveLog?.durationMs,
      });
    }

    if (skippedDupAttachments.length > 0) {
      entries.push({
        id: 'drive-skipped-dup-att',
        serviceId: 'drive',
        status: 'skipped',
        title: `Skipped ${skippedDupAttachments.length} duplicate attachment${skippedDupAttachments.length === 1 ? '' : 's'} already in Drive.`,
        timestampMs: driveSaveLog?.createdAtMs,
      });
    }

    for (const failItem of failedAttachments.slice(0, 5)) {
      entries.push({
        id: `drive-att-fail-${failItem.attachmentId || failItem.attachmentFilename}`,
        stepNumber: driveSaveLog?.stepNumber,
        serviceId: 'drive',
        status: 'failed',
        title: `Failed to save ${failItem.attachmentFilename} to Drive.`,
        detail: failItem.errorDetail || failItem.reason,
        timestampMs: driveSaveLog?.createdAtMs,
      });
    }
  } else if (savedFiles.length > 0) {
    coveredActionTypes.add('drive_save_attachment');
    if (savedFiles.length === 1) {
      entries.push({
        id: 'saved-drive-file-single',
        stepNumber: driveSaveLog?.stepNumber,
        serviceId: 'drive',
        status: 'completed',
        title: `Saved to ${cleanDriveFolderDisplay(savedFiles[0].folderName)}.`,
        detail: savedFiles[0].fileName,
        timestampMs: driveSaveLog?.createdAtMs,
        durationMs: driveSaveLog?.durationMs,
      });
    } else {
      const folders = Array.from(
        new Set(savedFiles.map((f) => cleanDriveFolderDisplay(f.folderName)))
      );
      entries.push({
        id: 'saved-drive-file-multi',
        stepNumber: driveSaveLog?.stepNumber,
        serviceId: 'drive',
        status: 'completed',
        title:
          folders.length === 1
            ? `Saved ${savedFiles.length} files to ${folders[0]}.`
            : `Saved ${savedFiles.length} files to Google Drive.`,
        detail: savedFiles
          .slice(0, 3)
          .map((f) => f.fileName)
          .join(', '),
        timestampMs: driveSaveLog?.createdAtMs,
        durationMs: driveSaveLog?.durationMs,
      });
    }
  }

  // 3. Invoice Data Extraction & Validation
  const extractLog = findLog('gmail_extract_fields');
  if (extractedRecords.length > 0) {
    coveredActionTypes.add('gmail_extract_fields');
    const unclearItems = extractedRecords.filter(
      (r) =>
        r.validationStatus === 'unclear' &&
        r.duplicateStatus !== 'duplicate_skipped'
    );
    const validWithAmount = activeInvoices.filter((r) =>
      Boolean(resolveRecordAmountDisplay(r))
    );

    if (validWithAmount.length === 1) {
      const amt = resolveRecordAmountDisplay(validWithAmount[0]);
      entries.push({
        id: 'invoice-amount-extracted',
        stepNumber: extractLog?.stepNumber,
        serviceId: 'gmail',
        status: 'completed',
        title: `Invoice amount extracted: ${amt}.`,
        detail: [
          validWithAmount[0].vendor ? `Vendor: ${validWithAmount[0].vendor}` : '',
          validWithAmount[0].invoiceNumber
            ? `Invoice #${validWithAmount[0].invoiceNumber}`
            : '',
          validWithAmount[0].date ? `Date: ${validWithAmount[0].date}` : '',
        ]
          .filter(Boolean)
          .join(' · '),
        timestampMs: extractLog?.createdAtMs,
        durationMs: extractLog?.durationMs,
      });
    } else if (validWithAmount.length > 1) {
      entries.push({
        id: 'invoice-amounts-extracted',
        stepNumber: extractLog?.stepNumber,
        serviceId: 'gmail',
        status: 'completed',
        title: `Extracted invoice amounts for ${validWithAmount.length} invoices.`,
        detail: validWithAmount
          .slice(0, 3)
          .map(
            (r) =>
              `${extractVendorName(r)}: ${resolveRecordAmountDisplay(r)}`
          )
          .join(' · '),
        timestampMs: extractLog?.createdAtMs,
        durationMs: extractLog?.durationMs,
      });
    } else if (activeInvoices.length > 0) {
      entries.push({
        id: 'invoice-fields-extracted',
        stepNumber: extractLog?.stepNumber,
        serviceId: 'gmail',
        status: 'completed',
        title: `Extracted invoice details from ${activeInvoices.length} document${activeInvoices.length === 1 ? '' : 's'}.`,
        timestampMs: extractLog?.createdAtMs,
        durationMs: extractLog?.durationMs,
      });
    }

    if (unclearItems.length > 0 && effectiveStatus === 'awaiting_approval') {
      entries.push({
        id: 'invoice-unclear-approval',
        stepNumber: extractLog?.stepNumber,
        serviceId: 'gmail',
        status: 'awaiting_approval',
        title: `Waiting for approval because ${
          unclearItems[0].unclearFields || 'invoice fields'
        } could not be confirmed automatically.`,
        detail: unclearItems[0].validationReason,
        timestampMs: extractLog?.createdAtMs,
      });
    }
  }

  if ((exec.skippedDuplicates?.length ?? 0) > 0) {
    for (const dup of exec.skippedDuplicates!.slice(0, 4)) {
      entries.push({
        id: `dup-invoice-${dup.dedupeKey || dup.messageId}`,
        serviceId: 'sheets',
        status: 'skipped',
        title: `Skipped duplicate invoice from ${dup.vendor || 'Vendor'}${
          dup.invoiceNumber ? ` (#${dup.invoiceNumber})` : ''
        }.`,
        detail: dup.reason,
      });
    }
  }

  // 4. Google Sheets Updates / Reports / Structure Guard
  const sheetAppendLog = findLog('sheets_append_row');
  const sheetTitleRaw =
    extras?.spreadsheetTitle?.trim() ||
    exec.sheetsPreview?.spreadsheetTitle?.trim() ||
    exec.sheetsSummaryReport?.spreadsheetTitle?.trim() ||
    exec.sheetsAutomatedReport?.spreadsheetTitle?.trim() ||
    '';
  const sheetPhrase = sheetTitleRaw
    ? /spreadsheet|sheet/i.test(sheetTitleRaw)
      ? sheetTitleRaw
      : `${sheetTitleRaw} spreadsheet`
    : 'Expenses spreadsheet';

  if (
    sheetAppendLog &&
    sheetAppendLog.status === 'succeeded' &&
    (sheetAppendLog.itemsProcessed > 0 ||
      (exec.sheetsPreview?.appendedRows?.length ?? 0) > 0)
  ) {
    coveredActionTypes.add('sheets_append_row');
    entries.push({
      id: 'sheets-updated-success',
      stepNumber: sheetAppendLog.stepNumber,
      serviceId: 'sheets',
      status: 'completed',
      title: `${sheetPhrase} updated successfully.`,
      detail: `${Math.max(
        sheetAppendLog.itemsProcessed,
        exec.sheetsPreview?.appendedRows?.length ?? 0
      )} row${
        Math.max(
          sheetAppendLog.itemsProcessed,
          exec.sheetsPreview?.appendedRows?.length ?? 0
        ) === 1
          ? ''
          : 's'
      } recorded.`,
      timestampMs: sheetAppendLog.createdAtMs,
      durationMs: sheetAppendLog.durationMs,
    });
  } else if (
    exec.sheetsPreview &&
    exec.sheetsPreview.readyChangeCount > 0 &&
    effectiveStatus === 'awaiting_approval'
  ) {
    coveredActionTypes.add('sheets_update_cells');
    coveredActionTypes.add('sheets_clean_or_deduplicate');
    coveredActionTypes.add('sheets_generate_calculations');
    entries.push({
      id: 'sheets-approval-needed',
      serviceId: 'sheets',
      status: 'awaiting_approval',
      title: `${exec.sheetsPreview.readyChangeCount} spreadsheet update${
        exec.sheetsPreview.readyChangeCount === 1 ? '' : 's'
      } waiting for your approval.`,
      detail: exec.sheetsPreview.summary,
    });
  }

  if (exec.sheetsStructureAlert?.detected) {
    coveredActionTypes.add('sheets_generate_summary_report');
    entries.push({
      id: 'sheets-structure-alert',
      serviceId: 'sheets',
      status: 'failed',
      title: 'Workflow paused because spreadsheet column structure changed.',
      detail: exec.sheetsStructureAlert.summary,
    });
  }

  if (exec.sheetsAutomatedReport) {
    coveredActionTypes.add('sheets_generate_summary_report');
    const reportLog = findLog('sheets_generate_summary_report');
    entries.push({
      id: 'sheets-report-generated',
      stepNumber: reportLog?.stepNumber,
      serviceId: 'sheets',
      status: 'completed',
      title: `Generated report for ${exec.sheetsAutomatedReport.spreadsheetTitle}.`,
      detail: exec.sheetsAutomatedReport.headline,
      timestampMs: reportLog?.createdAtMs,
      durationMs: reportLog?.durationMs,
    });
    for (const dest of exec.sheetsAutomatedReport.savedDestinations ?? []) {
      if (dest.destination === 'in_app') continue;
      if (dest.status === 'failed') {
        entries.push({
          id: `sheets-report-dest-fail-${dest.destination}`,
          serviceId: dest.destination === 'gmail_email' ? 'gmail' : 'drive',
          status: 'failed',
          title: `Failed to deliver report to ${dest.targetLabel}.`,
          detail: dest.detail,
        });
      } else if (dest.status === 'saved') {
        entries.push({
          id: `sheets-report-dest-ok-${dest.destination}`,
          serviceId: dest.destination === 'gmail_email' ? 'gmail' : 'drive',
          status: 'completed',
          title: `Delivered report to ${dest.targetLabel}.`,
        });
      }
    }
  } else if (exec.sheetsSummaryReport) {
    coveredActionTypes.add('sheets_generate_summary_report');
    entries.push({
      id: 'sheets-summary-report',
      serviceId: 'sheets',
      status: 'completed',
      title: `Generated summary report for ${exec.sheetsSummaryReport.spreadsheetTitle}.`,
      detail: exec.sheetsSummaryReport.narrative,
    });
  }

  if (exec.sheetsComparison) {
    coveredActionTypes.add('sheets_compare_data');
    entries.push({
      id: 'sheets-comparison',
      serviceId: 'sheets',
      status: 'completed',
      title: `Compared ${exec.sheetsComparison.leftLabel} with ${exec.sheetsComparison.rightLabel}.`,
      detail: `${exec.sheetsComparison.addedRows.length} added, ${exec.sheetsComparison.removedRows.length} removed, ${exec.sheetsComparison.modifiedCells.length} changed.`,
    });
  }

  // 5. Google Drive Organization Report
  if (exec.driveReport) {
    const dr = exec.driveReport;
    const driveOrgLog = findLog('drive_organize_or_rename_file');
    if (dr.appliedCount > 0) {
      coveredActionTypes.add('drive_organize_or_rename_file');
      entries.push({
        id: 'drive-org-applied',
        stepNumber: driveOrgLog?.stepNumber,
        serviceId: 'drive',
        status: 'completed',
        title: `Organised ${dr.appliedCount} file${dr.appliedCount === 1 ? '' : 's'} in Google Drive.`,
        detail: dr.completionSummary,
        timestampMs: driveOrgLog?.createdAtMs,
        durationMs: driveOrgLog?.durationMs,
      });
    } else if (
      effectiveStatus === 'awaiting_approval' &&
      (exec.drivePreview?.length ?? dr.plannedOperations.length) > 0
    ) {
      coveredActionTypes.add('drive_organize_or_rename_file');
      const ops = exec.drivePreview ?? dr.plannedOperations;
      const pendingCount = ops.filter(
        (op) => op.actionKind !== 'noop' && op.actionKind !== 'skip_permission'
      ).length;
      if (pendingCount > 0) {
        entries.push({
          id: 'drive-org-approval',
          serviceId: 'drive',
          status: 'awaiting_approval',
          title: `${pendingCount} Google Drive file change${
            pendingCount === 1 ? '' : 's'
          } waiting for your approval.`,
        });
      }
    }
    if (dr.errorCount > 0) {
      entries.push({
        id: 'drive-org-errors',
        serviceId: 'drive',
        status: 'failed',
        title: `${dr.errorCount} Google Drive operation${
          dr.errorCount === 1 ? '' : 's'
        } failed.`,
        detail: dr.permissionErrors[0],
      });
    }
  }

  // 6. Google Calendar Events & Scheduling
  if (exec.calendarReport) {
    const cr = exec.calendarReport;
    const calLog = actionLogs.find((l) => l.serviceId === 'calendar');
    if (cr.createdCount > 0) {
      coveredActionTypes.add('calendar_create_event_proposal');
      entries.push({
        id: 'cal-created',
        stepNumber: calLog?.stepNumber,
        serviceId: 'calendar',
        status: 'completed',
        title: `Created ${cr.createdCount} event${cr.createdCount === 1 ? '' : 's'} on ${cr.calendarName}.`,
        timestampMs: calLog?.createdAtMs,
        durationMs: calLog?.durationMs,
      });
    }
    if (cr.updatedCount > 0) {
      coveredActionTypes.add('calendar_update_event');
      entries.push({
        id: 'cal-updated',
        serviceId: 'calendar',
        status: 'completed',
        title: `Updated ${cr.updatedCount} calendar event${cr.updatedCount === 1 ? '' : 's'}.`,
      });
    }
    if (cr.cancelledCount > 0) {
      coveredActionTypes.add('calendar_cancel_event');
      entries.push({
        id: 'cal-cancelled',
        serviceId: 'calendar',
        status: 'completed',
        title: `Cancelled ${cr.cancelledCount} calendar event${cr.cancelledCount === 1 ? '' : 's'}.`,
      });
    }
    if (cr.failedCount > 0) {
      const errDetail = cr.appliedChanges.find((c) => c.status === 'failed')?.error;
      entries.push({
        id: 'cal-failed',
        serviceId: 'calendar',
        status: 'failed',
        title: `${cr.failedCount} Google Calendar update${cr.failedCount === 1 ? '' : 's'} failed.`,
        detail: errDetail,
      });
    }
  } else if (exec.calendarPreview && effectiveStatus === 'awaiting_approval') {
    coveredActionTypes.add('calendar_create_event_proposal');
    coveredActionTypes.add('calendar_update_event');
    coveredActionTypes.add('calendar_cancel_event');
    entries.push({
      id: 'cal-approval',
      serviceId: 'calendar',
      status: 'awaiting_approval',
      title: exec.calendarPreview.clarificationNeeded
        ? 'Waiting for you to clarify the meeting date before proposing times.'
        : ensurePeriod(
            exec.calendarPreview.summary ||
              'Calendar change prepared for your approval'
          ),
    });
  }

  // 7. Gmail outgoing emails
  if (extras?.sentMessages && extras.sentMessages.length > 0) {
    coveredActionTypes.add('gmail_send_email');
    const sendLog = findLog('gmail_send_email');
    entries.push({
      id: 'gmail-sent',
      stepNumber: sendLog?.stepNumber,
      serviceId: 'gmail',
      status: 'completed',
      title:
        extras.sentMessages.length === 1
          ? `Sent reply to ${extras.sentMessages[0].to}.`
          : `Sent ${extras.sentMessages.length} email replies via Gmail.`,
      detail: extras.sentMessages[0].subject,
      timestampMs: sendLog?.createdAtMs,
      durationMs: sendLog?.durationMs,
    });
  }

  // 8. Include any remaining action logs not yet represented by domain entries (especially failures / approvals / skips)
  for (const log of actionLogs) {
    const alreadyCovered = coveredActionTypes.has(log.actionType);
    if (!alreadyCovered || log.status === 'failed' || log.status === 'awaiting_approval') {
      const converted = formatHumanActionLog(log);
      if (!entries.some((e) => e.id === converted.id)) {
        if (log.status === 'awaiting_approval' && entries.some((e) => e.status === 'awaiting_approval')) {
          continue;
        }
        if (log.status === 'failed' && entries.some((e) => e.status === 'failed' && e.stepNumber === log.stepNumber)) {
          continue;
        }
        entries.push(converted);
      }
    }
  }

  // 9. Include explicit pending approval tasks
  const matchingTasks = (extras?.pendingApprovalTasks ?? []).filter(
    (t) =>
      t.status === 'pending' &&
      (t.executionId
        ? t.executionId === exec.id
        : effectiveStatus === 'awaiting_approval' && t.workflowId === exec.workflowId)
  );
  for (const task of matchingTasks) {
    if (!entries.some((e) => e.status === 'awaiting_approval')) {
      entries.push({
        id: `approval-task-${task.id}`,
        serviceId: task.serviceId,
        status: 'awaiting_approval',
        title: ensurePeriod(`Waiting for approval: ${task.actionLabel}`),
        detail: task.summary,
        timestampMs: task.createdAtMs,
      });
    }
  }

  // 10. Running / queued in-progress marker
  if (effectiveStatus === 'running' || effectiveStatus === 'queued') {
    entries.push({
      id: 'running-stage',
      status: 'running',
      title: ensurePeriod(
        exec.currentStageLabel ||
          (effectiveStatus === 'queued'
            ? 'Queued to run automatically'
            : 'Processing your automation now')
      ),
      timestampMs: exec.updatedAtMs,
    });
  }

  // 11. Ensure awaiting_approval always has at least one approval step
  if (
    effectiveStatus === 'awaiting_approval' &&
    !entries.some((e) => e.status === 'awaiting_approval')
  ) {
    entries.push({
      id: 'awaiting-approval-generic',
      status: 'awaiting_approval',
      title: 'Waiting for your approval before applying changes.',
      detail: exec.currentStageLabel || undefined,
      timestampMs: exec.completedAtMs ?? exec.updatedAtMs,
    });
  }

  // 12. Ensure failed runs ALWAYS show a clear failed step
  if (
    effectiveStatus === 'failed' &&
    !entries.some((e) => e.status === 'failed')
  ) {
    entries.push({
      id: 'failed-step-fallback',
      status: 'failed',
      title: exec.failedStepLabel
        ? `Failed at ${exec.failedStepLabel}.`
        : 'Workflow execution failed.',
      detail:
        exec.failureClassification?.explanation ||
        exec.errorDetail ||
        'One or more required actions failed.',
      timestampMs: exec.completedAtMs ?? exec.updatedAtMs,
    });
  }

  // 13. Fallback for historical runs with sparse metadata
  if (entries.length === 0) {
    const cleanText = ensurePeriod(
      exec.shortSummary || exec.summary || 'Automation run completed'
    );
    entries.push({
      id: 'summary-fallback',
      serviceId: exec.services[0],
      status:
        effectiveStatus === 'failed'
          ? 'failed'
          : effectiveStatus === 'awaiting_approval'
            ? 'awaiting_approval'
            : effectiveStatus === 'running' || effectiveStatus === 'queued'
              ? 'running'
              : effectiveStatus === 'skipped'
                ? 'skipped'
                : 'completed',
      title: cleanText,
      timestampMs: exec.completedAtMs ?? exec.startedAtMs ?? exec.queuedAtMs,
    });
  }

  return entries.slice(0, 20);
}

export function summarizeExecutionActionCounts(
  exec: WorkflowExecutionRecord,
  timeline?: ExecutionTimelineEntry[],
  approvalTasks?: WorkflowApprovalTask[]
): ExecutionActionCountsSummary {
  const effectiveStatus = resolveEffectiveExecutionStatus(exec);
  const resolvedTimeline = timeline ?? exec.timeline ?? [];

  const logs = exec.actionLogs ?? [];
  const logCompleted = logs.filter((l) => l.status === 'succeeded').length;
  const logFailed = logs.filter((l) => l.status === 'failed').length;
  const logPending = logs.filter((l) => l.status === 'awaiting_approval').length;
  const logSkipped = logs.filter(
    (l) => l.status === 'skipped_condition' || l.status === 'skipped_duplicate'
  ).length;

  const tlCompleted = resolvedTimeline.filter((t) => t.status === 'completed').length;
  const tlFailed = resolvedTimeline.filter((t) => t.status === 'failed').length;
  const tlPending = resolvedTimeline.filter(
    (t) => t.status === 'awaiting_approval'
  ).length;
  const tlSkipped = resolvedTimeline.filter((t) => t.status === 'skipped').length;

  const matchingPendingTasks = (approvalTasks ?? []).filter(
    (t) =>
      t.status === 'pending' &&
      (t.executionId
        ? t.executionId === exec.id
        : effectiveStatus === 'awaiting_approval' && t.workflowId === exec.workflowId)
  ).length;

  const completedCount =
    typeof exec.completedActionCount === 'number' && exec.completedActionCount > 0
      ? exec.completedActionCount
      : Math.max(exec.stepsSucceeded ?? 0, logCompleted, tlCompleted);

  const failedCount = Math.max(
    exec.failedActionCount ?? 0,
    logFailed,
    tlFailed,
    exec.attachmentFilingResults?.filter((r) => r.status === 'failed').length ?? 0,
    exec.driveReport?.errorCount ?? 0,
    exec.calendarReport?.failedCount ?? 0,
    effectiveStatus === 'failed' ? 1 : 0
  );

  const pendingApprovalCount = Math.max(
    exec.pendingApprovalCount ?? 0,
    logPending,
    tlPending,
    matchingPendingTasks,
    effectiveStatus === 'awaiting_approval' ? 1 : 0
  );

  const skippedCount = Math.max(exec.stepsSkipped ?? 0, logSkipped, tlSkipped);

  const durationMs =
    typeof exec.durationMs === 'number' && Number.isFinite(exec.durationMs)
      ? exec.durationMs
      : exec.startedAtMs && exec.completedAtMs && exec.completedAtMs >= exec.startedAtMs
        ? exec.completedAtMs - exec.startedAtMs
        : null;

  return {
    completedCount,
    failedCount,
    pendingApprovalCount,
    skippedCount,
    durationMs,
  };
}

export function matchesStatusFilter(
  exec: WorkflowExecutionRecord,
  filter: ActivityStatusFilter
): boolean {
  if (filter === 'all') return true;
  const effective: EngineExecutionStatus = resolveEffectiveExecutionStatus(exec);
  if (filter === 'running') {
    return effective === 'running' || effective === 'queued';
  }
  return effective === filter;
}

export function matchesServiceFilter(
  exec: WorkflowExecutionRecord,
  service: ActivityServiceFilter
): boolean {
  if (service === 'all') return true;
  if (Array.isArray(exec.services) && exec.services.includes(service)) {
    return true;
  }
  if (exec.actionLogs?.some((l) => l.serviceId === service)) {
    return true;
  }
  if (exec.timeline?.some((t) => t.serviceId === service)) {
    return true;
  }
  return false;
}

export function matchesDateRangeFilter(
  exec: WorkflowExecutionRecord,
  preset: ActivityDateRangePreset,
  options?: { fromDate?: string; toDate?: string; nowMs?: number }
): boolean {
  if (preset === 'all') return true;
  const timestamp =
    exec.startedAtMs ?? exec.queuedAtMs ?? exec.completedAtMs ?? exec.updatedAtMs;
  if (!timestamp || !Number.isFinite(timestamp)) return false;

  const now = options?.nowMs ? new Date(options.nowMs) : new Date();
  if (preset === 'today') {
    const startOfToday = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
      0,
      0,
      0,
      0
    ).getTime();
    return timestamp >= startOfToday && timestamp <= now.getTime() + 86_400_000;
  }

  if (preset === 'last_7_days') {
    const cutoff = now.getTime() - 7 * 86_400_000;
    return timestamp >= cutoff;
  }

  if (preset === 'last_30_days') {
    const cutoff = now.getTime() - 30 * 86_400_000;
    return timestamp >= cutoff;
  }

  // Custom date range (YYYY-MM-DD local bounds)
  const parseLocalStart = (yyyyMmDd?: string): number | null => {
    if (!yyyyMmDd || !/^\d{4}-\d{2}-\d{2}$/.test(yyyyMmDd)) return null;
    const [y, m, d] = yyyyMmDd.split('-').map(Number);
    return new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
  };
  const parseLocalEnd = (yyyyMmDd?: string): number | null => {
    if (!yyyyMmDd || !/^\d{4}-\d{2}-\d{2}$/.test(yyyyMmDd)) return null;
    const [y, m, d] = yyyyMmDd.split('-').map(Number);
    return new Date(y, m - 1, d, 23, 59, 59, 999).getTime();
  };

  const fromMs = parseLocalStart(options?.fromDate);
  const toMs = parseLocalEnd(options?.toDate);
  if (fromMs !== null && timestamp < fromMs) return false;
  if (toMs !== null && timestamp > toMs) return false;
  return true;
}

export function filterExecutions(
  executions: WorkflowExecutionRecord[],
  filters: ExecutionFilterCriteria
): WorkflowExecutionRecord[] {
  const query = (filters.searchQuery || '').trim().toLowerCase();

  return executions.filter((exec) => {
    if (!matchesStatusFilter(exec, filters.status)) return false;
    if (!matchesServiceFilter(exec, filters.service)) return false;
    if (
      !matchesDateRangeFilter(exec, filters.datePreset, {
        fromDate: filters.fromDate,
        toDate: filters.toDate,
        nowMs: filters.nowMs,
      })
    ) {
      return false;
    }

    if (query) {
      const serviceNames = (exec.services ?? [])
        .map((id) => GOOGLE_INTEGRATION_BY_ID[id]?.name ?? id)
        .join(' ');
      const timelineText = (exec.timeline ?? [])
        .map((t) => `${t.title} ${t.detail ?? ''}`)
        .join(' ');
      const haystack = `${exec.workflowName} ${exec.shortSummary ?? ''} ${
        exec.summary
      } ${exec.errorDetail ?? ''} ${serviceNames} ${timelineText}`.toLowerCase();
      if (!haystack.includes(query)) return false;
    }

    return true;
  });
}
