'use client';

import * as React from 'react';
import { AlertCircle } from 'lucide-react';
import { cn } from '@/lib/utils';

export interface TextareaProps
  extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  label?: string;
  hint?: string;
  error?: string;
  maxChars?: number;
  currentLength?: number;
}

export const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(
  (
    {
      id,
      label,
      hint,
      error,
      maxChars,
      currentLength,
      className,
      required,
      disabled,
      rows = 3,
      ...props
    },
    ref
  ) => {
    const generatedId = React.useId();
    const textareaId = id ?? generatedId;
    const hintId = hint ? `${textareaId}-hint` : undefined;
    const errorId = error ? `${textareaId}-error` : undefined;
    const describedBy =
      [errorId, hintId].filter(Boolean).join(' ') || undefined;

    return (
      <div className="w-full space-y-1.5">
        {(label || typeof maxChars === 'number') && (
          <div className="flex items-center justify-between gap-2">
            {label && (
              <label
                htmlFor={textareaId}
                className="text-[13px] font-semibold text-ink"
              >
                {label}
                {required && (
                  <span className="ml-1 text-accent" aria-hidden="true">
                    *
                  </span>
                )}
              </label>
            )}
            {typeof maxChars === 'number' && typeof currentLength === 'number' && (
              <span className="font-mono text-xs tabular-nums text-ink-muted">
                {currentLength}/{maxChars}
              </span>
            )}
          </div>
        )}

        <textarea
          ref={ref}
          id={textareaId}
          rows={rows}
          maxLength={maxChars}
          required={required}
          disabled={disabled}
          aria-invalid={Boolean(error) || undefined}
          aria-describedby={describedBy}
          className={cn(
            'w-full rounded-lg bg-surface px-3.5 py-2.5 text-[15px] leading-relaxed text-ink placeholder:text-ink-muted/75',
            'border transition-colors duration-150 resize-y min-h-[96px]',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1 focus-visible:ring-offset-canvas',
            'disabled:cursor-not-allowed disabled:bg-surface-subtle disabled:text-ink-muted',
            error
              ? 'border-danger focus-visible:ring-danger'
              : 'border-border-strong hover:border-ink-muted focus:border-accent',
            className
          )}
          {...props}
        />

        {error ? (
          <p
            id={errorId}
            role="alert"
            className="flex items-center gap-1.5 text-[13px] font-medium text-danger"
          >
            <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </p>
        ) : (
          hint && (
            <p id={hintId} className="text-[13px] text-ink-muted">
              {hint}
            </p>
          )
        )}
      </div>
    );
  }
);

Textarea.displayName = 'Textarea';
