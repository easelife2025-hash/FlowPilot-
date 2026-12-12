import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  countDuplicateItemsSkipped,
  formatCleanActivitySummary,
  formatExecutionDuration,
  formatTriggerSourceLabel,
} from '@/lib/engine/activity-summary';

describe('formatCleanActivitySummary', () => {
  it('formats Drive organised files cleanly without technical noise', () => {
    const out = formatCleanActivitySummary({
      status: 'succeeded',
      workflowName: 'Drive Organiser',
      services: ['drive'],
      summary: 'Google Drive completed: scanned 20 Drive item(s), organised/renamed 12 file(s).',
      tasksProcessed: 12,
      stepsSucceeded: 2,
      stepsTotal: 2,
      driveReport: {
        searchedCount: 20,
        sharedDrivesChecked: 0,
        fileTypesIdentified: { pdf: 12 },
        contentReadCount: 12,
        classifiedCount: 12,
        suggestedNamesCount: 0,
        appliedCount: 12,
        skippedPermissionCount: 0,
        errorCount: 0,
        classifications: [],
        duplicateGroups: [],
        oldOrUnusedFiles: [],
        plannedOperations: [],
        permissionErrors: [],
      },
    });
    assert.equal(out, '12 files organised successfully.');
  });

  it('summarizes attachment filing with skipped duplicate counts without raw folder paths', () => {
    const out = formatCleanActivitySummary({
      status: 'succeeded',
      workflowName: 'Client Attachment Filing',
      services: ['gmail', 'drive'],
      summary: 'Saved invoice.pdf → My Drive / Client Invoices; 7 duplicate(s) skipped',
      tasksProcessed: 8,
      stepsSucceeded: 2,
      stepsTotal: 2,
      attachmentFilingResults: [
        {
          messageId: 'm1',
          attachmentId: 'a1',
          attachmentFilename: 'invoice.pdf',
          fileType: 'PDF',
          mimeType: 'application/pdf',
          sender: 'Acme',
          senderEmail: 'billing@acme.com',
          emailSubject: 'Invoice',
          folderName: 'Acme',
          folderId: 'f1',
          folderPath: 'My Drive / Acme',
          folderResolution: 'reused',
          routedAsFallback: false,
          status: 'uploaded',
          reason: 'Filed',
        },
        {
          messageId: 'm2',
          attachmentId: 'a2',
          attachmentFilename: 'dup.pdf',
          fileType: 'PDF',
          mimeType: 'application/pdf',
          sender: 'Acme',
          senderEmail: 'billing@acme.com',
          emailSubject: 'Dup',
          folderName: 'Acme',
          folderId: 'f1',
          folderPath: 'My Drive / Acme',
          folderResolution: 'reused',
          routedAsFallback: false,
          status: 'skipped_duplicate',
          reason: 'Duplicate',
        },
      ],
    });
    assert.equal(out, '1 file filed successfully and 1 duplicate skipped.');
  });

  it('strips email addresses and Drive arrow paths from legacy summaries', () => {
    const out = formatCleanActivitySummary({
      status: 'succeeded',
      workflowName: 'Email Follow-up',
      services: ['gmail'],
      summary: 'Sent 2 Gmail replies automatically to alice@example.com, bob@example.com.',
      tasksProcessed: 2,
      stepsSucceeded: 1,
      stepsTotal: 1,
    });
    assert.equal(out, '2 emails processed and 2 replies sent.');
  });

  it('formats calendar event creation cleanly', () => {
    const out = formatCleanActivitySummary({
      status: 'succeeded',
      workflowName: 'Calendar Sync',
      services: ['calendar'],
      summary: 'Completed 1/1 actions (5 items processed).',
      tasksProcessed: 5,
      stepsSucceeded: 1,
      stepsTotal: 1,
    });
    assert.equal(out, '5 calendar events created successfully.');
  });

  it('keeps failed summaries concise without raw stack traces or execution IDs', () => {
    const out = formatCleanActivitySummary({
      status: 'failed',
      workflowName: 'Auto Reply',
      services: ['gmail'],
      summary: 'Execution failed: HttpError 504 stack trace...',
      tasksProcessed: 0,
      stepsSucceeded: 1,
      stepsTotal: 2,
      failedStepLabel: 'Send Gmail message',
    });
    assert.equal(
      out,
      'Stopped at Send Gmail message because an error occurred.'
    );
  });

  it('counts duplicate skipped items and formats durations and sources', () => {
    const dupCount = countDuplicateItemsSkipped({
      attachmentFilingResults: [
        {
          messageId: 'm1',
          attachmentId: 'a1',
          attachmentFilename: 'a.pdf',
          fileType: 'PDF',
          mimeType: 'application/pdf',
          sender: 'Test',
          senderEmail: 't@test.com',
          emailSubject: 'Subj',
          folderName: 'Folder',
          folderId: 'id1',
          folderPath: 'My Drive / Folder',
          folderResolution: 'reused',
          routedAsFallback: false,
          status: 'skipped_duplicate',
          reason: 'Duplicate',
        },
      ],
    });
    assert.equal(dupCount, 1);
    assert.equal(
      formatTriggerSourceLabel('gmail_push_notification'),
      'New Gmail notification'
    );
    assert.equal(formatExecutionDuration(1000, 76000), '1m 15s');
  });
});
