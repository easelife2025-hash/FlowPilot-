import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseDriveOrganizationRules,
  serializeDriveOrganizationRule,
} from '../lib/engine/drive-types.ts';
import { hasSatisfiedGoogleScope } from '../lib/integrations/google/catalog.ts';
import {
  buildDeterministicSuggestedFilename,
  createEmptyDriveReport,
  detectDriveDuplicates,
  evaluateDriveOrganizationRules,
  executeApprovedDriveOperations,
  identifyDriveFileCategory,
  identifyOldOrUnusedDriveFiles,
  planDriveOperations,
  readDriveFileMetadataAndContent,
  sanitizeProposedDriveFilename,
  searchDriveFilesPaginated,
  summarizeDriveFileTypes,
  type DriveApiFetchRequest,
} from '../lib/server/engine/drive-automation.ts';
import {
  buildSanitizedCheckpoint,
  restoreContextFromCheckpoint,
  summarizeWorkflowExecutionOutcome,
} from '../lib/server/engine/runner.ts';
import { validateAndBuildWorkflowSpec } from '../lib/server/workflow-schema-validator.ts';
import type {
  FetchedDriveItem,
  WorkflowExecutionContext,
} from '../lib/server/engine/types.ts';

function makeDriveItem(overrides: Partial<FetchedDriveItem> = {}): FetchedDriveItem {
  return {
    id: 'file-1',
    name: 'Quarterly_Report.pdf',
    mimeType: 'application/pdf',
    category: 'pdf',
    size: '20480',
    sizeBytes: 20480,
    md5Checksum: 'md5-abc',
    sha256Checksum: 'sha-abc',
    parents: ['folder-unsorted'],
    ownedByMe: true,
    ownerEmails: ['owner@example.com'],
    capabilities: {
      canEdit: true,
      canRename: true,
      canMoveItemWithinDrive: true,
    },
    createdTime: '2026-01-10T10:00:00.000Z',
    modifiedTime: '2026-06-01T10:00:00.000Z',
    viewedByMeTime: '2026-06-02T10:00:00.000Z',
    webViewLink: 'https://drive.google.com/file/d/file-1/view',
    ...overrides,
  };
}

test('hasSatisfiedGoogleScope recognizes broader drive scope hierarchy', () => {
  const fullDrive = ['https://www.googleapis.com/auth/drive'];
  assert.equal(
    hasSatisfiedGoogleScope(
      fullDrive,
      'https://www.googleapis.com/auth/drive.readonly'
    ),
    true
  );
  assert.equal(
    hasSatisfiedGoogleScope(
      fullDrive,
      'https://www.googleapis.com/auth/drive.metadata.readonly'
    ),
    true
  );
  assert.equal(
    hasSatisfiedGoogleScope(
      fullDrive,
      'https://www.googleapis.com/auth/drive.file'
    ),
    true
  );

  const readonlyOnly = ['https://www.googleapis.com/auth/drive.readonly'];
  assert.equal(
    hasSatisfiedGoogleScope(
      readonlyOnly,
      'https://www.googleapis.com/auth/drive.metadata.readonly'
    ),
    true
  );
  assert.equal(
    hasSatisfiedGoogleScope(readonlyOnly, 'https://www.googleapis.com/auth/drive'),
    false
  );
});

test('searchDriveFilesPaginated handles pagination tokens and Shared Drives', async () => {
  const calls: string[] = [];
  const apiFetch = async (req: DriveApiFetchRequest) => {
    calls.push(req.url);
    if (req.url.includes('/drive/v3/drives')) {
      return new Response(
        JSON.stringify({
          drives: [{ id: 'sd-1', name: 'Engineering Shared Drive' }],
        }),
        { status: 200 }
      );
    }
    const url = new URL(req.url);
    const pageToken = url.searchParams.get('pageToken');
    assert.equal(url.searchParams.get('supportsAllDrives'), 'true');
    assert.equal(url.searchParams.get('includeItemsFromAllDrives'), 'true');
    assert.equal(url.searchParams.get('corpora'), 'allDrives');

    if (!pageToken) {
      return new Response(
        JSON.stringify({
          files: [
            {
              id: 'f-1',
              name: 'Budget.xlsx',
              mimeType:
                'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              size: '5000',
              ownedByMe: true,
            },
          ],
          nextPageToken: 'page-2-token',
        }),
        { status: 200 }
      );
    }
    return new Response(
      JSON.stringify({
        files: [
          {
            id: 'f-2',
            name: 'Shared_Spec.docx',
            mimeType:
              'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            driveId: 'sd-1',
            shared: true,
            ownedByMe: false,
            size: '7000',
          },
        ],
      }),
      { status: 200 }
    );
  };

  const result = await searchDriveFilesPaginated(apiFetch, {
    includeSharedDrives: true,
    maxFiles: 50,
  });

  assert.equal(result.pagesFetched, 2);
  assert.equal(result.sharedDrives.length, 1);
  assert.equal(result.files.length, 2);
  assert.equal(result.files[1].driveId, 'sd-1');
  assert.equal(calls.some((u) => u.includes('pageToken=page-2-token')), true);
});

test('identifyDriveFileCategory and summarizeDriveFileTypes classify all major file types', () => {
  const items = [
    makeDriveItem({ id: '1', name: 'Invoice.pdf', mimeType: 'application/pdf' }),
    makeDriveItem({
      id: '2',
      name: 'Notes',
      mimeType: 'application/vnd.google-apps.document',
    }),
    makeDriveItem({
      id: '3',
      name: 'Ledger',
      mimeType: 'application/vnd.google-apps.spreadsheet',
    }),
    makeDriveItem({
      id: '4',
      name: 'Deck',
      mimeType: 'application/vnd.google-apps.presentation',
    }),
    makeDriveItem({ id: '5', name: 'Photo.png', mimeType: 'image/png' }),
    makeDriveItem({ id: '6', name: 'Backup.zip', mimeType: 'application/zip' }),
    makeDriveItem({ id: '7', name: 'README.md', mimeType: 'text/markdown' }),
  ].map((f) => ({
    ...f,
    category: identifyDriveFileCategory(f.mimeType, f.name).category,
  }));

  const summary = summarizeDriveFileTypes(items);
  assert.deepEqual(summary, {
    pdf: 1,
    document: 1,
    spreadsheet: 1,
    presentation: 1,
    image: 1,
    archive: 1,
    text: 1,
  });
});

test('readDriveFileMetadataAndContent exports Docs/Sheets, reads text, and handles errors safely', async () => {
  const apiFetch = async (req: DriveApiFetchRequest) => {
    if (req.url.includes('/doc-1/export')) {
      return new Response('Project Alpha Charter\nScope and milestones', {
        status: 200,
      });
    }
    if (req.url.includes('/sheet-1/export')) {
      return new Response('Date,Amount\n2026-06-01,120.00', { status: 200 });
    }
    if (req.url.includes('/restricted-1')) {
      throw new Error('403 Forbidden: insufficientPermissions');
    }
    return new Response('Plain notes body', { status: 200 });
  };

  const doc = await readDriveFileMetadataAndContent(
    apiFetch,
    makeDriveItem({
      id: 'doc-1',
      name: 'Charter',
      mimeType: 'application/vnd.google-apps.document',
    })
  );
  assert.equal(doc.contentReadable, true);
  assert.match(doc.contentPreview ?? '', /Project Alpha Charter/);

  const sheet = await readDriveFileMetadataAndContent(
    apiFetch,
    makeDriveItem({
      id: 'sheet-1',
      name: 'Expenses',
      mimeType: 'application/vnd.google-apps.spreadsheet',
    })
  );
  assert.equal(sheet.contentReadable, true);
  assert.match(sheet.contentPreview ?? '', /2026-06-01,120\.00/);

  const restricted = await readDriveFileMetadataAndContent(
    apiFetch,
    makeDriveItem({
      id: 'restricted-1',
      name: 'Secret.txt',
      mimeType: 'text/plain',
    })
  );
  assert.equal(restricted.contentReadable, false);
  assert.match(restricted.contentReadNote ?? '', /403 Forbidden/);
});

test('detectDriveDuplicates groups by file ID/shortcut, SHA-256, MD5, size+name, and copy patterns', () => {
  const files: FetchedDriveItem[] = [
    makeDriveItem({
      id: 'orig-id',
      name: 'Handbook.pdf',
      sha256Checksum: 'sha-uniq-1',
      md5Checksum: 'md5-uniq-1',
      sizeBytes: 1000,
    }),
    makeDriveItem({
      id: 'shortcut-1',
      name: 'Handbook Shortcut',
      mimeType: 'application/vnd.google-apps.shortcut',
      shortcutDetails: { targetId: 'orig-id' },
      sha256Checksum: undefined,
      md5Checksum: undefined,
      sizeBytes: 0,
    }),
    makeDriveItem({
      id: 'sha-a',
      name: 'Invoice_June.pdf',
      sha256Checksum: 'sha-same',
      md5Checksum: 'md5-same-1',
      sizeBytes: 2500,
    }),
    makeDriveItem({
      id: 'sha-b',
      name: 'Invoice_June_Backup.pdf',
      sha256Checksum: 'sha-same',
      md5Checksum: 'md5-same-1',
      sizeBytes: 2500,
    }),
    makeDriveItem({
      id: 'md5-a',
      name: 'Scan1.png',
      mimeType: 'image/png',
      sha256Checksum: undefined,
      md5Checksum: 'md5-dup',
      sizeBytes: 3300,
    }),
    makeDriveItem({
      id: 'md5-b',
      name: 'Scan2.png',
      mimeType: 'image/png',
      sha256Checksum: undefined,
      md5Checksum: 'md5-dup',
      sizeBytes: 3300,
    }),
    makeDriveItem({
      id: 'sn-a',
      name: 'Contract.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sha256Checksum: undefined,
      md5Checksum: undefined,
      sizeBytes: 4200,
    }),
    makeDriveItem({
      id: 'sn-b',
      name: 'Copy of Contract (1).docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sha256Checksum: undefined,
      md5Checksum: undefined,
      sizeBytes: 4200,
    }),
  ];

  const groups = detectDriveDuplicates(files, 'all');
  const reasons = groups.map((g) => g.matchReason);
  assert.equal(reasons.includes('exact_file_id'), true);
  assert.equal(reasons.includes('sha256_checksum'), true);
  assert.equal(reasons.includes('md5_checksum'), true);
  assert.equal(reasons.includes('size_and_normalized_name'), true);
});

test('identifyOldOrUnusedDriveFiles flags files inactive beyond threshold sorted oldest-first', () => {
  const nowMs = Date.parse('2026-12-01T00:00:00.000Z');
  const files: FetchedDriveItem[] = [
    makeDriveItem({
      id: 'recent',
      name: 'Active.pdf',
      modifiedTime: '2026-11-15T00:00:00.000Z',
      viewedByMeTime: '2026-11-20T00:00:00.000Z',
    }),
    makeDriveItem({
      id: 'old-1',
      name: 'Archive_2025.pdf',
      modifiedTime: '2025-05-01T00:00:00.000Z',
      viewedByMeTime: '2025-05-02T00:00:00.000Z',
    }),
    makeDriveItem({
      id: 'old-2',
      name: 'Stale_Draft.pdf',
      modifiedTime: '2026-06-01T00:00:00.000Z',
      viewedByMeTime: undefined,
    }),
  ];

  const candidates = identifyOldOrUnusedDriveFiles(files, 120, nowMs);
  assert.equal(candidates.length, 2);
  assert.equal(candidates[0].fileId, 'old-1');
  assert.equal(candidates[1].fileId, 'old-2');
});

test('custom user organisation rules serialize, parse, and evaluate deterministically', () => {
  const serialized = serializeDriveOrganizationRule({
    id: 'r1',
    fileTypes: ['pdf'],
    nameKeywords: ['invoice', 'receipt'],
    contentKeywords: ['total'],
    targetFolder: 'Finance/2026/Invoices',
    namingPattern: '{date}_{name}',
  });
  const parsed = parseDriveOrganizationRules([serialized]);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].targetFolder, 'Finance/2026/Invoices');
  assert.equal(parsed[0].namingPattern, '{date}_{name}');

  const matchingPdf = makeDriveItem({
    id: 'inv-1',
    name: 'Vendor_Invoice.pdf',
    mimeType: 'application/pdf',
    contentPreview: 'Invoice #99 Total due $450',
  });
  const nonMatchingImg = makeDriveItem({
    id: 'img-1',
    name: 'Vacation.png',
    mimeType: 'image/png',
  });

  assert.equal(evaluateDriveOrganizationRules(matchingPdf, parsed)?.targetFolder, 'Finance/2026/Invoices');
  assert.equal(evaluateDriveOrganizationRules(nonMatchingImg, parsed), null);
});

test('meaningful filename suggestions preserve extensions and sanitize invalid characters', () => {
  const doc = makeDriveItem({
    id: 'scan-1',
    name: 'IMG_0042.pdf',
    mimeType: 'application/pdf',
    modifiedTime: '2026-08-14T12:00:00.000Z',
    contentPreview: 'Acme Energy Electricity Statement / August',
  });
  const suggestion = buildDeterministicSuggestedFilename(doc);
  assert.equal(suggestion.suggestedName.endsWith('.pdf'), true);
  assert.match(suggestion.suggestedName, /^2026-08-14_/);

  const sanitized = sanitizeProposedDriveFilename('Q3/Budget:Draft?.pdf', doc);
  assert.equal(/[\\/:*?"<>|]/.test(sanitized), false);
  assert.equal(sanitized.endsWith('.pdf'), true);
});

test('planDriveOperations respects ownership & capabilities and never emits DELETE', async () => {
  const files: FetchedDriveItem[] = [
    makeDriveItem({
      id: 'owned-1',
      name: 'Invoice_Jan.pdf',
      ownedByMe: true,
      parents: ['inbox-id'],
    }),
    makeDriveItem({
      id: 'foreign-1',
      name: 'Client_Invoice.pdf',
      ownedByMe: false,
      ownerEmails: ['external@vendor.com'],
      driveId: undefined,
      capabilities: {
        canEdit: false,
        canRename: false,
        canMoveItemWithinDrive: false,
      },
    }),
  ];

  const rules = parseDriveOrganizationRules([
    'type=pdf; keywords=invoice => folder=Finance/Invoices; rename={date}_{name}',
  ]);

  const planned = planDriveOperations({
    files,
    rules,
    folderNamesById: { 'inbox-id': 'Unsorted' },
    respectOwnership: true,
  });

  assert.equal(planned.length, 2);
  assert.equal(planned[0].actionKind, 'move_and_rename');
  assert.equal(planned[1].actionKind, 'skip_permission');

  const methodsCalled: string[] = [];
  const apiFetch = async (req: DriveApiFetchRequest) => {
    methodsCalled.push(req.method ?? 'GET');
    if ((req.method ?? 'GET') === 'GET') {
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    }
    if (req.method === 'POST') {
      const body = JSON.parse(String(req.body)) as { name: string };
      return new Response(
        JSON.stringify({ id: `folder-${body.name}`, name: body.name }),
        { status: 200 }
      );
    }
    if (req.method === 'PATCH') {
      assert.equal(req.url.includes('supportsAllDrives=true'), true);
      return new Response(JSON.stringify({ id: 'owned-1' }), { status: 200 });
    }
    throw new Error(`Unexpected method ${req.method}`);
  };

  const execRes = await executeApprovedDriveOperations(apiFetch, planned);
  assert.equal(execRes.applied.length, 1);
  assert.equal(execRes.skippedPermission.length, 1);
  assert.equal(execRes.errors.length, 0);
  assert.equal(methodsCalled.includes('DELETE'), false);
});

test('validator and runner summarize Drive plans, checkpoints, and preview-gated approval cleanly', () => {
  const validated = validateAndBuildWorkflowSpec({
    workflowName: 'Organise Drive Invoices',
    instructionSummary: 'Scan Drive, suggest names, and move PDFs to Finance/Invoices with preview.',
    triggerType: 'drive_file_added',
    triggerConfigEntries: [{ key: 'includeSharedDrives', value: true }],
    conditions: ['PDF files matching invoice keywords'],
    requiredGoogleIntegrations: ['drive'],
    orderedActions: [
      {
        actionType: 'drive_organize_or_rename_file',
        description: 'Move and rename Drive files using rules after preview.',
        configEntries: [
          {
            key: 'organizationRules',
            value: ['type=pdf; keywords=invoice => folder=Finance/Invoices'],
          },
          { key: 'previewBeforeApply', value: true },
          { key: 'respectOwnership', value: true },
          { key: 'includeSharedDrives', value: true },
        ],
      },
    ],
    destinationResources: [
      {
        serviceId: 'drive',
        resourceType: 'Google Drive folder',
        targetName: 'Finance/Invoices',
        detail: 'Target folder for organized PDFs.',
      },
    ],
    scheduleMode: 'event_driven',
    scheduleIntervalLabel: 'When triggered',
    scheduleFrequencySummary: 'Runs when matching Drive files appear.',
  });

  assert.equal(validated.orderedActions[0].actionType, 'drive_organize_or_rename_file');
  assert.equal(Array.isArray(validated.orderedActions[0].config.organizationRules), true);

  const report = createEmptyDriveReport();
  report.searchedCount = 12;
  report.sharedDrivesChecked = 2;
  report.plannedOperations = [
    {
      fileId: 'f-1',
      currentName: 'Scan01.pdf',
      proposedName: '2026-06-01_Scan01.pdf',
      mimeType: 'application/pdf',
      category: 'pdf',
      currentParentIds: ['root'],
      targetFolderName: 'Finance/Invoices',
      actionKind: 'move_and_rename',
      ownedByMe: true,
      ownerEmails: [],
      canMove: true,
      canRename: true,
    },
  ];

  const mockCtx = {
    executionId: 'exec-1',
    uid: 'user-1',
    workflowId: 'wf-1',
    workflowName: 'Organise Drive Invoices',
    spec: validated,
    approvedSensitiveCategories: new Set(),
    approvedTaskActionKeys: new Set(),
    accountEmails: {},
    triggerSource: 'manual_run',
    triggerMatchedCount: 1,
    gmailMessages: [],
    followupCandidates: [],
    sentMessages: [],
    driveFiles: [makeDriveItem({ id: 'f-1', contentPreview: 'A'.repeat(1000) })],
    driveSharedDrivesCount: 2,
    driveSuggestions: [],
    driveDuplicateGroups: [],
    driveOldFiles: [],
    drivePlannedOperations: report.plannedOperations,
    driveReport: report,
    calendarEvents: [],
    sheetsData: { rows: [] },
    extractedRecords: [],
    savedDriveFiles: [],
    skippedDuplicates: [],
    sheetsUpdatedRows: 0,
    classifications: [],
    detectedDuplicates: [],
    detectedConflicts: [],
    pendingApprovalTasksCreated: [],
    summaryNotes: [],
  } as unknown as WorkflowExecutionContext;

  const checkpoint = buildSanitizedCheckpoint(mockCtx);
  assert.equal((checkpoint.driveFiles?.[0].contentPreview?.length ?? 0) <= 300, true);

  const restoredCtx = {
    ...mockCtx,
    driveFiles: [],
    drivePlannedOperations: [],
    driveReport: createEmptyDriveReport(),
  } as WorkflowExecutionContext;
  assert.equal(restoreContextFromCheckpoint(restoredCtx, checkpoint), true);
  assert.equal(restoredCtx.drivePlannedOperations.length, 1);

  const approvalOutcome = summarizeWorkflowExecutionOutcome({
    workflowName: 'Organise Drive Invoices',
    stepsCount: 1,
    stepsSucceeded: 0,
    stepsSkipped: 0,
    totalItemsProcessed: 1,
    attemptNumber: 1,
    maxAttempts: 3,
    awaitingApproval: true,
    failureError: null,
    hasMeaningfulOutput: true,
    isGmailTriggeredOrSearch: false,
    isDriveWorkflow: true,
    sentMessages: [],
    pendingApprovalCount: 1,
    driveReport: report,
  });
  assert.equal(approvalOutcome.finalStatus, 'awaiting_approval');
  assert.match(approvalOutcome.summary, /itemized preview of 1 Google Drive move\/rename/);
});
