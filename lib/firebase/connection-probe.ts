export function isFirestoreOfflineError(error: unknown): boolean {
  if (!error) return false;
  const code =
    typeof error === 'object' &&
    'code' in error &&
    typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : '';
  const message = error instanceof Error ? error.message : String(error);
  return (
    code === 'unavailable' ||
    message.includes('the client is offline') ||
    message.includes('Could not reach Cloud Firestore backend')
  );
}

export function isClientOfflineConfigError(error: unknown): boolean {
  if (!error) return false;
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('the client is offline');
}

export function isFirestoreQuotaError(error: unknown): boolean {
  if (!error) return false;
  const code =
    typeof error === 'object' &&
    'code' in error &&
    typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : '';
  const message = error instanceof Error ? error.message : String(error);
  return (
    code === 'resource-exhausted' ||
    code === '8' ||
    /RESOURCE_EXHAUSTED/i.test(message) ||
    /Quota exceeded/i.test(message)
  );
}

export interface FirestoreConnectionProbeOptions {
  probe: () => Promise<unknown>;
  isOnline?: () => boolean;
  delay?: (ms: number) => Promise<void>;
  retryDelaysMs?: number[];
  onOfflineConfigError?: (error: unknown) => void;
  onTransientUnavailable?: (error: unknown) => void;
  onScheduleOnlineRetry?: () => void;
}

export async function runFirestoreConnectionProbe(
  options: FirestoreConnectionProbeOptions
): Promise<boolean> {
  const isOnline = options.isOnline ?? (() => true);
  const delay =
    options.delay ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const retryDelaysMs = options.retryDelaysMs ?? [600, 1400];

  if (!isOnline()) {
    options.onScheduleOnlineRetry?.();
    return false;
  }

  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
    try {
      await options.probe();
      return true;
    } catch (error) {
      if (!isFirestoreOfflineError(error)) {
        return true;
      }

      if (!isOnline()) {
        options.onScheduleOnlineRetry?.();
        return false;
      }

      if (attempt < retryDelaysMs.length) {
        await delay(retryDelaysMs[attempt]);
        if (!isOnline()) {
          options.onScheduleOnlineRetry?.();
          return false;
        }
        continue;
      }

      if (isClientOfflineConfigError(error)) {
        options.onOfflineConfigError?.(error);
      } else {
        options.onTransientUnavailable?.(error);
      }
      options.onScheduleOnlineRetry?.();
      return false;
    }
  }

  return false;
}
