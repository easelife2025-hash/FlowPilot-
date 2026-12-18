'use client';

import * as React from 'react';

const emptySubscribe = () => () => {};

/**
 * Returns false during server-side rendering and during initial client hydration,
 * then switches to true on the client.
 *
 * Uses `useSyncExternalStore` so that:
 * 1. Server snapshot is always false.
 * 2. Initial client snapshot during hydration is always false (matching SSR).
 * 3. Client snapshot after hydration is true.
 * 4. Zero `react-hooks/set-state-in-effect` warnings or cascading render glitches.
 */
export function useHydrated(): boolean {
  return React.useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false
  );
}
