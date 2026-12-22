'use client';

import * as React from 'react';
import Link from 'next/link';
import {
  AlertCircle,
  ArrowLeft,
  Calculator,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CopyCheck,
  FileSpreadsheet,
  GitCompare,
  History,
  Link2,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Table2,
  Wand2,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { FlowPilotLogo } from '@/components/brand/FlowPilotLogo';
import { Surface } from '@/components/ui/Surface';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBoundary } from '@/components/ui/ErrorBoundary';
import { TouchCheckbox } from '@/components/ui/MotionPrimitives';
import { formatUserFriendlyError } from '@/lib/ui/user-friendly-error';
import { summarizeSheetsPreviewPlainEnglish } from '@/lib/engine/sheets-summary-helper';
import { formatExecutionDateTime } from '@/lib/engine/activity-summary';
import { sanitizeExternalHttpsUrl } from '@/lib/assistant/types';
import type {
  SheetCellMatrix,
  SheetsApplyResult,
  SheetsAuditLogEntry,
  SheetsDateTargetFormat,
  SheetsNumberTargetFormat,
  SheetsOperationType,
  SheetsPreviewPlan,
  SpreadsheetListItem,
  SpreadsheetMetadataInfo,
} from '@/lib/engine/sheets-types';

type StudioMode =
  | 'inspect'
  | 'edit_append'
  | 'clean_dedupe'
  | 'calc_summary'
  | 'compare';

interface Capabilities {
  connected: boolean;
  accountEmail?: string;
  canRead: boolean;
  canWrite: boolean;
  canBrowse: boolean;
  grantedScopes: string[];
}

function columnLetter(idx: number): string {
  let n = idx;
  let out = '';
  do {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
}

function splitCsvInput(val: string): string[] {
  return val
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function SheetsWorkbenchClient({
  userEmail,
}: {
  userEmail: string;
}) {
  const [capabilities, setCapabilities] = React.useState<Capabilities | null>(
    null
  );
  const [spreadsheets, setSpreadsheets] = React.useState<SpreadsheetListItem[]>(
    []
  );
  const [nextPageToken, setNextPageToken] = React.useState<string | null>(null);
  const [browseNotice, setBrowseNotice] = React.useState<string | null>(null);
  const [searchQuery, setSearchQuery] = React.useState('');
  const [manualIdInput, setManualIdInput] = React.useState('');

  const [selectedSpreadsheetId, setSelectedSpreadsheetId] = React.useState('');
  const [selectedTab, setSelectedTab] = React.useState('');
  const [metadata, setMetadata] = React.useState<SpreadsheetMetadataInfo | null>(
    null
  );
  const [matrix, setMatrix] = React.useState<SheetCellMatrix | null>(null);
  const [startRow, setStartRow] = React.useState(2);

  const [mode, setMode] = React.useState<StudioMode>('inspect');
  const [loadingList, setLoadingList] = React.useState(true);
  const [loadingSheet, setLoadingSheet] = React.useState(false);
  const [runningPreview, setRunningPreview] = React.useState(false);
  const [applying, setApplying] = React.useState(false);

  const [banner, setBanner] = React.useState<{
    tone: 'success' | 'error' | 'info';
    text: string;
  } | null>(null);

  const [preview, setPreview] = React.useState<SheetsPreviewPlan | null>(null);
  const [selectedChangeIds, setSelectedChangeIds] = React.useState<
    Record<string, boolean>
  >({});
  const [writeSummaryTabChecked, setWriteSummaryTabChecked] =
    React.useState(false);
  const [auditLogs, setAuditLogs] = React.useState<SheetsAuditLogEntry[]>([]);

  // Append & cell update state
  const [editSubMode, setEditSubMode] = React.useState<'append' | 'cells'>(
    'append'
  );
  const [appendFields, setAppendFields] = React.useState<
    Record<string, string>
  >({});
  const [appendDedupeCols, setAppendDedupeCols] = React.useState('');
  const [cellEdits, setCellEdits] = React.useState<
    Array<{ a1Notation: string; newValue: string }>
  >([{ a1Notation: 'B2', newValue: '' }]);

  // Clean / Duplicate / Standardize state
  const [keyColumnsInput, setKeyColumnsInput] = React.useState('');
  const [flagDupColInput, setFlagDupColInput] = React.useState('');
  const [requiredColsInput, setRequiredColsInput] = React.useState('');
  const [normalizeEmails, setNormalizeEmails] = React.useState(true);
  const [normalizeBooleans, setNormalizeBooleans] = React.useState(true);
  const [dateFormat, setDateFormat] =
    React.useState<SheetsDateTargetFormat>('YYYY-MM-DD');
  const [numberFormat, setNumberFormat] =
    React.useState<SheetsNumberTargetFormat>('plain_decimal');
  const [dayFirst, setDayFirst] = React.useState(false);

  // Calculate & Summary state
  const [calcMode, setCalcMode] = React.useState<'summary_footer' | 'row_formula'>(
    'summary_footer'
  );
  const [calcTargetCols, setCalcTargetCols] = React.useState('');
  const [rowFormulaColName, setRowFormulaColName] =
    React.useState('Calculated Total');
  const [rowFormulaTemplate, setRowFormulaTemplate] =
    React.useState('=B{row}*C{row}');
  const [groupByCol, setGroupByCol] = React.useState('');
  const [summaryTabName, setSummaryTabName] = React.useState('');

  // Compare state
  const [compareSpreadsheetId, setCompareSpreadsheetId] = React.useState('');
  const [compareMeta, setCompareMeta] =
    React.useState<SpreadsheetMetadataInfo | null>(null);
  const [compareSheetTab, setCompareSheetTab] = React.useState('');
  const [compareKeyCols, setCompareKeyCols] = React.useState('');

  const loadSpreadsheetsList = React.useCallback(
    async (opts?: { pageToken?: string; query?: string; append?: boolean }) => {
      setLoadingList(true);
      try {
        const qs = new URLSearchParams();
        if (opts?.pageToken) qs.set('pageToken', opts.pageToken);
        if (opts?.query) qs.set('q', opts.query);
        const res = await fetch(`/api/sheets/spreadsheets?${qs.toString()}`, {
          cache: 'no-store',
        });
        const data = (await res.json().catch(() => ({}))) as {
          capabilities?: Capabilities;
          spreadsheets?: SpreadsheetListItem[];
          nextPageToken?: string | null;
          browseUnavailableReason?: string;
          auditLogs?: SheetsAuditLogEntry[];
          error?: string;
        };
        if (data.capabilities) setCapabilities(data.capabilities);
        if (data.auditLogs) setAuditLogs(data.auditLogs);
        if (data.browseUnavailableReason) {
          setBrowseNotice(data.browseUnavailableReason);
        } else {
          setBrowseNotice(null);
        }
        if (!res.ok) {
          setBanner({
            tone: 'error',
            text: data.error || 'Could not load Google Spreadsheets list.',
          });
          return;
        }
        setSpreadsheets((prev) =>
          opts?.append
            ? [...prev, ...(data.spreadsheets ?? [])]
            : (data.spreadsheets ?? [])
        );
        setNextPageToken(data.nextPageToken ?? null);
      } catch (err) {
        setBanner({
          tone: 'error',
          text: formatUserFriendlyError(
            err,
            'Could not load Google Spreadsheets list.'
          ),
        });
      } finally {
        setLoadingList(false);
      }
    },
    []
  );

  React.useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadSpreadsheetsList();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [loadSpreadsheetsList]);

  const loadWorksheet = React.useCallback(
    async (
      spreadsheetId: string,
      sheetTab?: string,
      rowStart = 2
    ) => {
      if (!spreadsheetId.trim()) return;
      setLoadingSheet(true);
      setBanner(null);
      setPreview(null);
      try {
        const qs = new URLSearchParams({
          spreadsheetId: spreadsheetId.trim(),
          startRow: String(rowStart),
          maxRows: '150',
        });
        if (sheetTab) qs.set('sheetTab', sheetTab);
        const res = await fetch(`/api/sheets/spreadsheets?${qs.toString()}`, {
          cache: 'no-store',
        });
        const data = (await res.json().catch(() => ({}))) as {
          capabilities?: Capabilities;
          metadata?: SpreadsheetMetadataInfo;
          matrix?: SheetCellMatrix;
          error?: string;
        };
        if (data.capabilities) setCapabilities(data.capabilities);
        if (!res.ok || !data.metadata || !data.matrix) {
          setBanner({
            tone: 'error',
            text: data.error || 'Failed to read spreadsheet data.',
          });
          return;
        }
        setMetadata(data.metadata);
        setMatrix(data.matrix);
        setSelectedSpreadsheetId(data.metadata.spreadsheetId);
        setSelectedTab(data.matrix.sheetTab);
        setStartRow(rowStart);

        const emptyRow: Record<string, string> = {};
        for (const h of data.matrix.headers) {
          emptyRow[h] = '';
        }
        setAppendFields(emptyRow);
      } catch (err) {
        setBanner({
          tone: 'error',
          text: formatUserFriendlyError(
            err,
            'Network error while reading spreadsheet data.'
          ),
        });
      } finally {
        setLoadingSheet(false);
      }
    },
    []
  );

  const loadCompareTabs = React.useCallback(async (targetId: string) => {
    if (!targetId.trim()) return;
    try {
      const qs = new URLSearchParams({
        spreadsheetId: targetId.trim(),
        maxRows: '10',
      });
      const res = await fetch(`/api/sheets/spreadsheets?${qs.toString()}`, {
        cache: 'no-store',
      });
      const data = (await res.json().catch(() => ({}))) as {
        metadata?: SpreadsheetMetadataInfo;
        error?: string;
      };
      if (!res.ok || !data.metadata) {
        setBanner({
          tone: 'error',
          text: data.error || 'Could not load comparison spreadsheet tabs.',
        });
        return;
      }
      setCompareMeta(data.metadata);
      setCompareSheetTab(data.metadata.sheets[0]?.title ?? '');
    } catch (err) {
      setBanner({
        tone: 'error',
        text: formatUserFriendlyError(
          err,
          'Network error while loading comparison spreadsheet.'
        ),
      });
    }
  }, []);

  const runPreview = React.useCallback(
    async (
      operationType: SheetsOperationType,
      extraPayload: Record<string, unknown> = {}
    ) => {
      if (!selectedSpreadsheetId) {
        setBanner({
          tone: 'error',
          text: 'Select a Google Spreadsheet first.',
        });
        return;
      }
      if (runningPreview || applying) return;
      setRunningPreview(true);
      setBanner(null);
      try {
        const res = await fetch('/api/sheets/preview', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'FlowPilot',
          },
          body: JSON.stringify({
            operationType,
            spreadsheetId: selectedSpreadsheetId,
            sheetTab: selectedTab || undefined,
            maxRows: 1000,
            ...extraPayload,
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          preview?: SheetsPreviewPlan;
          matrix?: SheetCellMatrix;
          error?: string;
        };
        if (!res.ok || !data.preview) {
          setBanner({
            tone: 'error',
            text: data.error || 'Could not generate preview.',
          });
          return;
        }
        setPreview(data.preview);
        if (data.matrix) setMatrix(data.matrix);

        const initSelected: Record<string, boolean> = {};
        for (const ch of data.preview.cellChanges) {
          if (!ch.isFormula && !ch.isProtected && ch.actionKind !== 'noop') {
            initSelected[ch.changeId] = ch.selected !== false;
          }
        }
        setSelectedChangeIds(initSelected);
        setWriteSummaryTabChecked(Boolean(data.preview.summaryTabPreview));

        setBanner({
          tone: 'info',
          text: data.preview.summary,
        });

        const logRes = await fetch('/api/sheets/spreadsheets?logs=1', {
          cache: 'no-store',
        }).catch(() => null);
        if (logRes?.ok) {
          const logJson = (await logRes.json().catch(() => ({}))) as {
            auditLogs?: SheetsAuditLogEntry[];
          };
          if (logJson.auditLogs) setAuditLogs(logJson.auditLogs);
        }
      } catch (err) {
        setBanner({
          tone: 'error',
          text: formatUserFriendlyError(
            err,
            'Network error while generating spreadsheet preview.'
          ),
        });
      } finally {
        setRunningPreview(false);
      }
    },
    [applying, runningPreview, selectedSpreadsheetId, selectedTab]
  );

  const handleApplyPreview = async () => {
    if (!preview || applying) return;
    setApplying(true);
    setBanner(null);
    try {
      const approvedChangeIds = preview.cellChanges
        .filter(
          (c) =>
            !c.isFormula &&
            !c.isProtected &&
            c.actionKind !== 'noop' &&
            selectedChangeIds[c.changeId] !== false
        )
        .map((c) => c.changeId);

      const approvedRowIds = preview.appendedRows
        .filter((r) => r.duplicateStatus === 'unique')
        .map((r) => r.rowId);

      const res = await fetch('/api/sheets/apply', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'FlowPilot',
        },
        body: JSON.stringify({
          confirmApply: true,
          plan: preview,
          approvedChangeIds,
          approvedRowIds,
          writeSummaryTab: writeSummaryTabChecked,
        }),
      });

      const data = (await res.json().catch(() => ({}))) as {
        result?: SheetsApplyResult;
        auditLogs?: SheetsAuditLogEntry[];
        error?: string;
      };
      if (data.auditLogs) setAuditLogs(data.auditLogs);
      if (!res.ok || !data.result) {
        setBanner({
          tone: 'error',
          text: data.error || 'Failed to apply approved Sheets changes.',
        });
        return;
      }

      setBanner({
        tone: data.result.applied ? 'success' : 'info',
        text: data.result.summary,
      });
      setPreview(null);
      await loadWorksheet(selectedSpreadsheetId, selectedTab, startRow);
    } catch (err) {
      setBanner({
        tone: 'error',
        text: formatUserFriendlyError(
          err,
          'Network error while applying approved Sheets changes.'
        ),
      });
    } finally {
      setApplying(false);
    }
  };

  const actionableChanges =
    preview?.cellChanges.filter(
      (c) => !c.isFormula && !c.isProtected && c.actionKind !== 'noop'
    ) ?? [];
  const checkedChangeCount = actionableChanges.filter(
    (c) => selectedChangeIds[c.changeId] !== false
  ).length;
  const uniqueAppendCount =
    preview?.appendedRows.filter((r) => r.duplicateStatus === 'unique')
      .length ?? 0;
  const hasWritablePreview =
    checkedChangeCount > 0 ||
    uniqueAppendCount > 0 ||
    (Boolean(preview?.summaryTabPreview) && writeSummaryTabChecked);

  return (
    <div className="min-h-dvh bg-canvas text-ink">
      <header className="sticky top-0 z-30 border-b border-border bg-canvas/95 backdrop-blur-md">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 h-14 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <Link
              href="/dashboard"
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg px-2 -ml-2 text-[13px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink transition-colors"
            >
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              <span>Dashboard</span>
            </Link>
            <span className="text-border-strong" aria-hidden="true">
              /
            </span>
            <FlowPilotLogo variant="nav" />
            <span className="hidden sm:inline text-[13px] font-semibold text-ink-muted truncate">
              Google Sheets Studio
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <span className="hidden md:inline text-[12px] text-ink-muted">
              {userEmail}
            </span>
            <Link
              href="/connections"
              className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-border-strong bg-surface px-3 text-[13px] font-semibold text-ink hover:bg-surface-subtle transition-colors"
            >
              <Link2 className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
              <span>Connections</span>
            </Link>
          </div>
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8 space-y-6">
        <ErrorBoundary
          title="Google Sheets Studio encountered an error"
          description="Your spreadsheets and pending changes are safe. Try reloading this workbench."
          onReset={() => void loadSpreadsheetsList()}
        >
        {/* Header & Permission Diagnostics */}
        <section className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 border-b border-border pb-5">
          <div className="space-y-1">
            <h1 className="text-[24px] sm:text-[28px] font-bold tracking-[-0.025em] text-ink">
              Google Sheets Studio
            </h1>
            <p className="text-[14px] text-ink-secondary leading-relaxed max-w-2xl">
              Inspect spreadsheets, clean &amp; standardize formats, detect duplicates and missing values, add calculations, summarize, and compare tabs — with full diff previews before anything is written.
            </p>
          </div>

          {capabilities && (
            <div className="flex flex-wrap items-center gap-3 text-[12px] font-mono tabular-nums shrink-0">
              <span
                className={cn(
                  'inline-flex items-center gap-1.5 font-sans font-semibold',
                  capabilities.canRead ? 'text-sage' : 'text-danger'
                )}
              >
                {capabilities.canRead ? (
                  <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <AlertCircle className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                Read {capabilities.canRead ? 'ready' : 'locked'}
              </span>
              <span className="text-border-strong">·</span>
              <span
                className={cn(
                  'inline-flex items-center gap-1.5 font-sans font-semibold',
                  capabilities.canWrite ? 'text-sage' : 'text-accent'
                )}
              >
                {capabilities.canWrite ? (
                  <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                Write {capabilities.canWrite ? 'ready' : 'read-only'}
              </span>
            </div>
          )}
        </section>

        {capabilities && !capabilities.canRead && (
          <Surface tone="paper" padding="md" className="border-accent/40 space-y-3">
            <div className="flex items-start gap-3">
              <AlertCircle
                className="h-5 w-5 text-accent shrink-0 mt-0.5"
                aria-hidden="true"
              />
              <div className="space-y-1">
                <h2 className="text-[15px] font-semibold text-ink">
                  Connect Google Sheets to continue
                </h2>
                <p className="text-[13px] text-ink-secondary">
                  Authorize Google Sheets read &amp; write permissions in your Connection Centre so FlowPilot can load your spreadsheets securely using OAuth.
                </p>
              </div>
            </div>
            <Link
              href="/connections"
              className="inline-flex min-h-[44px] sm:min-h-[38px] items-center justify-center rounded-lg bg-accent px-3.5 text-[13px] font-semibold tracking-[-0.01em] text-white whitespace-nowrap shrink-0 transition-colors hover:bg-accent-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-canvas"
            >
              Open Connection Centre
            </Link>
          </Surface>
        )}

        {banner && (
          <div
            role={banner.tone === 'error' ? 'alert' : 'status'}
            className={cn(
              'rounded-lg border px-4 py-3 text-[13px] flex items-start gap-2.5',
              banner.tone === 'error'
                ? 'border-[#F5C6CB] bg-[#FDF2F2] text-[#8E2A20]'
                : banner.tone === 'success'
                  ? 'border-sage-border bg-surface-sage text-sage'
                  : 'border-border bg-surface text-ink-secondary'
            )}
          >
            {banner.tone === 'error' ? (
              <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
            ) : banner.tone === 'success' ? (
              <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
            ) : (
              <Sparkles className="h-4 w-4 shrink-0 mt-0.5 text-accent" />
            )}
            <p className="font-medium leading-snug">{banner.text}</p>
          </div>
        )}

        {/* Spreadsheet & Worksheet Selector */}
        <Surface tone="paper" padding="md" className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-[15px] font-semibold text-ink">
              1. Select Spreadsheet &amp; Worksheet Tab
            </h2>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              leftIcon={
                <RefreshCw
                  className={cn('h-3.5 w-3.5', loadingList && 'animate-spin')}
                />
              }
              onClick={() => void loadSpreadsheetsList({ query: searchQuery })}
              disabled={loadingList}
            >
              Refresh list
            </Button>
          </div>

          {browseNotice && (
            <p className="text-[12px] text-accent">{browseNotice}</p>
          )}

          <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
            <div className="md:col-span-5 flex items-end gap-2">
              <Input
                label="Search Google Sheets"
                placeholder="Filter by spreadsheet title..."
                value={searchQuery}
                leadingIcon={<Search className="h-4 w-4" />}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    void loadSpreadsheetsList({ query: searchQuery });
                  }
                }}
              />
              <Button
                type="button"
                variant="outline"
                size="md"
                onClick={() => void loadSpreadsheetsList({ query: searchQuery })}
                disabled={loadingList}
              >
                Search
              </Button>
            </div>

            <div className="md:col-span-4">
              <Select
                label="Spreadsheet"
                placeholder={
                  loadingList
                    ? 'Loading spreadsheets...'
                    : spreadsheets.length === 0
                      ? 'No spreadsheets listed'
                      : 'Choose a spreadsheet...'
                }
                value={selectedSpreadsheetId}
                options={spreadsheets.map((s) => ({
                  value: s.id,
                  label: s.name,
                }))}
                onChange={(e) => {
                  const id = e.target.value;
                  setSelectedSpreadsheetId(id);
                  if (id) void loadWorksheet(id);
                }}
              />
            </div>

            <div className="md:col-span-3">
              <Select
                label="Worksheet tab"
                placeholder="Select tab..."
                disabled={!metadata || loadingSheet}
                value={selectedTab}
                options={(metadata?.sheets ?? []).map((sh) => ({
                  value: sh.title,
                  label: `${sh.title} (${sh.rowCount}×${sh.columnCount})`,
                }))}
                onChange={(e) => {
                  const nextTab = e.target.value;
                  setSelectedTab(nextTab);
                  if (selectedSpreadsheetId && nextTab) {
                    void loadWorksheet(selectedSpreadsheetId, nextTab, 2);
                  }
                }}
              />
            </div>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3 pt-1 border-t border-border/70">
            <div className="flex-1 flex items-end gap-2">
              <Input
                label="Or open directly by Spreadsheet URL / ID"
                placeholder="https://docs.google.com/spreadsheets/d/... or ID"
                value={manualIdInput}
                onChange={(e) => setManualIdInput(e.target.value)}
              />
              <Button
                type="button"
                variant="outline"
                size="md"
                disabled={!manualIdInput.trim() || loadingSheet}
                onClick={() => void loadWorksheet(manualIdInput.trim())}
              >
                Open
              </Button>
            </div>

            {nextPageToken && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  void loadSpreadsheetsList({
                    pageToken: nextPageToken,
                    query: searchQuery,
                    append: true,
                  })
                }
                disabled={loadingList}
              >
                Load more spreadsheets
              </Button>
            )}
          </div>

          {metadata && matrix && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] font-mono tabular-nums text-ink-muted pt-1">
              <span className="font-sans font-semibold text-ink">
                {metadata.title} → {matrix.sheetTab}
              </span>
              <span>{matrix.rows.length} rows loaded</span>
              <span>{matrix.headers.length} columns</span>
              <span>{matrix.formulaCellCount} formulas preserved</span>
              <span>{matrix.protectedCellCount} protected cells</span>
              {(() => {
                const safeUrl = sanitizeExternalHttpsUrl(metadata.spreadsheetUrl);
                return safeUrl ? (
                  <a
                    href={safeUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-sans font-semibold text-accent hover:underline"
                  >
                    Open in Google Sheets
                  </a>
                ) : null;
              })()}
            </div>
          )}
        </Surface>

        {/* Operations Workbench */}
        {matrix && (
          <div className="space-y-4">
            <div className="flex flex-wrap gap-2">
              {[
                { id: 'inspect' as const, label: 'Inspect & Read', Icon: Table2 },
                { id: 'edit_append' as const, label: 'Append / Edit Cells', Icon: Pencil },
                { id: 'clean_dedupe' as const, label: 'Duplicates, Missing & Clean', Icon: CopyCheck },
                { id: 'calc_summary' as const, label: 'Calculations & Summary', Icon: Calculator },
                { id: 'compare' as const, label: 'Compare Sheets', Icon: GitCompare },
              ].map(({ id, label, Icon }) => {
                const active = mode === id;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setMode(id)}
                    className={cn(
                      'inline-flex min-h-[42px] items-center gap-2 rounded-lg border px-3.5 text-[13px] font-semibold transition-colors cursor-pointer',
                      active
                        ? 'border-accent bg-surface-accent text-accent'
                        : 'border-border bg-surface text-ink-secondary hover:bg-surface-subtle hover:text-ink'
                    )}
                  >
                    <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>

            {/* Mode Controls */}
            {mode === 'inspect' && (
              <Surface tone="paper" padding="md" className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-[15px] font-semibold text-ink">
                      Worksheet Data (Paginated)
                    </h3>
                    <p className="text-[12px] text-ink-secondary">
                      Formulas are flagged with <code className="font-mono">fx</code> and never overwritten.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      loading={runningPreview}
                      onClick={() => void runPreview('identify_missing')}
                    >
                      Identify missing values
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={startRow <= 2 || loadingSheet}
                      leftIcon={<ChevronLeft className="h-3.5 w-3.5" />}
                      onClick={() =>
                        void loadWorksheet(
                          selectedSpreadsheetId,
                          selectedTab,
                          Math.max(2, startRow - 150)
                        )
                      }
                    >
                      Prev
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={!matrix.hasMore || loadingSheet}
                      rightIcon={<ChevronRight className="h-3.5 w-3.5" />}
                      onClick={() =>
                        matrix.nextStartRow &&
                        void loadWorksheet(
                          selectedSpreadsheetId,
                          selectedTab,
                          matrix.nextStartRow
                        )
                      }
                    >
                      Next
                    </Button>
                  </div>
                </div>

                {matrix.rows.length === 0 ? (
                  <EmptyState
                    icon={<FileSpreadsheet className="h-5 w-5" />}
                    title="No data rows in this range"
                    description="Switch worksheet tabs or append your first row below."
                  />
                ) : (
                  <div className="overflow-x-auto rounded-lg border border-border">
                    <table className="w-full text-left border-collapse text-[12px]">
                      <thead>
                        <tr className="bg-paper-muted/60 border-b border-border">
                          <th className="px-2.5 py-2 font-mono text-[11px] text-ink-muted w-12">
                            Row
                          </th>
                          {matrix.headers.map((h, cIdx) => (
                            <th
                              key={`${h}-${cIdx}`}
                              className="px-3 py-2 font-semibold text-ink whitespace-nowrap"
                            >
                              <span className="font-mono text-[10px] text-ink-muted mr-1">
                                {columnLetter(cIdx)}
                              </span>
                              {h}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border/70">
                        {matrix.rows.slice(0, 60).map((row, rIdx) => {
                          const rowNum = matrix.rowNumbers[rIdx] ?? rIdx + 2;
                          const fRow = matrix.formulaRows[rIdx] ?? [];
                          return (
                            <tr
                              key={rowNum}
                              className="hover:bg-surface-subtle/40 transition-colors"
                            >
                              <td className="px-2.5 py-1.5 font-mono text-[11px] tabular-nums text-ink-muted bg-paper-muted/25">
                                {rowNum}
                              </td>
                              {matrix.headers.map((_, cIdx) => {
                                const val = row[cIdx] ?? '';
                                const rawF = fRow[cIdx] ?? '';
                                const isF = rawF.trim().startsWith('=');
                                return (
                                  <td
                                    key={cIdx}
                                    title={isF ? `Formula: ${rawF}` : val}
                                    className="px-3 py-1.5 text-ink-secondary max-w-[220px] truncate"
                                  >
                                    {isF && (
                                      <span className="inline-block font-mono text-[10px] font-semibold text-accent mr-1">
                                        fx
                                      </span>
                                    )}
                                    {val || (
                                      <span className="text-ink-muted/50">—</span>
                                    )}
                                  </td>
                                );
                              })}
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </Surface>
            )}

            {mode === 'edit_append' && (
              <Surface tone="paper" padding="md" className="space-y-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant={editSubMode === 'append' ? 'primary' : 'outline'}
                    size="sm"
                    onClick={() => setEditSubMode('append')}
                  >
                    Append new row
                  </Button>
                  <Button
                    type="button"
                    variant={editSubMode === 'cells' ? 'primary' : 'outline'}
                    size="sm"
                    onClick={() => setEditSubMode('cells')}
                  >
                    Update selected cells (A1)
                  </Button>
                </div>

                {editSubMode === 'append' ? (
                  <div className="space-y-4">
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                      {matrix.headers.slice(0, 12).map((header, idx) => (
                        <Input
                          key={`${header}-${idx}`}
                          label={header}
                          placeholder={`Value for ${header}`}
                          value={appendFields[header] ?? ''}
                          onChange={(e) =>
                            setAppendFields((prev) => ({
                              ...prev,
                              [header]: e.target.value,
                            }))
                          }
                        />
                      ))}
                    </div>
                    <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
                      <div className="sm:w-72">
                        <Input
                          label="Duplicate check columns (optional)"
                          placeholder="e.g. Email, Invoice Number"
                          value={appendDedupeCols}
                          onChange={(e) => setAppendDedupeCols(e.target.value)}
                        />
                      </div>
                      <Button
                        type="button"
                        variant="primary"
                        size="md"
                        loading={runningPreview}
                        onClick={() =>
                          void runPreview('append_rows', {
                            newRows: [appendFields],
                            keyColumns: splitCsvInput(appendDedupeCols),
                          })
                        }
                      >
                        Preview Append Row
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-3">
                    <p className="text-[12px] text-ink-secondary">
                      Enter exact A1 cell coordinates (e.g. <code className="font-mono">B4</code>). Formula cells and protected ranges are automatically skipped in the preview.
                    </p>
                    {cellEdits.map((item, idx) => (
                      <div
                        key={idx}
                        className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 items-end"
                      >
                        <div className="sm:col-span-3">
                          <Input
                            label={idx === 0 ? 'Cell (A1)' : undefined}
                            placeholder="B2"
                            value={item.a1Notation}
                            onChange={(e) =>
                              setCellEdits((prev) =>
                                prev.map((row, i) =>
                                  i === idx
                                    ? { ...row, a1Notation: e.target.value }
                                    : row
                                )
                              )
                            }
                          />
                        </div>
                        <div className="sm:col-span-7">
                          <Input
                            label={idx === 0 ? 'New value' : undefined}
                            placeholder="Updated value"
                            value={item.newValue}
                            onChange={(e) =>
                              setCellEdits((prev) =>
                                prev.map((row, i) =>
                                  i === idx
                                    ? { ...row, newValue: e.target.value }
                                    : row
                                )
                              )
                            }
                          />
                        </div>
                        <div className="sm:col-span-2">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={cellEdits.length <= 1}
                            onClick={() =>
                              setCellEdits((prev) =>
                                prev.filter((_, i) => i !== idx)
                              )
                            }
                          >
                            Remove
                          </Button>
                        </div>
                      </div>
                    ))}
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        leftIcon={<Plus className="h-3.5 w-3.5" />}
                        onClick={() =>
                          setCellEdits((prev) => [
                            ...prev,
                            { a1Notation: '', newValue: '' },
                          ])
                        }
                      >
                        Add cell edit
                      </Button>
                      <Button
                        type="button"
                        variant="primary"
                        size="md"
                        loading={runningPreview}
                        onClick={() =>
                          void runPreview('update_cells', {
                            edits: cellEdits.filter((e) => e.a1Notation.trim()),
                          })
                        }
                      >
                        Preview Cell Updates
                      </Button>
                    </div>
                  </div>
                )}
              </Surface>
            )}

            {mode === 'clean_dedupe' && (
              <Surface tone="paper" padding="md" className="space-y-5">
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  <div className="space-y-3 rounded-lg border border-border p-3.5">
                    <h4 className="text-[13px] font-semibold text-ink">
                      Duplicates &amp; Missing Values
                    </h4>
                    <Input
                      label="Duplicate key columns"
                      placeholder="Leave blank for full-row match"
                      value={keyColumnsInput}
                      onChange={(e) => setKeyColumnsInput(e.target.value)}
                    />
                    <Input
                      label="Optional duplicate flag column"
                      placeholder="e.g. Duplicate Status"
                      value={flagDupColInput}
                      onChange={(e) => setFlagDupColInput(e.target.value)}
                    />
                    <Input
                      label="Required columns (missing scan)"
                      placeholder="All columns if blank"
                      value={requiredColsInput}
                      onChange={(e) => setRequiredColsInput(e.target.value)}
                    />
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        loading={runningPreview}
                        onClick={() =>
                          void runPreview('detect_duplicates', {
                            keyColumns: splitCsvInput(keyColumnsInput),
                            flagInColumnName: flagDupColInput.trim() || undefined,
                          })
                        }
                      >
                        Detect Duplicates
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        loading={runningPreview}
                        onClick={() =>
                          void runPreview('identify_missing', {
                            requiredColumns: splitCsvInput(requiredColsInput),
                          })
                        }
                      >
                        Missing Values
                      </Button>
                    </div>
                  </div>

                  <div className="space-y-3 rounded-lg border border-border p-3.5">
                    <h4 className="text-[13px] font-semibold text-ink">
                      Clean Inconsistent Data
                    </h4>
                    <p className="text-[12px] text-ink-secondary">
                      Trims stray spaces, collapses multi-spaces, and standardizes email casing &amp; booleans without modifying formulas.
                    </p>
                    <label className="flex items-center gap-2 text-[13px] cursor-pointer">
                      <TouchCheckbox
                        checked={normalizeEmails}
                        ariaLabel="Normalize email casing"
                        onChange={() => setNormalizeEmails((v) => !v)}
                      />
                      <span>Lowercase &amp; trim email columns</span>
                    </label>
                    <label className="flex items-center gap-2 text-[13px] cursor-pointer">
                      <TouchCheckbox
                        checked={normalizeBooleans}
                        ariaLabel="Normalize Yes/No booleans"
                        onChange={() => setNormalizeBooleans((v) => !v)}
                      />
                      <span>Standardize boolean columns (Yes / No)</span>
                    </label>
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      loading={runningPreview}
                      leftIcon={<Wand2 className="h-3.5 w-3.5" />}
                      onClick={() =>
                        void runPreview('clean_data', {
                          normalizeEmails,
                          normalizeBooleans,
                        })
                      }
                    >
                      Preview Data Cleaning
                    </Button>
                  </div>

                  <div className="space-y-3 rounded-lg border border-border p-3.5">
                    <h4 className="text-[13px] font-semibold text-ink">
                      Standardise Dates &amp; Numbers
                    </h4>
                    <Select
                      label="Date format"
                      value={dateFormat}
                      options={[
                        { value: 'YYYY-MM-DD', label: 'ISO (YYYY-MM-DD)' },
                        { value: 'MM/DD/YYYY', label: 'US (MM/DD/YYYY)' },
                        { value: 'DD/MM/YYYY', label: 'Day-first (DD/MM/YYYY)' },
                      ]}
                      onChange={(e) =>
                        setDateFormat(e.target.value as SheetsDateTargetFormat)
                      }
                    />
                    <Select
                      label="Number / currency format"
                      value={numberFormat}
                      options={[
                        { value: 'plain_decimal', label: 'Plain number (1250.5)' },
                        { value: 'fixed_2', label: '2 decimals (1250.50)' },
                        { value: 'currency_usd', label: 'USD ($1,250.50)' },
                        { value: 'currency_inr', label: 'INR (₹1,250.50)' },
                        { value: 'integer', label: 'Whole integer (1251)' },
                      ]}
                      onChange={(e) =>
                        setNumberFormat(
                          e.target.value as SheetsNumberTargetFormat
                        )
                      }
                    />
                    <label className="flex items-center gap-2 text-[12px] cursor-pointer">
                      <TouchCheckbox
                        checked={dayFirst}
                        ariaLabel="Parse ambiguous slash dates as day first"
                        onChange={() => setDayFirst((v) => !v)}
                      />
                      <span>Treat ambiguous DD/MM as day-first</span>
                    </label>
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      loading={runningPreview}
                      onClick={() =>
                        void runPreview('standardize_formats', {
                          dateFormat,
                          numberFormat,
                          dayFirst,
                        })
                      }
                    >
                      Preview Standardization
                    </Button>
                  </div>
                </div>
              </Surface>
            )}

            {mode === 'calc_summary' && (
              <Surface tone="paper" padding="md" className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="space-y-3 rounded-lg border border-border p-3.5">
                  <h4 className="text-[14px] font-semibold text-ink">
                    Generate Calculations
                  </h4>
                  <Select
                    label="Calculation mode"
                    value={calcMode}
                    options={[
                      {
                        value: 'summary_footer',
                        label: 'Totals & Average footer rows (SUM / AVERAGE)',
                      },
                      {
                        value: 'row_formula',
                        label: 'Row-level calculated column formula',
                      },
                    ]}
                    onChange={(e) =>
                      setCalcMode(
                        e.target.value as 'summary_footer' | 'row_formula'
                      )
                    }
                  />
                  {calcMode === 'summary_footer' ? (
                    <Input
                      label="Numeric columns (optional)"
                      placeholder="Auto-detect numeric columns if blank"
                      value={calcTargetCols}
                      onChange={(e) => setCalcTargetCols(e.target.value)}
                    />
                  ) : (
                    <>
                      <Input
                        label="Target column header"
                        value={rowFormulaColName}
                        onChange={(e) => setRowFormulaColName(e.target.value)}
                      />
                      <Input
                        label="Formula pattern ({row} is substituted)"
                        value={rowFormulaTemplate}
                        onChange={(e) => setRowFormulaTemplate(e.target.value)}
                      />
                    </>
                  )}
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    loading={runningPreview}
                    onClick={() =>
                      void runPreview('generate_calculations', {
                        calcMode,
                        targetColumns: splitCsvInput(calcTargetCols),
                        calcOperations: ['SUM', 'AVERAGE', 'MIN', 'MAX'],
                        rowFormulaColumnName: rowFormulaColName,
                        rowFormulaTemplate: rowFormulaTemplate,
                      })
                    }
                  >
                    Preview Calculation Formulas
                  </Button>
                </div>

                <div className="space-y-3 rounded-lg border border-border p-3.5">
                  <h4 className="text-[14px] font-semibold text-ink">
                    Create Summary Report
                  </h4>
                  <Input
                    label="Group breakdown by column (optional)"
                    placeholder="e.g. Category or Status"
                    value={groupByCol}
                    onChange={(e) => setGroupByCol(e.target.value)}
                  />
                  <Input
                    label="Optional new summary tab name"
                    placeholder={`${matrix.sheetTab} Summary`}
                    value={summaryTabName}
                    onChange={(e) => setSummaryTabName(e.target.value)}
                  />
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    loading={runningPreview}
                    onClick={() =>
                      void runPreview('create_summary', {
                        groupBy: groupByCol.trim() || undefined,
                        summaryTabName: summaryTabName.trim() || undefined,
                      })
                    }
                  >
                    Generate Summary &amp; Preview Tab
                  </Button>
                </div>
              </Surface>
            )}

            {mode === 'compare' && (
              <Surface tone="paper" padding="md" className="space-y-3">
                <h4 className="text-[14px] font-semibold text-ink">
                  Compare “{matrix.sheetTab}” with another Spreadsheet or Tab
                </h4>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  <Select
                    label="Second spreadsheet"
                    placeholder="Choose spreadsheet..."
                    value={compareSpreadsheetId}
                    options={spreadsheets.map((s) => ({
                      value: s.id,
                      label: s.name,
                    }))}
                    onChange={(e) => {
                      setCompareSpreadsheetId(e.target.value);
                      if (e.target.value) void loadCompareTabs(e.target.value);
                    }}
                  />
                  <Select
                    label="Second worksheet tab"
                    placeholder="Choose tab..."
                    disabled={!compareMeta}
                    value={compareSheetTab}
                    options={(compareMeta?.sheets ?? []).map((s) => ({
                      value: s.title,
                      label: s.title,
                    }))}
                    onChange={(e) => setCompareSheetTab(e.target.value)}
                  />
                  <Input
                    label="Match rows by key column(s)"
                    placeholder="e.g. ID or Email (uses first common col if blank)"
                    value={compareKeyCols}
                    onChange={(e) => setCompareKeyCols(e.target.value)}
                  />
                </div>
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  loading={runningPreview}
                  disabled={!compareSpreadsheetId}
                  onClick={() =>
                    void runPreview('compare_sheets', {
                      compareSpreadsheetId,
                      compareSheetTab: compareSheetTab || undefined,
                      keyColumns: splitCsvInput(compareKeyCols),
                    })
                  }
                >
                  Compare Worksheets
                </Button>
              </Surface>
            )}
          </div>
        )}

        {/* Interactive Diff Preview & Confirmation Gate */}
        {preview && (
          <Surface
            tone="paper"
            padding="md"
            className="border-accent/40 space-y-4"
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-border pb-3">
              <div className="space-y-0.5">
                <h2 className="text-[16px] font-semibold text-ink">
                  Preview Proposed Changes
                </h2>
                <p className="text-[13px] text-ink-secondary">{preview.summary}</p>
              </div>
              <div className="flex flex-wrap gap-3 font-mono text-[11px] tabular-nums text-ink-muted shrink-0">
                <span>{preview.readyChangeCount} ready</span>
                <span>{preview.skippedFormulaCount} formulas safe</span>
                <span>{preview.skippedProtectedCount} protected safe</span>
                <span>{preview.skippedDuplicateCount} duplicates skipped</span>
              </div>
            </div>

            {(() => {
              const plain = summarizeSheetsPreviewPlainEnglish(preview);
              return (
                <div className="rounded-lg border border-sage/35 bg-sage/5 px-3.5 py-3 space-y-1">
                  <p className="text-[13px] font-semibold text-ink">
                    In plain English: {plain.headline}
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

            {preview.duplicateReport && (
              <div className="rounded-lg border border-border p-3 space-y-2">
                <p className="text-[13px] font-semibold text-ink">
                  Duplicate Analysis ({preview.duplicateReport.duplicateRowCount} duplicate row(s) in {preview.duplicateReport.groups.length} group(s))
                </p>
                {preview.duplicateReport.groups.length === 0 ? (
                  <p className="text-[12px] text-sage">
                    No duplicate records matched those columns.
                  </p>
                ) : (
                  <div className="max-h-48 overflow-y-auto divide-y divide-border/70 text-[12px]">
                    {preview.duplicateReport.groups.map((grp) => (
                      <div
                        key={grp.groupId}
                        className="py-1.5 flex flex-wrap justify-between gap-2"
                      >
                        <span className="text-ink">{grp.keySummary}</span>
                        <span className="font-mono text-accent">
                          Rows: {grp.rowNumbers.join(', ')}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {preview.missingReport && (
              <div className="rounded-lg border border-border p-3 space-y-2">
                <p className="text-[13px] font-semibold text-ink">
                  Missing Values Report ({preview.missingReport.totalMissingCount} missing across {preview.missingReport.totalCellsChecked} cells)
                </p>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[12px]">
                  {preview.missingReport.byColumn.map((c) => (
                    <div
                      key={c.colIndex}
                      className="rounded border border-border/70 px-2.5 py-1.5"
                    >
                      <p className="font-medium text-ink truncate">
                        {c.columnHeader}
                      </p>
                      <p className="font-mono text-[11px] tabular-nums text-ink-muted">
                        {c.missingCount} / {c.totalCount} ({c.missingPct}%)
                      </p>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {preview.summaryReport && (
              <div className="rounded-lg border border-border p-3 space-y-3">
                <p className="text-[13px] font-semibold text-ink">
                  Summary Statistics ({preview.summaryReport.totalRows} rows)
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-[12px]">
                  {preview.summaryReport.columnStats.map((s) => (
                    <div
                      key={s.colIndex}
                      className="rounded border border-border/70 px-3 py-2 space-y-0.5"
                    >
                      <p className="font-semibold text-ink truncate">
                        {s.columnHeader}
                      </p>
                      <p className="font-mono text-[11px] tabular-nums text-ink-secondary">
                        Filled {s.nonEmptyCount} · Missing {s.missingCount} · Distinct{' '}
                        {s.distinctCount}
                      </p>
                      {s.sum !== undefined && (
                        <p className="font-mono text-[11px] tabular-nums text-sage">
                          Sum {s.sum} · Avg {s.average} · {s.min}..{s.max}
                        </p>
                      )}
                    </div>
                  ))}
                </div>
                {preview.summaryTabPreview && (
                  <label className="flex items-center gap-2 text-[13px] cursor-pointer">
                    <TouchCheckbox
                      checked={writeSummaryTabChecked}
                      ariaLabel="Write dedicated summary tab"
                      onChange={() => setWriteSummaryTabChecked((v) => !v)}
                    />
                    <span>
                      Also write this report into tab “{preview.summaryTabPreview.tabName}”
                    </span>
                  </label>
                )}
              </div>
            )}

            {preview.comparisonResult && (
              <div className="rounded-lg border border-border p-3 space-y-2.5 text-[12px]">
                <div className="flex flex-wrap gap-4 font-mono tabular-nums">
                  <span className="text-sage">
                    +{preview.comparisonResult.addedRows.length} Added Rows
                  </span>
                  <span className="text-danger">
                    -{preview.comparisonResult.removedRows.length} Removed Rows
                  </span>
                  <span className="text-accent">
                    {preview.comparisonResult.modifiedCells.length} Modified Cells
                  </span>
                  <span className="text-ink-muted">
                    {preview.comparisonResult.unchangedRowCount} Unchanged
                  </span>
                </div>
                {preview.comparisonResult.modifiedCells.length > 0 && (
                  <div className="max-h-48 overflow-y-auto divide-y divide-border/70 font-mono text-[11px]">
                    {preview.comparisonResult.modifiedCells.map((m, idx) => (
                      <div key={idx} className="py-1.5">
                        <span className="font-semibold text-ink">{m.key}</span> ·{' '}
                        {m.columnHeader}:{' '}
                        <span className="line-through text-ink-muted">
                          {m.leftValue || '(blank)'}
                        </span>{' '}
                        → <span className="text-ink">{m.rightValue || '(blank)'}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {preview.appendedRows.length > 0 && (
              <div className="rounded-lg border border-border divide-y divide-border/70">
                {preview.appendedRows.map((row) => (
                  <div
                    key={row.rowId}
                    className="px-3 py-2 flex items-center justify-between gap-2 text-[12px]"
                  >
                    <span className="font-mono truncate">
                      [{row.values.join(' | ')}]
                    </span>
                    <span
                      className={cn(
                        'font-semibold shrink-0',
                        row.duplicateStatus === 'unique'
                          ? 'text-sage'
                          : 'text-accent'
                      )}
                    >
                      {row.duplicateStatus === 'unique'
                        ? 'Ready to append'
                        : 'Duplicate skipped'}
                    </span>
                  </div>
                ))}
              </div>
            )}

            {preview.cellChanges.length > 0 && (
              <div className="rounded-lg border border-border overflow-hidden">
                <div className="max-h-72 overflow-y-auto divide-y divide-border/70">
                  {preview.cellChanges.map((ch) => {
                    const isSafe =
                      !ch.isFormula && !ch.isProtected && ch.actionKind !== 'noop';
                    return (
                      <div
                        key={ch.changeId}
                        className="px-3 py-2 flex items-start gap-2.5 text-[12px]"
                      >
                        {isSafe ? (
                          <TouchCheckbox
                            checked={selectedChangeIds[ch.changeId] !== false}
                            ariaLabel={`Toggle ${ch.a1Notation}`}
                            onChange={() =>
                              setSelectedChangeIds((prev) => ({
                                ...prev,
                                [ch.changeId]: prev[ch.changeId] === false,
                              }))
                            }
                          />
                        ) : (
                          <Lock
                            className="h-3.5 w-3.5 text-ink-muted mt-1 shrink-0"
                            aria-hidden="true"
                          />
                        )}
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <code className="font-mono font-semibold text-ink">
                              {ch.a1Notation}
                            </code>
                            <span className="text-ink-muted">
                              {ch.columnHeader}
                            </span>
                            {(ch.isFormula || ch.isProtected) && (
                              <span className="text-[11px] font-semibold text-accent">
                                {ch.isFormula
                                  ? 'Formula preserved'
                                  : 'Protected skipped'}
                              </span>
                            )}
                          </div>
                          <p className="font-mono text-[11px] break-all">
                            <span className="line-through text-ink-muted mr-1.5">
                              {ch.currentValue || '(blank)'}
                            </span>
                            →{' '}
                            <span className="font-semibold text-ink">
                              {ch.proposedValue}
                            </span>
                          </p>
                          <p className="text-[11px] text-ink-muted">{ch.reason}</p>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={applying}
                onClick={() => setPreview(null)}
              >
                Discard preview
              </Button>

              {hasWritablePreview && (
                <div className="flex items-center gap-2">
                  {!capabilities?.canWrite ? (
                    <Link
                      href="/connections"
                      className="inline-flex min-h-[44px] sm:min-h-[38px] items-center justify-center rounded-lg bg-accent px-3.5 text-[13px] font-semibold tracking-[-0.01em] text-white whitespace-nowrap shrink-0 transition-colors hover:bg-accent-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-canvas"
                    >
                      Authorize Sheets Write Access
                    </Link>
                  ) : (
                    <Button
                      type="button"
                      variant="primary"
                      size="md"
                      loading={applying}
                      leftIcon={<Check className="h-4 w-4" />}
                      onClick={() => void handleApplyPreview()}
                    >
                      Confirm &amp; Apply Changes
                    </Button>
                  )}
                </div>
              )}
            </div>
          </Surface>
        )}

        {/* Audit & Error Log Section */}
        <Surface tone="paper" padding="none" className="divide-y divide-border overflow-hidden">
          <div className="px-4 sm:px-5 py-3.5 bg-paper-muted/30 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <History className="h-4 w-4 text-ink-muted" aria-hidden="true" />
              <h2 className="text-[14px] font-semibold text-ink">
                Google Sheets Modification &amp; Error Log
              </h2>
            </div>
            <span className="font-mono text-[11px] tabular-nums text-ink-muted">
              {auditLogs.length} entries
            </span>
          </div>

          {auditLogs.length === 0 ? (
            <p className="px-4 sm:px-5 py-4 text-[13px] text-ink-muted">
              No Sheets previews, writes, or errors recorded yet.
            </p>
          ) : (
            auditLogs.slice(0, 15).map((log) => (
              <div key={log.id} className="px-4 sm:px-5 py-3 space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
                  <span className="font-semibold text-ink">
                    {log.spreadsheetTitle} ({log.sheetTab}) · {log.operationType}
                  </span>
                  <span
                    className={cn(
                      'font-semibold',
                      log.status === 'applied'
                        ? 'text-sage'
                        : log.status === 'failed'
                          ? 'text-danger'
                          : 'text-ink-muted'
                    )}
                  >
                    {log.status.toUpperCase()}
                  </span>
                </div>
                <p className="text-[12px] text-ink-secondary">{log.summary}</p>
                {log.errorDetail && (
                  <p className="text-[12px] text-danger">Error: {log.errorDetail}</p>
                )}
                <p className="font-mono text-[11px] tabular-nums text-ink-muted">
                  {formatExecutionDateTime(log.createdAtMs)} · {log.cellsModified} cells updated ·{' '}
                  {log.rowsAppended} rows appended · {log.skippedFormulas} formulas preserved
                </p>
              </div>
            ))
          )}
        </Surface>
        </ErrorBoundary>
      </main>
    </div>
  );
}
