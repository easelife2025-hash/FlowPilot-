'use client';

import * as React from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  FileSpreadsheet,
  Lock,
  Sparkles,
  Table2,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/Button';
import { TouchCheckbox } from '@/components/ui/MotionPrimitives';
import type {
  SheetsComparisonResult,
  SheetsPreviewPlan,
  SheetsSummaryReport,
} from '@/lib/engine/types';

export interface SheetsDecisionSubmissionItem {
  changeId: string;
  action: 'apply' | 'skip';
}

interface SheetsExecutionPreviewProps {
  executionId: string;
  sheetsPreview?: SheetsPreviewPlan;
  sheetsSummaryReport?: SheetsSummaryReport;
  sheetsComparison?: SheetsComparisonResult;
  canApprove?: boolean;
  busy?: boolean;
  onSubmitSheetsDecisions?: (
    executionId: string,
    decisions: SheetsDecisionSubmissionItem[],
    approveAndResume: boolean
  ) => Promise<void> | void;
}

export function SheetsExecutionPreviewSection({
  executionId,
  sheetsPreview,
  sheetsSummaryReport,
  sheetsComparison,
  canApprove = false,
  busy = false,
  onSubmitSheetsDecisions,
}: SheetsExecutionPreviewProps) {
  const [selectedOverrides, setSelectedOverrides] = React.useState<
    Record<string, boolean>
  >({});

  if (!sheetsPreview && !sheetsSummaryReport && !sheetsComparison) {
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

  return (
    <div className="rounded-lg border border-border bg-paper-muted/35 p-3.5 space-y-3">
      {sheetsPreview && (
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

      {summary && (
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
