'use client';

import * as React from 'react';
import { CheckCircle2, Search, X } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { Textarea } from '@/components/ui/Textarea';
import { Switch } from '@/components/ui/Switch';
import { Surface } from '@/components/ui/Surface';
import { SegmentedControl } from '@/components/ui/SegmentedControl';

interface FormErrors {
  ruleName?: string;
  senderFilter?: string;
  notes?: string;
}

export function FormsSection() {
  const [ruleName, setRuleName] = React.useState('Archive vendor invoices');
  const [sourceApp, setSourceApp] = React.useState('gmail');
  const [cadence, setCadence] = React.useState<'instant' | 'hourly' | 'daily'>(
    'instant'
  );
  const [senderFilter, setSenderFilter] = React.useState('');
  const [notes, setNotes] = React.useState(
    'Move PDF attachments larger than 20 KB into Q4 Receipts.'
  );
  const [requireConfirm, setRequireConfirm] = React.useState(true);
  const [errors, setErrors] = React.useState<FormErrors>({});
  const [submittedSummary, setSubmittedSummary] = React.useState<string | null>(
    null
  );

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const nextErrors: FormErrors = {};

    if (!ruleName.trim() || ruleName.trim().length < 3) {
      nextErrors.ruleName = 'Enter a descriptive rule name (at least 3 characters).';
    }

    if (senderFilter.trim() && !senderFilter.includes('@')) {
      nextErrors.senderFilter = 'Filter must be a valid domain or email pattern containing @.';
    }

    if (notes.trim().length > 180) {
      nextErrors.notes = 'Keep workflow notes under 180 characters.';
    }

    setErrors(nextErrors);

    if (Object.keys(nextErrors).length === 0) {
      setSubmittedSummary(
        `Validated "${ruleName.trim()}" (${sourceApp.toUpperCase()} · ${cadence})`
      );
    } else {
      setSubmittedSummary(null);
    }
  };

  const handleReset = () => {
    setRuleName('');
    setSenderFilter('');
    setNotes('');
    setErrors({});
    setSubmittedSummary(null);
  };

  return (
    <div className="space-y-8">
      {/* Header */}
      <section className="space-y-2 border-b border-border pb-6">
        <h2 className="text-[24px] sm:text-[28px] font-bold tracking-[-0.025em] text-ink">
          Forms & Input System
        </h2>
        <p className="max-w-2xl text-[15px] text-ink-secondary leading-relaxed">
          Consistent 44px touch heights, explicit label associations, accessible
          error announcements, and clean validation feedback.
        </p>
      </section>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Interactive Form */}
        <Surface tone="paper" padding="lg" className="lg:col-span-7">
          <form onSubmit={handleSubmit} noValidate className="space-y-5">
            <Input
              label="Automation Rule Name"
              required
              value={ruleName}
              onChange={(e) => {
                setRuleName(e.target.value);
                if (errors.ruleName) {
                  setErrors((prev) => ({ ...prev, ruleName: undefined }));
                }
              }}
              placeholder="e.g. Route VIP threads to Drive"
              hint="Short, human-readable title shown in mobile list rows."
              error={errors.ruleName}
            />

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <Select
                label="Workspace Trigger Source"
                required
                value={sourceApp}
                onChange={(e) => setSourceApp(e.target.value)}
                options={[
                  { value: 'gmail', label: 'Gmail Inbox' },
                  { value: 'calendar', label: 'Google Calendar' },
                  { value: 'drive', label: 'Google Drive' },
                  { value: 'sheets', label: 'Google Sheets' },
                ]}
              />

              <div className="space-y-1.5">
                <span className="block text-[13px] font-semibold text-ink">
                  Execution Cadence
                </span>
                <SegmentedControl
                  ariaLabel="Execution cadence"
                  value={cadence}
                  onChange={setCadence}
                  className="w-full"
                  options={[
                    { value: 'instant', label: 'Instant' },
                    { value: 'hourly', label: 'Hourly' },
                    { value: 'daily', label: 'Daily' },
                  ]}
                />
              </div>
            </div>

            <Input
              label="Optional Sender Pattern"
              value={senderFilter}
              onChange={(e) => {
                setSenderFilter(e.target.value);
                if (errors.senderFilter) {
                  setErrors((prev) => ({ ...prev, senderFilter: undefined }));
                }
              }}
              placeholder="billing@vendor.com"
              hint="Try submitting text without @ to inspect inline error styling."
              error={errors.senderFilter}
              leadingIcon={<Search className="h-4 w-4" />}
              trailingAction={
                senderFilter ? (
                  <button
                    type="button"
                    onClick={() => setSenderFilter('')}
                    aria-label="Clear sender filter"
                    className="flex h-8 w-8 items-center justify-center rounded-md text-ink-muted hover:bg-surface-subtle hover:text-ink transition-colors"
                  >
                    <X className="h-4 w-4" aria-hidden="true" />
                  </button>
                ) : null
              }
            />

            <Textarea
              label="Action Notes"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              maxChars={180}
              currentLength={notes.length}
              placeholder="Describe how files or messages should be routed..."
              error={errors.notes}
            />

            <div className="border-t border-border pt-4">
              <Switch
                label="Confirm before executing on mobile"
                description="Require a single-tap review prompt before modifying external files"
                checked={requireConfirm}
                onCheckedChange={setRequireConfirm}
                tone="sage"
              />
            </div>

            {submittedSummary && (
              <Surface tone="sage" padding="sm" role="status">
                <div className="flex items-start gap-2.5 text-sage">
                  <CheckCircle2
                    className="h-4 w-4 shrink-0 mt-0.5"
                    aria-hidden="true"
                  />
                  <p className="text-[13px] font-semibold leading-snug">
                    {submittedSummary}
                  </p>
                </div>
              </Surface>
            )}

            <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-3 pt-2">
              <Button
                type="button"
                variant="outline"
                size="md"
                onClick={handleReset}
                className="w-full sm:w-auto"
              >
                Clear Fields
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="md"
                className="w-full sm:w-auto"
              >
                Validate Foundation Form
              </Button>
            </div>
          </form>
        </Surface>

        {/* Form Guidelines Reference */}
        <Surface tone="subtle" padding="lg" className="lg:col-span-5 space-y-4">
          <h3 className="text-[16px] font-semibold text-ink">
            Form Architecture Rules
          </h3>
          <ul className="space-y-3 text-[14px] text-ink-secondary leading-relaxed">
            <li className="border-b border-border pb-3">
              <span className="font-semibold text-ink block">
                16px / 15px Input Prevention of iOS Zoom
              </span>
              Inputs use at least 15px font size and 44px minimum height so
              mobile browsers remain crisp and comfortable to tap.
            </li>
            <li className="border-b border-border pb-3">
              <span className="font-semibold text-ink block">
                Color + Icon Error Signaling
              </span>
              Validation errors pair crimson borders with an alert icon and
              explicit `role=&quot;alert&quot;` message—never color alone.
            </li>
            <li>
              <span className="font-semibold text-ink block">
                Full-Width Mobile Action Stacking
              </span>
              Form footer buttons stack full-width on narrow screens with the
              primary action positioned at thumb level.
            </li>
          </ul>
        </Surface>
      </div>
    </div>
  );
}
