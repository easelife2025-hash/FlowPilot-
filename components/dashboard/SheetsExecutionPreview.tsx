'use client';

import * as React from 'react';
import {
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ExternalLink,
  FileSpreadsheet,
  Lock,
  PauseCircle,
  ShieldCheck,
  Sparkles,
  Table2,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/Button';
import { TouchCheckbox } from '@/components/ui/MotionPrimitives';
import { summarizeSheetsPreviewPlainEnglish } from '@/lib/engine/sheets-summary-helper';
import { sanitizeExternalHttpsUrl } from '@/lib/assistant/types';
import type {
  SheetsAutomatedReport,
  SheetsComparisonResult,
  SheetsPreviewPlan,
  SheetsStructureChangeAlert,
  SheetsSummaryReport,
} from '@/lib/engine/types';

export interface SheetsDecisionSubmissionItem {
  changeId: string;
  action: 'apply' | 'skip';
}

interface SheetsExecutionPreviewProps {
  executionId: string;
  workflowId?: string;
  sheetsPreview?: SheetsPreviewPlan;
  sheetsSummaryReport?: SheetsSummaryReport;
  sheetsAutomatedReport?: SheetsAutomatedReport;
  sheetsStructureAlert?: SheetsStructureChangeAlert;
  sheetsComparison?: SheetsComparisonResult;
  canApprove?: boolean;
  busy?: boolean;
  onSubmitSheetsDecisions?: (
    executionId: string,
    decisions: SheetsDecisionSubmissionItem[],
    approveAndResume: boolean
  ) => Promise<void> | void;
  onAcceptStructureBaseline?: (
    workflowId: string,
    sheetTab?: string,
    spreadsheetId?: string
  ) => Promise<void> | void;
}

export function SheetsExecutionPreviewSection({
  executionId,
  workflowId,
  sheetsPreview,
  sheetsSummaryReport,
  sheetsAutomatedReport,
  sheetsStructureAlert,
  sheetsComparison,
  canApprove = false,
  busy = false,
  onSubmitSheetsDecisions,
  onAcceptStructureBaseline,
}: SheetsExecutionPreviewProps) {
  const [selectedOverrides, setSelectedOverrides] = React.useState<
    Record<string, boolean>
  >({});
  const [acceptingBaseline, setAcceptingBaseline] = React.useState(false);

  if (
    !sheetsPreview &&
    !sheetsSummaryReport &&
    !sheetsAutomatedReport &&
    !sheetsStructureAlert &&
    !sheetsComparison
  ) {
    return null;
  }

  const planScopeKey = sheetsPreview?.planHash || sheetsPreview?.planId || 'plan';
  const isCellSelected = (
    c: NonNullable<typeof sheetsPreview>['cellChanges'][number]
  ) => {
    const key = `${planScopeKey}:${c.changeId}`;
    return key in selectedOverrides
      ? selectedOverrides[key]
      : c.selected !== false;
  };

  const actionableChanges = (sheetsPreview?.cellChanges ?? []).filter(
    (c) => !c.isFormula && !c.isProtected && c.actionKind !== 'noop'
  );
  const selectedCount = actionableChanges.filter((c) => isCellSelected(c)).length;

  const summary = sheetsSummaryReport ?? sheetsPreview?.summaryReport;
  const comparison = sheetsComparison ?? sheetsPreview?.comparisonResult;

  const handleSubmit = (approveAndResume: boolean) => {
    if (!onSubmitSheetsDecisions || actionableChanges.length === 0) return;
    const decisions: SheetsDecisionSubmissionItem[] = actionableChanges.map(
      (c) => ({
        changeId: c.changeId,
        action: isCellSelected(c) ? 'apply' : 'skip',
      })
    );
    void onSubmitSheetsDecisions(executionId, decisions, approveAndResume);
  };

  const handleAcceptBaseline = async () => {
    if (!workflowId || !onAcceptStructureBaseline || acceptingBaseline) return;
    setAcceptingBaseline(true);
    try {
      await onAcceptStructureBaseline(
        workflowId,
        sheetsStructureAlert?.sheetTab,
        sheetsStructureAlert?.spreadsheetId
      );
    } finally {
      setAcceptingBaseline(false);
    }
  };

  return (
    <div className="rounded-lg border border-border bg-paper-muted/35 p-3.5 space-y-3">
      {sheetsStructureAlert?.detected && (
        <div className="rounded-md border border-danger/35 bg-danger/5 p-3.5 space-y-2.5">
          <div className="flex items-start gap-2.5">
            <PauseCircle className="h-4 w-4 text-danger shrink-0 mt-0.5" aria-hidden="true" />
            <div className="min-w-0 space-y-1">
              <p className="text-[13px] font-semibold text-danger">
                Workflow paused: Spreadsheet structure changed
              </p>
              <p className="text-[12px] text-ink-secondary leading-relaxed">
                {sheetsStructureAlert.summary}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px]">
            <div className="rounded border border-border bg-surface p-2 space-y-1">
              <p className="font-semibold text-ink-muted uppercase tracking-wide">
                Expected columns
              </p>
              <p className="font-mono text-ink break-words">
                {sheetsStructureAlert.expectedHeaders.join(' · ') || '—'}
              </p>
            </div>
            <div className="rounded border border-border bg-surface p-2 space-y-1">
              <p className="font-semibold text-ink-muted uppercase tracking-wide">
                Current columns in {sheetsStructureAlert.sheetTab}
              </p>
              <p className="font-mono text-ink break-words">
                {sheetsStructureAlert.actualHeaders.join(' · ') || '—'}
              </p>
            </div>
          </div>

          {(sheetsStructureAlert.missingColumns.length > 0 ||
            sheetsStructureAlert.addedColumns.length > 0 ||
            sheetsStructureAlert.movedColumns.length > 0) && (
            <div className="text-[11px] text-ink-secondary space-y-0.5">
              {sheetsStructureAlert.missingColumns.length > 0 && (
                <p>
                  <span className="font-semibold text-danger">Missing/renamed:</span>{' '}
                  {sheetsStructureAlert.missingColumns.join(', ')}
                </p>
              )}
              {sheetsStructureAlert.addedColumns.length > 0 && (
                <p>
                  <span className="font-semibold text-accent">Added:</span>{' '}
                  {sheetsStructureAlert.addedColumns.join(', ')}
                </p>
              )}
              {sheetsStructureAlert.movedColumns.length > 0 && (
                <p>
                  <span className="font-semibold text-ink">Moved columns:</span>{' '}
                  {sheetsStructureAlert.movedColumns
                    .map((m) => `${m.column} (#${m.expectedIndex + 1} -> #${m.actualIndex + 1})`)
                    .join(', ')}
                </p>
              )}
            </div>
          )}

          {workflowId && onAcceptStructureBaseline && (
            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              <Button
                type="button"
                variant="primary"
                size="sm"
                loading={acceptingBaseline}
                onClick={handleAcceptBaseline}
              >
                Accept updated columns &amp; Resume workflow
              </Button>
            </div>
          )}
        </div>
      )}

      {sheetsAutomatedReport && (
        <div className="rounded-md border border-border bg-surface p-3.5 space-y-3.5">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="space-y-1 min-w-0">
              <div className="flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-accent shrink-0" aria-hidden="true" />
                <h4 className="text-[14px] font-semibold text-ink">
                  {sheetsAutomatedReport.headline}
                </h4>
              </div>
              <p className="text-[12px] text-ink-secondary leading-relaxed">
                {sheetsAutomatedReport.narrative}
              </p>
            </div>
            <div className="text-right font-mono text-[11px] text-ink-muted shrink-0">
              <p>{sheetsAutomatedReport.spreadsheetTitle}</p>
              <p>{sheetsAutomatedReport.sourceDataRange.fullRangeA1}</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded border border-border/80 bg-paper-muted/40 px-3 py-2 text-[11px] font-mono text-ink-secondary">
            <span>
              Source range:{' '}
              <strong className="text-ink">
                {sheetsAutomatedReport.sourceDataRange.fullRangeA1}
              </strong>
            </span>
            <span>
              {sheetsAutomatedReport.sourceDataRange.rowsScanned} row(s) scanned
            </span>
            <span>
              {sheetsAutomatedReport.currentPeriodLabel} ({sheetsAutomatedReport.sourceDataRange.currentPeriodRows} rows)
              {' vs '}
              {sheetsAutomatedReport.previousPeriodLabel} ({sheetsAutomatedReport.sourceDataRange.previousPeriodRows} rows)
            </span>
            <span>TZ: {sheetsAutomatedReport.timeZone}</span>
          </div>

          {sheetsAutomatedReport.metrics.length > 0 && (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              {sheetsAutomatedReport.metrics.map((m) => {
                const isUp = (m.percentChange ?? 0) > 0;
                const isDown = (m.percentChange ?? 0) < 0;
                return (
                  <div
                    key={m.id}
                    className="rounded-md border border-border bg-canvas/60 p-3 space-y-1"
                  >
                    <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-muted">
                      {m.label}
                    </p>
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-[18px] font-bold font-mono tabular-nums text-ink">
                        {m.formattedCurrent}
                      </span>
                      {m.percentChange !== null && (
                        <span
                          className={cn(
                            'inline-flex items-center gap-0.5 text-[11px] font-semibold font-mono tabular-nums',
                            isUp
                              ? 'text-sage'
                              : isDown
                                ? 'text-danger'
                                : 'text-ink-muted'
                          )}
                        >
                          {isUp ? (
                            <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                          ) : isDown ? (
                            <ArrowDownRight className="h-3 w-3" aria-hidden="true" />
                          ) : null}
                          {m.percentChange >= 0 ? `+${m.percentChange}%` : `${m.percentChange}%`}
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-ink-muted font-mono tabular-nums">
                      Prior: {m.formattedPrevious}
                    </p>
                  </div>
                );
              })}
            </div>
          )}

          {sheetsAutomatedReport.unusualChanges.length > 0 && (
            <div className="rounded-md border border-accent/35 bg-accent/5 p-3 space-y-1.5">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-accent">
                Unusual changes detected ({sheetsAutomatedReport.unusualChanges.length})
              </p>
              <ul className="space-y-1 text-[12px] text-ink-secondary">
                {sheetsAutomatedReport.unusualChanges.map((u, idx) => (
                  <li key={`${u.severity}-${idx}`} className="leading-snug">
                    <span className="font-semibold text-ink">{u.title}:</span>{' '}
                    {u.description}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {sheetsAutomatedReport.groupBreakdown &&
            sheetsAutomatedReport.groupBreakdown.groups.length > 0 && (
              <div className="rounded-md border border-border overflow-hidden">
                <div className="px-3 py-1.5 bg-paper-muted/40 border-b border-border text-[11px] font-semibold uppercase tracking-wide text-ink-muted">
                  Breakdown by {sheetsAutomatedReport.groupBreakdown.groupColumn}
                </div>
                <div className="divide-y divide-border/70 text-[12px]">
                  {sheetsAutomatedReport.groupBreakdown.groups.slice(0, 8).map((g) => (
                    <div
                      key={g.groupValue}
                      className="px-3 py-1.5 flex items-center justify-between gap-2 font-mono tabular-nums"
                    >
                      <span className="font-sans font-medium text-ink truncate">
                        {g.groupValue}
                      </span>
                      <span className="text-ink-secondary shrink-0">
                        Curr: {g.currentRevenue} ({g.currentCount} orders) · Prev: {g.previousRevenue}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-[11px]">
            <div className="rounded border border-border/80 bg-canvas/50 p-2.5 space-y-1">
              <p className="font-semibold text-ink-muted uppercase tracking-wide flex items-center gap-1.5">
                <ShieldCheck className="h-3.5 w-3.5 text-sage" aria-hidden="true" />
                <span>Data validation &amp; integrity</span>
              </p>
              <p className="text-ink-secondary leading-relaxed">
                {sheetsAutomatedReport.validation.validDataRows} valid of{' '}
                {sheetsAutomatedReport.validation.totalRowsInspected} rows inspected
                ({sheetsAutomatedReport.validation.excludedRowCount} excluded,{' '}
                {sheetsAutomatedReport.validation.missingValueCount} missing cell(s)).
                Zero missing values invented.
              </p>
              {sheetsAutomatedReport.validation.excludedRowSamples.length > 0 && (
                <p className="font-mono text-ink-muted">
                  Excluded sample:{' '}
                  {sheetsAutomatedReport.validation.excludedRowSamples
                    .slice(0, 3)
                    .map((s) => `Row ${s.rowNumber} (${s.reason})`)
                    .join('; ')}
                </p>
              )}
            </div>

            <div className="rounded border border-border/80 bg-canvas/50 p-2.5 space-y-1">
              <p className="font-semibold text-ink-muted uppercase tracking-wide">
                Calculations used
              </p>
              <ul className="space-y-0.5 text-ink-secondary font-mono">
                {sheetsAutomatedReport.calculationsUsed.map((calc, i) => (
                  <li key={i} className="break-words">
                    • {calc}
                  </li>
                ))}
              </ul>
            </div>
          </div>

          {sheetsAutomatedReport.savedDestinations.length > 0 && (
            <div className="space-y-1">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-muted">
                Saved destinations &amp; notification
              </p>
              <div className="flex flex-wrap gap-2">
                {sheetsAutomatedReport.savedDestinations.map((dest, idx) => (
                  <div
                    key={`${dest.destination}-${idx}`}
                    className="inline-flex items-center gap-1.5 rounded border border-border px-2.5 py-1 text-[11px] bg-canvas"
                  >
                    <span
                      className={cn(
                        'font-semibold',
                        dest.status === 'saved'
                          ? 'text-sage'
                          : dest.status === 'failed'
                            ? 'text-danger'
                            : 'text-ink-muted'
                      )}
                    >
                      {dest.status === 'saved' ? 'Saved' : dest.status}:
                    </span>
                    <span className="text-ink">{dest.targetLabel}</span>
                    {(() => {
                      const safeUrl = sanitizeExternalHttpsUrl(dest.webViewLink);
                      return safeUrl ? (
                        <a
                          href={safeUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-0.5 text-accent hover:underline"
                        >
                          <span>Open</span>
                          <ExternalLink className="h-3 w-3" aria-hidden="true" />
                        </a>
                      ) : null;
                    })()}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {sheetsPreview && !sheetsAutomatedReport && (
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <FileSpreadsheet
                className="h-4 w-4 text-sage shrink-0"
                aria-hidden="true"
              />
              <span className="text-[13px] font-semibold text-ink truncate">
                {sheetsPreview.spreadsheetTitle} · {sheetsPreview.sheetTab}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] tabular-nums text-ink-muted">
              <span>{sheetsPreview.readyChangeCount} ready</span>
              <span>{sheetsPreview.skippedFormulaCount} formulas safe</span>
              <span>{sheetsPreview.skippedProtectedCount} protected safe</span>
            </div>
          </div>

          <p className="text-[12px] text-ink-secondary leading-relaxed">
            {sheetsPreview.summary}
          </p>

          {(() => {
            const plain = summarizeSheetsPreviewPlainEnglish(sheetsPreview);
            return (
              <div className="rounded-md border border-sage/30 bg-sage/5 px-3 py-2.5 space-y-1">
                <p className="text-[12px] font-semibold text-ink">
                  What happened in plain English: {plain.headline}
                </p>
                <p className="text-[12px] text-ink-secondary leading-relaxed">
                  {plain.plainExplanation}
                </p>
                <p className="text-[11px] text-sage font-medium">
                  {plain.safetyNote}
                </p>
              </div>
            );
          })()}

          {sheetsPreview.duplicateReport &&
            sheetsPreview.duplicateReport.groups.length > 0 && (
              <div className="rounded-md border border-border bg-surface p-2.5 space-y-1.5">
                <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-muted">
                  Duplicate groups detected ({sheetsPreview.duplicateReport.duplicateRowCount} extra row(s))
                </p>
                <div className="space-y-1 max-h-36 overflow-y-auto">
                  {sheetsPreview.duplicateReport.groups.slice(0, 8).map((g) => (
                    <div
                      key={g.groupId}
                      className="flex flex-wrap items-center justify-between gap-2 text-[12px] border-b border-border/60 last:border-0 pb-1 last:pb-0"
                    >
                      <span className="text-ink truncate">{g.keySummary}</span>
                      <span className="font-mono text-[11px] text-accent shrink-0">
                        Rows {g.rowNumbers.join(', ')}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

          {sheetsPreview.missingReport &&
            sheetsPreview.missingReport.totalMissingCount > 0 && (
              <div className="rounded-md border border-border bg-surface p-2.5 space-y-1.5">
                <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-muted">
                  Missing values ({sheetsPreview.missingReport.totalMissingCount} cell(s))
                </p>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[12px]">
                  {sheetsPreview.missingReport.byColumn
                    .filter((c) => c.missingCount > 0)
                    .slice(0, 8)
                    .map((c) => (
                      <div
                        key={c.colIndex}
                        className="rounded border border-border/70 px-2 py-1"
                      >
                        <p className="font-medium text-ink truncate">
                          {c.columnHeader}
                        </p>
                        <p className="font-mono text-[11px] tabular-nums text-ink-muted">
                          {c.missingCount} ({c.missingPct}%)
                        </p>
                      </div>
                    ))}
                </div>
              </div>
            )}

          {sheetsPreview.cellChanges.length > 0 && (
            <div className="rounded-md border border-border bg-surface overflow-hidden">
              <div className="px-3 py-2 bg-paper-muted/40 border-b border-border flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-ink-muted">
                  Proposed cell changes ({sheetsPreview.cellChanges.length})
                </span>
                {canApprove && actionableChanges.length > 0 && (
                  <span className="font-mono text-[11px] tabular-nums text-accent">
                    {selectedCount} selected
                  </span>
                )}
              </div>
              <div className="max-h-56 overflow-y-auto divide-y divide-border/70">
                {sheetsPreview.cellChanges.slice(0, 40).map((ch) => {
                  const isSafe =
                    !ch.isFormula && !ch.isProtected && ch.actionKind !== 'noop';
                  return (
                    <div
                      key={ch.changeId}
                      className="px-3 py-2 flex items-start justify-between gap-2 text-[12px]"
                    >
                      <div className="flex items-start gap-2 min-w-0">
                        {canApprove && isSafe ? (
                          <TouchCheckbox
                            checked={isCellSelected(ch)}
                            ariaLabel={`Select ${ch.a1Notation}`}
                            onChange={() => {
                              const key = `${planScopeKey}:${ch.changeId}`;
                              const current = isCellSelected(ch);
                              setSelectedOverrides((prev) => ({
                                ...prev,
                                [key]: !current,
                              }));
                            }}
                          />
                        ) : (
                          <span className="mt-0.5 shrink-0">
                            {ch.isFormula || ch.isProtected ? (
                              <Lock
                                className="h-3.5 w-3.5 text-ink-muted"
                                aria-hidden="true"
                              />
                            ) : (
                              <CheckCircle2
                                className="h-3.5 w-3.5 text-sage"
                                aria-hidden="true"
                              />
                            )}
                          </span>
                        )}
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <code className="font-mono text-[11px] font-semibold text-ink">
                              {ch.a1Notation}
                            </code>
                            <span className="text-ink-muted">
                              ({ch.columnHeader})
                            </span>
                            {(ch.isFormula || ch.isProtected) && (
                              <span className="text-[11px] font-semibold text-accent">
                                {ch.isFormula
                                  ? 'Formula preserved'
                                  : 'Protected skipped'}
                              </span>
                            )}
                          </div>
                          <p className="font-mono text-[11px] text-ink-secondary break-all">
                            <span className="line-through text-ink-muted mr-1.5">
                              {ch.currentValue || '(blank)'}
                            </span>
                            → <span className="text-ink font-semibold">{ch.proposedValue}</span>
                          </p>
                          <p className="text-[11px] text-ink-muted">{ch.reason}</p>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {canApprove &&
            actionableChanges.length > 0 &&
            onSubmitSheetsDecisions && (
              <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => handleSubmit(false)}
                >
                  Save cell selection
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  loading={busy}
                  disabled={selectedCount === 0}
                  leftIcon={<Check className="h-3.5 w-3.5" />}
                  onClick={() => handleSubmit(true)}
                >
                  Approve &amp; Apply ({selectedCount})
                </Button>
              </div>
            )}
        </div>
      )}

      {summary && !sheetsAutomatedReport && (
        <div className="rounded-md border border-border bg-surface p-3 space-y-2">
          <div className="flex items-center gap-2">
            <Sparkles className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
            <span className="text-[12px] font-semibold text-ink">
              Summary Report — {summary.totalRows} row(s) × {summary.totalColumns} cols
            </span>
          </div>
          <p className="text-[12px] text-ink-secondary">{summary.narrative}</p>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            {summary.columnStats
              .filter((c) => c.numericCount > 0 || c.missingCount > 0)
              .slice(0, 6)
              .map((col) => (
                <div
                  key={col.colIndex}
                  className="rounded border border-border/70 px-2.5 py-1.5 text-[11px] space-y-0.5"
                >
                  <p className="font-semibold text-ink truncate">
                    {col.columnHeader}
                  </p>
                  <p className="font-mono tabular-nums text-ink-secondary">
                    {col.sum !== undefined
                      ? `Sum ${col.sum} · Avg ${col.average}`
                      : `${col.nonEmptyCount} filled · ${col.missingCount} missing`}
                  </p>
                </div>
              ))}
          </div>
        </div>
      )}

      {comparison && (
        <div className="rounded-md border border-border bg-surface p-3 space-y-2">
          <div className="flex items-center gap-2">
            <Table2 className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
            <span className="text-[12px] font-semibold text-ink">
              Comparison: {comparison.leftLabel} vs {comparison.rightLabel}
            </span>
          </div>
          <div className="flex flex-wrap gap-4 font-mono text-[11px] tabular-nums text-ink-secondary">
            <span className="text-sage">+{comparison.addedRows.length} added</span>
            <span className="text-danger">-{comparison.removedRows.length} removed</span>
            <span className="text-accent">{comparison.modifiedCells.length} modified cells</span>
            <span>{comparison.unchangedRowCount} unchanged</span>
          </div>
          {comparison.modifiedCells.length > 0 && (
            <div className="max-h-32 overflow-y-auto space-y-1 text-[11px] font-mono">
              {comparison.modifiedCells.slice(0, 12).map((m, i) => (
                <div key={`${m.key}-${m.columnHeader}-${i}`} className="text-ink-secondary">
                  <span className="font-semibold text-ink">{m.key}</span> · {m.columnHeader}:{' '}
                  <span className="line-through text-ink-muted">{m.leftValue || '(blank)'}</span>{' '}
                  → <span className="text-ink">{m.rightValue || '(blank)'}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {sheetsPreview?.warnings && sheetsPreview.warnings.length > 0 && (
        <div className="flex items-start gap-2 text-[11px] text-ink-muted">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5 text-accent" />
          <span>{sheetsPreview.warnings.join(' ')}</span>
        </div>
      )}
    </div>
  );
}
