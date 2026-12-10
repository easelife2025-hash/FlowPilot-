import assert from 'node:assert/strict';
import test from 'node:test';
import { validateAndBuildWorkflowSpec } from '../lib/server/workflow-schema-validator.ts';
import { repairCandidateFromPrompt } from '../lib/server/automation-planner.ts';
import { validatePromptWorkflowCoverage } from '../lib/automations/workflow-review.ts';
import { summarizeWorkflowExecutionOutcome } from '../lib/server/engine/runner.ts';
import {
  filterAlreadyProcessedAttachmentMessages,
  processGmailAttachmentsToDrive,
  type AttachmentLedgerAdapter,
} from '../lib/server/engine/google-executor.ts';
import {
  createEmptyDriveReport,
  type DriveApiFetchRequest,
} from '../lib/server/engine/drive-automation.ts';
import type { ProcessedEmailAttachmentDoc } from '../lib/server/engine/attachment-ledger.ts';
import type {
  FetchedGmailItem,
  WorkflowExecutionContext,
} from '../lib/server/engine/types.ts';

function makeInMemoryLedger() {
  const byKey = new Map<string, ProcessedEmailAttachmentDoc>();
  const bySha = new Map<string, ProcessedEmailAttachmentDoc>();
  const adapter: AttachmentLedgerAdapter = {
    async checkByMessages(pairs) {
      const out = new Map<string, ProcessedEmailAttachmentDoc>();
      for (const p of pairs) {
        const hit = byKey.get(`${p.messageId}::${p.attachmentId}`);
        if (hit) out.set(`${p.messageId}::${p.attachmentId}`, hit);
      }
      return out;
    },
    async checkBySha256(sha256) {
      return bySha.get(sha256) ?? null;
    },
    async record(entry) {
      const key = `${entry.messageId}::${entry.attachmentId}`;
      const doc: ProcessedEmailAttachmentDoc = {
        uid: 'user-test',
        keyHash: key,
        keyKind: 'message_attachment',
        workflowId: 'wf-test',
        executionId: entry.executionId,
        messageId: entry.messageId,
        attachmentId: entry.attachmentId,
        filename: entry.filename,
        fileType: entry.fileType,
        mimeType: entry.mimeType,
        sha256: entry.sha256,
        sender: entry.sender,
        senderEmail: entry.senderEmail,
        driveFileId: entry.driveFileId,
        driveFolderId: entry.driveFolderId,
        folderName: entry.folderName,
        folderPath: entry.folderPath,
        folderResolution: entry.folderResolution,
        webViewLink: entry.webViewLink,
        status: entry.status,
        errorDetail: entry.errorDetail,
        processedAtMs: Date.now(),
      };
      byKey.set(key, doc);
      if (entry.status === 'uploaded' && entry.sha256) {
        bySha.set(entry.sha256, doc);
      }
    },
  };
  return { adapter, byKey, bySha };
}

function makeMockDriveApi(initialFolders: Array<{ id: string; name: string; parents: string[] }> = []) {
  const folders = initialFolders.map((f) => ({
    ...f,
    capabilities: { canAddChildren: true },
  }));
  const uploaded: Array<{ name: string; parentId?: string }> = [];

  const apiFetch = async (req: DriveApiFetchRequest) => {
    const method = (req.method ?? 'GET').toUpperCase();
    if (method === 'DELETE') {
      throw new Error('Drive DELETE must never be called');
    }
    if (req.url.includes('/drive/v3/drives')) {
      return new Response(JSON.stringify({ drives: [] }), { status: 200 });
    }
    if (method === 'GET') {
      const u = new URL(req.url);
      const q = u.searchParams.get('q') ?? '';
      if (
        q.includes("mimeType = 'application/vnd.google-apps.folder'") &&
        !q.includes(' in parents') &&
        !q.includes('name =')
      ) {
        return new Response(JSON.stringify({ files: folders }), { status: 200 });
      }
      if (q.includes('appProperties has') || q.includes('sha256Checksum')) {
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      }
      if (q.includes("mimeType = 'application/vnd.google-apps.folder'")) {
        const nameMatch = q.match(/name\s*=\s*'([^']+)'/);
        const parentMatch = q.match(/'([^']+)'\s+in\s+parents/);
        const matched = folders.filter((f) => {
          if (nameMatch && f.name.toLowerCase() !== nameMatch[1].toLowerCase()) {
            return false;
          }
          if (parentMatch && !f.parents.includes(parentMatch[1])) return false;
          return true;
        });
        return new Response(JSON.stringify({ files: matched }), { status: 200 });
      }
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    }
    if (method === 'POST' && req.url.includes('/upload/drive/v3/files')) {
      const bodyStr = Buffer.isBuffer(req.body)
        ? req.body.toString('utf8')
        : String(req.body ?? '');
      const metaMatch = bodyStr.match(/\r\n\r\n(\{[\s\S]*?\})\r\n--fp_/);
      const meta = metaMatch
        ? (JSON.parse(metaMatch[1]) as { name: string; parents?: string[] })
        : { name: 'uploaded.bin' };
      const id = `drive-file-${uploaded.length + 1}`;
      uploaded.push({ name: meta.name, parentId: meta.parents?.[0] });
      return new Response(
        JSON.stringify({
          id,
          name: meta.name,
          webViewLink: `https://drive.google.com/file/d/${id}/view`,
        }),
        { status: 200 }
      );
    }
    if (method === 'POST' && req.url.includes('/drive/v3/files')) {
      const meta = JSON.parse(String(req.body)) as {
        name: string;
        parents?: string[];
      };
      const id = `dir-new-${folders.length + 1}`;
      folders.push({
        id,
        name: meta.name,
        parents: meta.parents ?? ['root'],
        capabilities: { canAddChildren: true },
      });
      return new Response(
        JSON.stringify({
          id,
          name: meta.name,
          parents: meta.parents ?? ['root'],
          capabilities: { canAddChildren: true },
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({}), { status: 404 });
  };

  return { apiFetch, folders, uploaded };
}

test('AI planner schema preserves duplicateHandling, errorHandling, additionalInstructions, and flags unsupported tools explicitly', () => {
  const prompt =
    'Save PDFs from clients to Drive and also send a Slack alert whenever a file arrives.';
  const repaired = repairCandidateFromPrompt(
    {
      workflowName: 'Client PDF Sync',
      instructionSummary: prompt,
      triggerConfigEntries: [],
      conditions: [],
      orderedActions: [],
      destinationResources: [],
    },
    prompt
  );

  assert.ok(
    Array.isArray(repaired.unsupportedNotes) &&
      repaired.unsupportedNotes.some((note) => /slack/i.test(note))
  );

  const spec = validateAndBuildWorkflowSpec({
    ...repaired,
    duplicateHandling: {
      enabled: true,
      matchBy: 'message_and_checksum',
      skipSilent: true,
      summary: 'Skip identical files silently.',
    },
    errorHandling: {
      maxRetries: 3,
      fallbackBehavior: 'fallback_folder',
      fallbackFolderName: 'Needs Review',
      notifyOnFailure: true,
      summary: 'Route uncertain items to Needs Review.',
    },
    additionalInstructions:
      'Always prioritise academic and tax files into separate subfolders.',
  });

  assert.equal(spec.duplicateHandling?.enabled, true);
  assert.equal(spec.duplicateHandling?.matchBy, 'message_and_checksum');
  assert.equal(spec.errorHandling?.maxRetries, 3);
  assert.equal(spec.errorHandling?.fallbackFolderName, 'Needs Review');
  assert.match(spec.additionalInstructions ?? '', /academic and tax/i);
  assert.ok((spec.unsupportedNotes ?? []).length > 0);
});

test('validatePromptWorkflowCoverage blocks incomplete specs and warns on unsupported requests', () => {
  const incompleteSpec = validateAndBuildWorkflowSpec({
    workflowName: 'Email Invoices to Drive and Sheets',
    instructionSummary:
      'Save email attachments to Google Drive and log each total row into Google Sheets, then notify Slack.',
    triggerType: 'gmail_attachment_received',
    triggerConfigEntries: [],
    conditions: ['Incoming attachments'],
    requiredGoogleIntegrations: ['gmail', 'drive', 'sheets'],
    orderedActions: [
      {
        actionType: 'gmail_search_messages',
        description: 'Search Gmail messages',
        configEntries: [],
      },
    ],
    destinationResources: [],
    scheduleMode: 'event_driven',
    scheduleIntervalLabel: 'On trigger',
    scheduleFrequencySummary: 'Runs on new messages',
  });

  const coverage = validatePromptWorkflowCoverage(incompleteSpec);
  const issueIds = new Set(coverage.blockingIssues.map((i) => i.id));
  assert.ok(issueIds.has('coverage_missing_attachment_save'));
  assert.ok(issueIds.has('coverage_missing_sheets_action'));
  assert.ok(coverage.warnings.some((w) => /slack/i.test(w)));
});

test('processGmailAttachmentsToDrive emits live progress stages, uses custom fallbackFolderName, and honors skip_failed_item_continue', async () => {
  const spec = validateAndBuildWorkflowSpec({
    workflowName: 'Mixed Attachment Sorter',
    instructionSummary: 'Organise CSV, PDF, and image attachments into Drive folders.',
    triggerType: 'gmail_attachment_received',
    triggerConfigEntries: [],
    conditions: ['Any attachment'],
    requiredGoogleIntegrations: ['gmail', 'drive'],
    orderedActions: [
      {
        actionType: 'gmail_search_messages',
        description: 'Search Gmail',
        configEntries: [],
      },
      {
        actionType: 'drive_save_attachment',
        description: 'Save to Drive',
        configEntries: [{ key: 'aiContextRouting', value: true }],
      },
    ],
    destinationResources: [
      {
        serviceId: 'drive',
        resourceType: 'Google Drive folder',
        targetName: 'AI-matched Drive folders',
        detail: 'Contextual routing',
      },
    ],
    scheduleMode: 'event_driven',
    scheduleIntervalLabel: 'On arrival',
    scheduleFrequencySummary: 'Runs when emails arrive',
    duplicateHandling: {
      enabled: true,
      matchBy: 'message_and_checksum',
      skipSilent: true,
      summary: 'Deduplicate silently',
    },
    errorHandling: {
      maxRetries: 2,
      fallbackBehavior: 'skip_failed_item_continue',
      fallbackFolderName: 'Unsorted Fallback',
      notifyOnFailure: true,
      summary: 'Continue past individual failures',
    },
    additionalInstructions: 'Keep CSV exports under Finance Exports.',
  });

  const emittedStages: string[] = [];
  const { apiFetch, uploaded } = makeMockDriveApi([
    { id: 'dir-fin', name: 'Finance Exports', parents: ['root'] },
  ]);
  const { adapter: ledger, byKey } = makeInMemoryLedger();

  const messages: FetchedGmailItem[] = [
    {
      id: 'm-csv',
      threadId: 't-1',
      from: 'Finance Ops <ops@acme.com>',
      to: 'me@example.com',
      subject: 'Monthly CSV export',
      snippet: 'Attached CSV',
      bodyText: 'Here is the monthly finance CSV.',
      dateHeader: 'Thu, 10 Dec 2026 08:00:00 +0000',
      internalDateMs: Date.now(),
      labelIds: ['INBOX'],
      isImportant: false,
      isUnread: true,
      attachments: [
        {
          attachmentId: 'a-csv',
          filename: 'ledger_dec.csv',
          mimeType: 'text/csv',
          size: 400,
        },
      ],
    },
    {
      id: 'm-corrupt',
      threadId: 't-2',
      from: 'Vendor <v@vendor.com>',
      to: 'me@example.com',
      subject: 'Unreadable attachment',
      snippet: 'Broken file',
      bodyText: 'Attachment fails download.',
      dateHeader: 'Thu, 10 Dec 2026 08:05:00 +0000',
      internalDateMs: Date.now(),
      labelIds: ['INBOX'],
      isImportant: false,
      isUnread: true,
      attachments: [
        {
          attachmentId: 'a-bad',
          filename: 'broken.pdf',
          mimeType: 'application/pdf',
          size: 200,
        },
      ],
    },
  ];

  const ctx = {
    executionId: 'exec-live-1',
    uid: 'user-test',
    workflowId: 'wf-test',
    workflowName: spec.workflowName,
    spec,
    approvedSensitiveCategories: new Set(['overwrite_files']),
    approvedTaskActionKeys: new Set(),
    accountEmails: { gmail: 'me@example.com' },
    triggerSource: 'manual_run',
    triggerMatchedCount: messages.length,
    gmailMessages: messages,
    followupCandidates: [],
    sentMessages: [],
    driveFiles: [],
    driveSharedDrivesCount: 0,
    driveClassifications: [],
    driveUserDecisions: {},
    driveSuggestions: [],
    driveDuplicateGroups: [],
    driveOldFiles: [],
    drivePlannedOperations: [],
    driveReport: createEmptyDriveReport(),
    calendarEvents: [],
    sheetsData: { rows: [] },
    extractedRecords: [],
    savedDriveFiles: [],
    skippedDuplicates: [],
    attachmentFilingResults: [],
    sheetsUpdatedRows: 0,
    classifications: [],
    detectedDuplicates: [],
    detectedConflicts: [],
    pendingApprovalTasksCreated: [],
    summaryNotes: [],
    onProgress: async (stage: {
      stageKey: string;
      label: string;
      detail?: string;
      status: 'in_progress' | 'completed' | 'failed' | 'skipped';
    }) => {
      emittedStages.push(stage.stageKey);
    },
  } as unknown as WorkflowExecutionContext;

  const result = await processGmailAttachmentsToDrive({
    ctx,
    step: spec.orderedActions[1],
    requiredScopes: ['https://www.googleapis.com/auth/drive'],
    apiFetch,
    fetchAttachmentBytes: async (msgId) => {
      if (msgId === 'm-corrupt') {
        throw new Error('Corrupt attachment stream');
      }
      return Buffer.from('col1,col2\n1,2\n');
    },
    ledger,
    aiPlannerOverride: async (items) =>
      items.map((item) => ({
        attachmentKey: item.attachmentKey,
        isRelevantToRule: item.messageId === 'm-csv',
        contextCategory: 'finance',
        destinationFolderPath:
          item.messageId === 'm-csv' ? 'Finance Exports' : 'Unsorted Fallback',
        matchedExistingFolderId: item.messageId === 'm-csv' ? 'dir-fin' : undefined,
        routedAsFallback: item.messageId !== 'm-csv',
        reason: 'Routed by instruction context.',
        usedAi: true,
      })),
  });

  // Live backend progress stages emitted in sequence
  assert.ok(emittedStages.includes('email_detected'));
  assert.ok(emittedStages.includes('file_identified'));
  assert.ok(emittedStages.includes('folder_located'));
  assert.ok(emittedStages.includes('file_saved'));

  // skip_failed_item_continue saved valid CSV despite broken PDF
  assert.equal(result.outcomeStatus, 'succeeded');
  assert.equal(uploaded.length, 1);
  assert.equal(uploaded[0].name, 'ledger_dec.csv');
  assert.equal(uploaded[0].parentId, 'dir-fin');

  // Even after visible activity/execution history is deleted, ledger memory remains intact
  // so re-checking the already-processed message skips it silently!
  assert.equal(byKey.get('m-csv::a-csv')?.status, 'uploaded');
  const preFiltered = await filterAlreadyProcessedAttachmentMessages({
    uid: 'user-test',
    workflowId: 'wf-test',
    messages: [messages[0]],
    stepConfig: spec.orderedActions[1].config,
    triggerConfig: spec.triggerConfig,
    forceReprocess: false,
    checkLedger: ledger.checkByMessages,
  });
  assert.equal(preFiltered.unprocessedMessages.length, 0);
  assert.equal(preFiltered.skippedAttachmentCount, 1);
});

test('summarizeWorkflowExecutionOutcome formats clean single-file destination summary and suppresses silent all-duplicate checks', () => {
  const singleSaved = summarizeWorkflowExecutionOutcome({
    workflowName: 'Invoice Organiser',
    stepsCount: 2,
    stepsSucceeded: 2,
    stepsSkipped: 0,
    totalItemsProcessed: 1,
    attemptNumber: 1,
    maxAttempts: 3,
    awaitingApproval: false,
    failureError: null,
    hasMeaningfulOutput: true,
    isGmailTriggeredOrSearch: true,
    sentMessages: [],
    pendingApprovalCount: 0,
    attachmentFilingResults: [
      {
        messageId: 'm1',
        attachmentId: 'a1',
        sender: 'ABC Company',
        senderEmail: 'billing@abc.com',
        emailSubject: 'Invoice #104',
        attachmentFilename: 'invoice.pdf',
        fileType: 'PDF Document (.pdf)',
        mimeType: 'application/pdf',
        folderName: 'ABC Company',
        folderPath: 'My Drive / Business / ABC Company',
        folderResolution: 'reused',
        status: 'uploaded',
      },
    ],
  });
  assert.equal(singleSaved.finalStatus, 'succeeded');
  assert.equal(
    singleSaved.summary,
    'Saved invoice.pdf → My Drive / Business / ABC Company'
  );

  const allDuplicate = summarizeWorkflowExecutionOutcome({
    workflowName: 'Invoice Organiser',
    stepsCount: 2,
    stepsSucceeded: 2,
    stepsSkipped: 0,
    totalItemsProcessed: 0,
    attemptNumber: 1,
    maxAttempts: 3,
    awaitingApproval: false,
    failureError: null,
    hasMeaningfulOutput: false,
    isGmailTriggeredOrSearch: true,
    sentMessages: [],
    pendingApprovalCount: 0,
    attachmentFilingResults: [
      {
        messageId: 'm1',
        attachmentId: 'a1',
        sender: 'ABC Company',
        senderEmail: 'billing@abc.com',
        emailSubject: 'Invoice #104',
        attachmentFilename: 'invoice.pdf',
        fileType: 'PDF Document (.pdf)',
        mimeType: 'application/pdf',
        folderName: 'ABC Company',
        folderPath: 'My Drive / Business / ABC Company',
        folderResolution: 'reused',
        status: 'skipped_duplicate',
      },
    ],
  });
  assert.equal(allDuplicate.finalStatus, 'skipped');
  assert.match(allDuplicate.summary, /skipped silently to prevent duplicates/i);
});
