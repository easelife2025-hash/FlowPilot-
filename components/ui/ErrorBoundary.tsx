'use client';

import * as React from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { formatUserFriendlyError } from '@/lib/ui/user-friendly-error';

export interface ErrorBoundaryProps {
  children: React.ReactNode;
  title?: string;
  description?: string;
  resetLabel?: string;
  onReset?: () => void;
  fallback?: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

export class ErrorBoundary extends React.Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = {
      hasError: false,
      errorMessage: '',
    };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: formatUserFriendlyError(
        error,
        'An unexpected display error occurred in this section.'
      ),
    };
  }

  componentDidCatch(error: Error): void {
    if (process.env.NODE_ENV !== 'production') {
      console.error('[ErrorBoundary]', error.name, error.message);
    }
  }

  private handleReset = (): void => {
    this.setState({ hasError: false, errorMessage: '' });
    if (this.props.onReset) {
      this.props.onReset();
    }
  };

  render(): React.ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    if (this.props.fallback) {
      return this.props.fallback;
    }

    const title = this.props.title ?? 'This section could not be displayed';
    const description =
      this.props.description ??
      'Your saved workflows, history, and Google connections are unaffected. Try reloading this panel.';
    const resetLabel = this.props.resetLabel ?? 'Try again';

    return (
      <div
        role="alert"
        className="rounded-2xl border border-[#F5C6CB] bg-[#FDF2F2] p-5 sm:p-6 text-[#8E2A20] space-y-3"
      >
        <div className="flex items-start gap-3">
          <AlertTriangle
            className="h-5 w-5 shrink-0 mt-0.5 text-[#B42318]"
            aria-hidden="true"
          />
          <div className="space-y-1 min-w-0">
            <h2 className="text-[15px] font-semibold text-[#7A271A]">
              {title}
            </h2>
            <p className="text-[13px] text-[#8E2A20] leading-relaxed">
              {description}
            </p>
            {this.state.errorMessage && (
              <p className="text-[12px] text-[#8E2A20]/85 break-words pt-0.5">
                Details: {this.state.errorMessage}
              </p>
            )}
          </div>
        </div>
        <div className="pt-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            leftIcon={<RefreshCw className="h-3.5 w-3.5" />}
            onClick={this.handleReset}
          >
            {resetLabel}
          </Button>
        </div>
      </div>
    );
  }
}
