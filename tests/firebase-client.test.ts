import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isClientOfflineConfigError,
  isFirestoreOfflineError,
  runFirestoreConnectionProbe,
} from '@/lib/firebase/connection-probe';

test('isFirestoreOfflineError distinguishes offline/unavailable errors from other Firestore errors', () => {
  assert.equal(
    isFirestoreOfflineError(
      Object.assign(new Error('The operation could not be completed'), {
        code: 'unavailable',
      })
    ),
    true
  );
  assert.equal(
    isFirestoreOfflineError(
      new Error('Failed to get document because the client is offline.')
    ),
    true
  );
  assert.equal(
    isFirestoreOfflineError(
      new Error('Could not reach Cloud Firestore backend. Connection failed 1 times.')
    ),
    true
  );
  assert.equal(
    isFirestoreOfflineError(
      Object.assign(new Error('Missing or insufficient permissions.'), {
        code: 'permission-denied',
      })
    ),
    false
  );
  assert.equal(isFirestoreOfflineError(null), false);
});

test('isClientOfflineConfigError only matches client-is-offline signature', () => {
  assert.equal(
    isClientOfflineConfigError(
      new Error('Failed to get document because the client is offline.')
    ),
    true
  );
  assert.equal(
    isClientOfflineConfigError(
      Object.assign(new Error('The operation could not be completed'), {
        code: 'unavailable',
      })
    ),
    false
  );
});

test('runFirestoreConnectionProbe skips probe and schedules online retry when browser is offline', async () => {
  let probeCalled = 0;
  let scheduledRetry = 0;
  let offlineConfigErrors = 0;
  let transientWarnings = 0;

  const ok = await runFirestoreConnectionProbe({
    probe: async () => {
      probeCalled++;
    },
    isOnline: () => false,
    onOfflineConfigError: () => {
      offlineConfigErrors++;
    },
    onTransientUnavailable: () => {
      transientWarnings++;
    },
    onScheduleOnlineRetry: () => {
      scheduledRetry++;
    },
  });

  assert.equal(ok, false);
  assert.equal(probeCalled, 0);
  assert.equal(scheduledRetry, 1);
  assert.equal(offlineConfigErrors, 0);
  assert.equal(transientWarnings, 0);
});

test('runFirestoreConnectionProbe recovers cleanly when transient unavailable error succeeds on retry', async () => {
  let attempts = 0;
  let offlineConfigErrors = 0;
  let transientWarnings = 0;
  const delays: number[] = [];

  const ok = await runFirestoreConnectionProbe({
    probe: async () => {
      attempts++;
      if (attempts === 1) {
        throw Object.assign(new Error('The operation could not be completed'), {
          code: 'unavailable',
        });
      }
    },
    isOnline: () => true,
    retryDelaysMs: [10, 20],
    delay: async (ms) => {
      delays.push(ms);
    },
    onOfflineConfigError: () => {
      offlineConfigErrors++;
    },
    onTransientUnavailable: () => {
      transientWarnings++;
    },
  });

  assert.equal(ok, true);
  assert.equal(attempts, 2);
  assert.deepEqual(delays, [10]);
  assert.equal(offlineConfigErrors, 0);
  assert.equal(transientWarnings, 0);
});

test('runFirestoreConnectionProbe treats transient unavailable exhaustion as non-fatal warning and schedules online retry', async () => {
  let attempts = 0;
  let offlineConfigErrors = 0;
  let transientWarnings = 0;
  let scheduledRetry = 0;

  const ok = await runFirestoreConnectionProbe({
    probe: async () => {
      attempts++;
      throw Object.assign(new Error('The operation could not be completed'), {
        code: 'unavailable',
      });
    },
    isOnline: () => true,
    retryDelaysMs: [5, 5],
    delay: async () => {},
    onOfflineConfigError: () => {
      offlineConfigErrors++;
    },
    onTransientUnavailable: () => {
      transientWarnings++;
    },
    onScheduleOnlineRetry: () => {
      scheduledRetry++;
    },
  });

  assert.equal(ok, false);
  assert.equal(attempts, 3);
  assert.equal(offlineConfigErrors, 0);
  assert.equal(transientWarnings, 1);
  assert.equal(scheduledRetry, 1);
});

test('runFirestoreConnectionProbe only flags Firebase config error when online retries exhaust with client offline message', async () => {
  let offlineConfigErrors = 0;
  let transientWarnings = 0;

  const ok = await runFirestoreConnectionProbe({
    probe: async () => {
      throw new Error('Failed to get document because the client is offline.');
    },
    isOnline: () => true,
    retryDelaysMs: [5],
    delay: async () => {},
    onOfflineConfigError: () => {
      offlineConfigErrors++;
    },
    onTransientUnavailable: () => {
      transientWarnings++;
    },
  });

  assert.equal(ok, false);
  assert.equal(offlineConfigErrors, 1);
  assert.equal(transientWarnings, 0);
});
