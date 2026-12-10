'use client';

import * as React from 'react';
import { FolderTree, HelpCircle, Plus, ShieldCheck, Sparkles, Trash2 } from 'lucide-react';
import { Input } from '@/components/ui/Input';
import { Button } from '@/components/ui/Button';
import type { AllowedActionId } from '@/lib/automations/workflow-catalogue';
import {
  parseDriveOrganizationRules,
  serializeDriveOrganizationRule,
  type DriveOrganizationRule,
} from '@/lib/engine/drive-types';

type ConfigMap = Record<string, string | number | boolean | string[]>;

const FILE_CATEGORY_OPTIONS: { value: string; label: string }[] = [
  { value: 'all', label: 'Any file type' },
  { value: 'pdf', label: 'PDF documents (.pdf)' },
  { value: 'document', label: 'Docs & Word files' },
  { value: 'spreadsheet', label: 'Spreadsheets & CSV' },
  { value: 'presentation', label: 'Presentations & Slides' },
  { value: 'image', label: 'Images & scans' },
  { value: 'archive', label: 'Archives (.zip, .tar)' },
  { value: 'text', label: 'Plain text / Markdown / JSON' },
];

function parseClassificationPairs(raw: unknown): Array<{
  category: string;
  folder: string;
}> {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  return raw
    .split(/[;\n|]/)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const m = entry.match(/^([^=:>-]+?)\s*(?:=|=>|->|:)\s*(.+)$/);
      return {
        category: (m ? m[1] : entry).trim().toLowerCase(),
        folder: (m ? m[2] : '').trim(),
      };
    })
    .filter((p) => p.category.length > 0);
}

function serializeClassificationPairs(
  pairs: Array<{ category: string; folder: string }>
): string {
  return pairs
    .filter((p) => p.category.trim() && p.folder.trim())
    .map((p) => `${p.category.trim().toLowerCase()}=${p.folder.trim()}`)
    .join('; ');
}

export function DriveOrganizationRulesEditor({
  actionType,
  config,
  onChangeConfig,
}: {
  actionType: AllowedActionId;
  config: ConfigMap;
  onChangeConfig: (nextConfig: ConfigMap) => void;
}) {
  const parsedRules = React.useMemo(
    () => parseDriveOrganizationRules(config.organizationRules),
    [config.organizationRules]
  );
  const classificationPairs = React.useMemo(
    () => parseClassificationPairs(config.classificationFolders),
    [config.classificationFolders]
  );

  const [newCategory, setNewCategory] = React.useState('all');
  const [newExtensions, setNewExtensions] = React.useState('');
  const [newNameKeywords, setNewNameKeywords] = React.useState('');
  const [newContentKeywords, setNewContentKeywords] = React.useState('');
  const [newTargetFolder, setNewTargetFolder] = React.useState('');
  const [newNamingPattern, setNewNamingPattern] = React.useState('');
  const [newDocCategory, setNewDocCategory] = React.useState('');
  const [newDocFolder, setNewDocFolder] = React.useState('');

  const setField = (
    key: string,
    val: string | number | boolean | string[] | undefined
  ) => {
    const next: ConfigMap = { ...config };
    if (
      val === undefined ||
      (typeof val === 'string' && val.trim() === '') ||
      (typeof val === 'number' && !Number.isFinite(val)) ||
      (Array.isArray(val) && val.length === 0)
    ) {
      delete next[key];
    } else {
      next[key] = val;
    }
    onChangeConfig(next);
  };

  const handleAddRule = () => {
    const targetFolder = newTargetFolder.trim();
    if (!targetFolder && !newNamingPattern.trim()) return;

    const rule: DriveOrganizationRule = {
      id: `rule_${parsedRules.length + 1}`,
      fileTypes:
        newCategory !== 'all' ? [newCategory] : undefined,
      extensions: newExtensions
        .split(',')
        .map((s) => s.trim().replace(/^\./, '').toLowerCase())
        .filter(Boolean),
      nameKeywords: newNameKeywords
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      contentKeywords: newContentKeywords
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      targetFolder,
      namingPattern: newNamingPattern.trim() || undefined,
    };

    const serialized = serializeDriveOrganizationRule(rule);
    const existing = Array.isArray(config.organizationRules)
      ? config.organizationRules.map(String).filter(Boolean)
      : parsedRules.map(serializeDriveOrganizationRule);

    setField('organizationRules', [...existing, serialized].slice(0, 12));
    setNewCategory('all');
    setNewExtensions('');
    setNewNameKeywords('');
    setNewContentKeywords('');
    setNewTargetFolder('');
    setNewNamingPattern('');
  };

  const handleRemoveRule = (indexToRemove: number) => {
    const existing = Array.isArray(config.organizationRules)
      ? config.organizationRules.map(String).filter(Boolean)
      : parsedRules.map(serializeDriveOrganizationRule);
    const remaining = existing.filter((_, idx) => idx !== indexToRemove);
    setField('organizationRules', remaining);
  };

  const updateClassificationPairs = (
    nextPairs: Array<{ category: string; folder: string }>
  ) => {
    const next: ConfigMap = { ...config };
    const serialized = serializeClassificationPairs(nextPairs);
    if (serialized) {
      next.classificationFolders = serialized;
      next.categories = nextPairs
        .map((p) => p.category.trim().toLowerCase())
        .filter(Boolean)
        .join(', ');
    } else {
      delete next.classificationFolders;
    }
    onChangeConfig(next);
  };

  const handleAddClassificationPair = () => {
    const cat = newDocCategory.trim().toLowerCase();
    const folder = newDocFolder.trim();
    if (!cat || !folder) return;
    const withoutExisting = classificationPairs.filter(
      (p) => p.category !== cat
    );
    updateClassificationPairs([...withoutExisting, { category: cat, folder }]);
    setNewDocCategory('');
    setNewDocFolder('');
  };

  const showClassificationEditor =
    actionType === 'drive_classify_documents' ||
    (actionType === 'drive_organize_or_rename_file' &&
      (Boolean(config.classificationFolders) || Boolean(config.categories)));

  const showRulesBuilder =
    actionType === 'drive_organize_or_rename_file' ||
    actionType === 'drive_save_attachment';

  const showFolderTargeting =
    actionType === 'drive_organize_or_rename_file' ||
    actionType === 'drive_classify_documents' ||
    actionType === 'drive_save_attachment' ||
    actionType === 'drive_search_files' ||
    actionType === 'drive_detect_duplicates' ||
    actionType === 'drive_identify_old_files';

  const showNamingControls =
    actionType === 'drive_organize_or_rename_file' ||
    actionType === 'drive_suggest_filenames' ||
    actionType === 'drive_save_attachment';

  const showSearchFilters =
    actionType === 'drive_search_files' ||
    actionType === 'drive_read_and_analyze_files' ||
    actionType === 'drive_classify_documents' ||
    actionType === 'drive_suggest_filenames' ||
    actionType === 'drive_organize_or_rename_file' ||
    actionType === 'drive_detect_duplicates' ||
    actionType === 'drive_identify_old_files';

  const folderValue =
    actionType === 'drive_save_attachment'
      ? String(config.destinationFolder ?? config.targetFolder ?? config.folderPath ?? '')
      : String(config.targetFolder ?? config.destinationFolder ?? config.folderPath ?? '');

  const previewBeforeApply = config.previewBeforeApply !== false;
  const includeSharedDrives = config.includeSharedDrives !== false;
  const includeSubfolders = config.includeSubfolders !== false;
  const respectOwnership = config.respectOwnership !== false;
  const onlyOwnedByMe = config.onlyOwnedByMe === true;
  const suggestMeaningfulNames = config.suggestMeaningfulNames === true;
  const skipDuplicates = config.skipDuplicates !== false;
  const askWhenUncertain = config.askWhenUncertain !== false;
  const confidenceThreshold =
    typeof config.confidenceThreshold === 'number' &&
    Number.isFinite(config.confidenceThreshold)
      ? config.confidenceThreshold
      : 0.72;

  return (
    <div className="space-y-4">
      {showFolderTargeting && (
        <div className="space-y-3">
          {actionType === 'drive_save_attachment' && (
            <div className="rounded-xl border border-border bg-canvas/70 p-3.5 space-y-3">
              <div className="flex items-start gap-2">
                <Sparkles
                  className="h-4 w-4 text-accent shrink-0 mt-0.5"
                  aria-hidden="true"
                />
                <div>
                  <p className="text-[13px] font-semibold text-ink">
                    AI email-context folder routing &amp; attachment formats
                  </p>
                  <p className="text-[12px] text-ink-secondary">
                    Describe any personal, educational, project, or business filing rule. FlowPilot analyses the sender, subject, email content, and attachments to reuse or create matching Drive folders.
                  </p>
                </div>
              </div>

              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-ink-secondary">
                  Natural-language organisation instructions
                </span>
                <textarea
                  rows={2}
                  placeholder="e.g. When a project client sends PDFs or spreadsheets, file them into the Drive folder named after the sender. Route personal bills into Finance/Bills."
                  value={String(config.organizationInstructions ?? '')}
                  onChange={(e) =>
                    setField('organizationInstructions', e.target.value)
                  }
                  className="w-full rounded-lg border border-border-strong bg-surface px-3 py-2 text-[13px] text-ink placeholder:text-ink-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                />
              </label>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Input
                  label="Supported attachment formats (optional)"
                  hint="Blank = all formats (PDF, Excel, CSV, Word, images, archives)"
                  placeholder="e.g. pdf, spreadsheet, csv, docx, image"
                  value={String(
                    config.attachmentTypes ??
                      config.fileTypes ??
                      config.fileExtensions ??
                      ''
                  )}
                  onChange={(e) => setField('attachmentTypes', e.target.value)}
                />
                <Input
                  label="Default / parent Drive folder (optional)"
                  hint="Leave blank to place folders in My Drive root or match existing paths"
                  placeholder="e.g. Clients or Finance/Invoices"
                  value={folderValue}
                  onChange={(e) =>
                    setField('destinationFolder', e.target.value)
                  }
                />
                <Input
                  label="Fallback folder for unrelated attachments"
                  hint="Low-priority or unrelated files are safely filed here — never deleted"
                  placeholder="Other Attachments"
                  value={String(config.fallbackFolderName ?? '')}
                  onChange={(e) =>
                    setField('fallbackFolderName', e.target.value)
                  }
                />
                <Input
                  label="Custom rule for unrelated / low-priority files (optional)"
                  placeholder="e.g. File promotional flyers under Archive/Newsletters"
                  value={String(config.fallbackRule ?? '')}
                  onChange={(e) => setField('fallbackRule', e.target.value)}
                />
              </div>
            </div>
          )}

          {actionType !== 'drive_save_attachment' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Input
                label="Source folder (optional)"
                placeholder="e.g. Unsorted or Inbox Scans (blank = all folders)"
                value={String(config.sourceFolder ?? '')}
                onChange={(e) => setField('sourceFolder', e.target.value)}
              />
              {actionType === 'drive_organize_or_rename_file' && (
                <Input
                  label="Default target folder"
                  placeholder="e.g. Finance/Invoices or Clients/2026"
                  value={folderValue}
                  onChange={(e) => setField('targetFolder', e.target.value)}
                />
              )}
            </div>
          )}
        </div>
      )}

      {showSearchFilters && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {actionType === 'drive_search_files' && (
            <Input
              label="Drive search query (optional)"
              placeholder="e.g. fullText contains 'invoice' or mimeType='application/pdf'"
              value={String(config.searchQuery ?? '')}
              onChange={(e) => setField('searchQuery', e.target.value)}
            />
          )}
          <Input
            label="Filename keywords (comma-separated)"
            placeholder="e.g. invoice, receipt, contract"
            value={String(config.keywords ?? '')}
            onChange={(e) => setField('keywords', e.target.value)}
          />
          <Input
            label="File types or extensions"
            placeholder="e.g. pdf, spreadsheet, docx"
            value={String(config.fileTypes ?? config.fileExtensions ?? '')}
            onChange={(e) => setField('fileTypes', e.target.value)}
          />
          {actionType === 'drive_identify_old_files' && (
            <Input
              type="number"
              min={7}
              max={1825}
              label="Unused / inactive threshold (days)"
              placeholder="180"
              value={
                typeof config.inactiveDays === 'number'
                  ? String(config.inactiveDays)
                  : typeof config.modifiedBeforeDays === 'number'
                    ? String(config.modifiedBeforeDays)
                    : ''
              }
              onChange={(e) => {
                const parsed = Number.parseInt(e.target.value, 10);
                setField(
                  'inactiveDays',
                  e.target.value.trim() && Number.isFinite(parsed)
                    ? Math.max(7, Math.min(1825, parsed))
                    : undefined
                );
              }}
            />
          )}
          <Input
            type="number"
            min={5}
            max={250}
            label="Max files per run"
            placeholder="60"
            value={
              typeof config.maxFiles === 'number' ? String(config.maxFiles) : ''
            }
            onChange={(e) => {
              const parsed = Number.parseInt(e.target.value, 10);
              setField(
                'maxFiles',
                e.target.value.trim() && Number.isFinite(parsed)
                  ? Math.max(5, Math.min(250, parsed))
                  : undefined
              );
            }}
          />
        </div>
      )}

      {showNamingControls && (
        <Input
          label="Default naming pattern (optional)"
          hint="Supports placeholders: {date}, {name}, {type}, {sender}"
          placeholder="e.g. {date}_{name}"
          value={String(config.namingPattern ?? config.namingRule ?? '')}
          onChange={(e) => setField('namingPattern', e.target.value)}
        />
      )}

      {showClassificationEditor && (
        <div className="rounded-xl border border-border bg-canvas/70 p-3.5 space-y-3">
          <div className="flex items-start gap-2">
            <Sparkles
              className="h-4 w-4 text-accent shrink-0 mt-0.5"
              aria-hidden="true"
            />
            <div>
              <p className="text-[13px] font-semibold text-ink">
                AI document categories &amp; destination folders
              </p>
              <p className="text-[12px] text-ink-secondary">
                Gemini inspects each file and routes it to the matching Drive folder, asking you whenever confidence is below your threshold.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Input
              label="Categories to identify"
              placeholder="e.g. invoice, receipt, contract, report"
              value={String(config.categories ?? '')}
              onChange={(e) => setField('categories', e.target.value)}
            />
            <Input
              type="number"
              min={30}
              max={95}
              label="Minimum AI confidence (%)"
              hint="Documents below this threshold pause for your folder choice"
              value={String(Math.round(confidenceThreshold * 100))}
              onChange={(e) => {
                const pct = Number.parseInt(e.target.value, 10);
                if (Number.isFinite(pct)) {
                  const clamped = Math.max(30, Math.min(95, pct)) / 100;
                  setField('confidenceThreshold', Number(clamped.toFixed(2)));
                }
              }}
            />
          </div>

          {classificationPairs.length > 0 && (
            <div className="divide-y divide-border rounded-lg border border-border bg-surface overflow-hidden">
              {classificationPairs.map((pair, idx) => (
                <div
                  key={`${pair.category}-${idx}`}
                  className="px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-[12px]"
                >
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <span className="font-semibold capitalize text-ink">
                      {pair.category}
                    </span>
                    <span className="text-ink-muted" aria-hidden="true">
                      →
                    </span>
                    <input
                      type="text"
                      aria-label={`Destination folder for ${pair.category}`}
                      value={pair.folder}
                      onChange={(e) => {
                        const updated = classificationPairs.map((item, i) =>
                          i === idx ? { ...item, folder: e.target.value } : item
                        );
                        updateClassificationPairs(updated);
                      }}
                      className="min-h-[32px] rounded border border-border-strong bg-canvas px-2 text-[12px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      updateClassificationPairs(
                        classificationPairs.filter((_, i) => i !== idx)
                      )
                    }
                    aria-label={`Remove ${pair.category} folder mapping`}
                    className="inline-flex h-7 w-7 items-center justify-center rounded text-ink-muted hover:text-danger shrink-0"
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-[1fr_1fr_auto] gap-2 items-end">
            <Input
              label="Add category"
              placeholder="e.g. tax_return"
              value={newDocCategory}
              onChange={(e) => setNewDocCategory(e.target.value)}
            />
            <Input
              label="Destination Drive folder"
              placeholder="e.g. Finance/Tax Returns"
              value={newDocFolder}
              onChange={(e) => setNewDocFolder(e.target.value)}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              leftIcon={<Plus className="h-3.5 w-3.5" />}
              disabled={!newDocCategory.trim() || !newDocFolder.trim()}
              onClick={handleAddClassificationPair}
            >
              Add mapping
            </Button>
          </div>
        </div>
      )}

      {/* Custom User-Defined Organisation Rules */}
      {showRulesBuilder && (
        <div className="rounded-xl border border-border bg-canvas/70 p-3.5 space-y-3">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-start gap-2">
              <FolderTree
                className="h-4 w-4 text-accent shrink-0 mt-0.5"
                aria-hidden="true"
              />
              <div>
                <p className="text-[13px] font-semibold text-ink">
                  Custom organisation rules
                </p>
                <p className="text-[12px] text-ink-secondary">
                  Route matching files into folders and optionally rename them by file type, name, or document content.
                </p>
              </div>
            </div>
          </div>

          {parsedRules.length > 0 && (
            <ul className="space-y-2">
              {parsedRules.map((rule, idx) => (
                <li
                  key={`${rule.id}-${idx}`}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-[12px]"
                >
                  <div className="space-y-0.5 min-w-0">
                    <p className="font-semibold text-ink break-words">
                      {rule.targetFolder ? `Move to "${rule.targetFolder}"` : 'Rename rule'}
                      {rule.namingPattern ? ` · Rename: ${rule.namingPattern}` : ''}
                    </p>
                    <p className="text-ink-muted break-words">
                      {[
                        rule.fileTypes?.length ? `Types: ${rule.fileTypes.join(', ')}` : null,
                        rule.extensions?.length ? `Ext: .${rule.extensions.join(', .')}` : null,
                        rule.nameKeywords?.length ? `Name: ${rule.nameKeywords.join(', ')}` : null,
                        rule.contentKeywords?.length ? `Content: ${rule.contentKeywords.join(', ')}` : null,
                      ]
                        .filter(Boolean)
                        .join(' · ') || 'Matches all scanned files'}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleRemoveRule(idx)}
                    aria-label={`Remove organisation rule ${idx + 1}`}
                    className="inline-flex h-7 w-7 items-center justify-center rounded text-ink-muted hover:text-danger shrink-0"
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
          )}

          <div className="rounded-lg border border-border bg-surface p-3 space-y-2.5">
            <p className="text-[12px] font-semibold text-ink">
              Add organisation rule
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-ink-secondary">
                  File type
                </span>
                <select
                  value={newCategory}
                  onChange={(e) => setNewCategory(e.target.value)}
                  className="w-full min-h-[38px] rounded-lg border border-border-strong bg-canvas px-2.5 text-[13px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  {FILE_CATEGORY_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
              <Input
                label="Extensions (optional)"
                placeholder="e.g. pdf, docx"
                value={newExtensions}
                onChange={(e) => setNewExtensions(e.target.value)}
              />
              <Input
                label="Filename keywords"
                placeholder="e.g. invoice, receipt"
                value={newNameKeywords}
                onChange={(e) => setNewNameKeywords(e.target.value)}
              />
              <Input
                label="Document content keywords (optional)"
                placeholder="e.g. tax, total due"
                value={newContentKeywords}
                onChange={(e) => setNewContentKeywords(e.target.value)}
              />
              <Input
                label="Target Drive folder"
                placeholder="e.g. Finance/Invoices"
                value={newTargetFolder}
                onChange={(e) => setNewTargetFolder(e.target.value)}
              />
              <Input
                label="Rename pattern (optional)"
                placeholder="e.g. {date}_{name}"
                value={newNamingPattern}
                onChange={(e) => setNewNamingPattern(e.target.value)}
              />
            </div>
            <div className="flex justify-end">
              <Button
                type="button"
                variant="outline"
                size="sm"
                leftIcon={<Plus className="h-3.5 w-3.5" />}
                disabled={!newTargetFolder.trim() && !newNamingPattern.trim()}
                onClick={handleAddRule}
              >
                Add rule
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Safety, Shared Drives & Permission Guards */}
      <div className="rounded-xl border border-border bg-canvas/60 p-3.5 space-y-2">
        <div className="flex items-center gap-2 text-[12px] font-semibold text-ink-muted">
          <ShieldCheck className="h-3.5 w-3.5 text-sage" aria-hidden="true" />
          <span>Drive safety, Shared Drives &amp; permissions</span>
        </div>

        <div className="flex flex-wrap gap-x-5 gap-y-2 text-[13px] text-ink">
          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={includeSharedDrives}
              onChange={(e) =>
                setField('includeSharedDrives', e.target.checked)
              }
              className="h-4 w-4 rounded border-border-strong accent-accent"
            />
            <span>Include Shared Drives</span>
          </label>

          {actionType === 'drive_search_files' && (
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={includeSubfolders}
                onChange={(e) =>
                  setField('includeSubfolders', e.target.checked)
                }
                className="h-4 w-4 rounded border-border-strong accent-accent"
              />
              <span>Include subfolders</span>
            </label>
          )}

          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={respectOwnership}
              onChange={(e) => setField('respectOwnership', e.target.checked)}
              className="h-4 w-4 rounded border-border-strong accent-accent"
            />
            <span>Respect file ownership &amp; permissions</span>
          </label>

          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={onlyOwnedByMe}
              onChange={(e) =>
                setField('onlyOwnedByMe', e.target.checked ? true : undefined)
              }
              className="h-4 w-4 rounded border-border-strong accent-accent"
            />
            <span>Only files owned by me</span>
          </label>

          {actionType === 'drive_organize_or_rename_file' && (
            <>
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={previewBeforeApply}
                  onChange={(e) =>
                    setField('previewBeforeApply', e.target.checked)
                  }
                  className="h-4 w-4 rounded border-border-strong accent-accent"
                />
                <span>Show itemized preview before moving or renaming</span>
              </label>

              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={suggestMeaningfulNames}
                  onChange={(e) =>
                    setField(
                      'suggestMeaningfulNames',
                      e.target.checked ? true : undefined
                    )
                  }
                  className="h-4 w-4 rounded border-border-strong accent-accent"
                />
                <span className="inline-flex items-center gap-1">
                  <Sparkles className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
                  Suggest meaningful filenames automatically
                </span>
              </label>
            </>
          )}

          {(actionType === 'drive_save_attachment' ||
            actionType === 'drive_organize_or_rename_file' ||
            actionType === 'drive_classify_documents') && (
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={skipDuplicates}
                onChange={(e) => setField('skipDuplicates', e.target.checked)}
                className="h-4 w-4 rounded border-border-strong accent-accent"
              />
              <span>Skip duplicates (persistent ledger &amp; SHA-256 — never delete)</span>
            </label>
          )}

          {actionType === 'drive_save_attachment' && (
            <>
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={config.aiContextRouting !== false}
                  onChange={(e) =>
                    setField('aiContextRouting', e.target.checked)
                  }
                  className="h-4 w-4 rounded border-border-strong accent-accent"
                />
                <span className="inline-flex items-center gap-1">
                  <Sparkles className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
                  Analyse full email context with AI
                </span>
              </label>

              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={config.reprocessHandled === true}
                  onChange={(e) =>
                    setField(
                      'reprocessHandled',
                      e.target.checked ? true : undefined
                    )
                  }
                  className="h-4 w-4 rounded border-border-strong accent-accent"
                />
                <span>Allow reprocessing already-filed attachments on manual run</span>
              </label>
            </>
          )}

          {(actionType === 'drive_classify_documents' ||
            actionType === 'drive_organize_or_rename_file') && (
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={askWhenUncertain}
                onChange={(e) => setField('askWhenUncertain', e.target.checked)}
                className="h-4 w-4 rounded border-border-strong accent-accent"
              />
              <span className="inline-flex items-center gap-1">
                <HelpCircle className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
                Ask me if classification is uncertain
              </span>
            </label>
          )}
        </div>

        <p className="text-[11px] text-ink-muted">
          FlowPilot never permanently deletes Google Drive files or unrelated attachments. Already-filed email attachments are remembered persistently so background runs never duplicate uploads or folders.
        </p>
      </div>
    </div>
  );
}
