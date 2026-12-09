import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseDriveOrganizationRules,
  serializeDriveOrganizationRule,
} from '../lib/engine/drive-types.ts';
import { hasSatisfiedGoogleScope } from '../lib/integrations/google/catalog.ts';
import {
  buildDeterministicSuggestedFilename,
  buildDriveCompletionNarrative,
  classifyDriveDocumentsWithGemini,
  createEmptyDriveReport,
  detectDriveDuplicates,
  evaluateDriveOrganizationRules,
  executeApprovedDriveOperations,
  identifyDriveFileCategory,
  identifyOldOrUnusedDriveFiles,
  parseClassificationFolderMapping,
  planDriveOperations,
  preflightDestinationFoldersAndDuplicates,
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
import {
  executeAuthoritativeActionStep,
  resolveAttachmentTargetFolderName,
  resolveSenderFolderNameFromHeader,
} from '../lib/server/engine/google-executor.ts';
import { evaluateActionBranch } from '../lib/server/engine/condition-evaluator.ts';
import { computeMissingScopesByService } from '../lib/automations/workflow-review.ts';
import { validateAndBuildWorkflowSpec } from '../lib/server/workflow-schema-validator.ts';
import { repairCandidateFromPrompt } from '../lib/server/automation-planner.ts';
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

test('repairCandidateFromPrompt maps Drive PDF classification prompt strictly to Google Drive pipeline', () => {
  const prompt =
    'Whenever I upload a new PDF, identify whether it is an invoice, receipt, contract or report and move it to the appropriate folder.';

  const repaired = repairCandidateFromPrompt(
    {
      workflowName: 'PDF Auto Classifier',
      instructionSummary: prompt,
      triggerType: 'drive_file_added',
      triggerConfigEntries: [],
      conditions: [],
      requiredGoogleIntegrations: ['drive', 'gmail'],
      orderedActions: [],
      destinationResources: [],
      scheduleMode: 'event_driven',
      scheduleIntervalLabel: 'When triggered',
      scheduleFrequencySummary: 'Runs when new PDFs appear.',
    },
    prompt
  );

  assert.deepEqual(repaired.requiredGoogleIntegrations, ['drive']);
  assert.equal(repaired.triggerType, 'drive_file_added');
  assert.deepEqual(
    (repaired.orderedActions ?? []).map((a) => a.actionType),
    [
      'drive_search_files',
      'drive_read_and_analyze_files',
      'drive_classify_documents',
      'drive_detect_duplicates',
      'drive_organize_or_rename_file',
    ]
  );

  const validated = validateAndBuildWorkflowSpec(repaired);
  assert.deepEqual(validated.requiredGoogleIntegrations, ['drive']);
  const classifyStep = validated.orderedActions.find(
    (a) => a.actionType === 'drive_classify_documents'
  );
  assert.equal(classifyStep?.config.askWhenUncertain, true);
  assert.match(String(classifyStep?.config.classificationFolders), /invoice=Invoices/i);
});

test('AI classification, duplicate preflight, folder permissions, and user clarification execute safely with zero deletes', async () => {
  const files: FetchedDriveItem[] = [
    makeDriveItem({
      id: 'pdf-inv',
      name: 'acme_bill.pdf',
      sha256Checksum: 'sha-inv-1',
      contentPreview: 'Invoice #2026-44 Total Due $490.00',
    }),
    makeDriveItem({
      id: 'pdf-uncertain',
      name: 'scan_09.pdf',
      sha256Checksum: 'sha-scan-9',
      contentPreview: 'Handwritten memo page 1',
    }),
    makeDriveItem({
      id: 'pdf-dup-dest',
      name: 'coffee_receipt_copy.pdf',
      sha256Checksum: 'sha-already-in-receipts',
      contentPreview: 'Receipt $14.50',
    }),
    makeDriveItem({
      id: 'pdf-readonly-folder',
      name: 'Q3_Report.pdf',
      sha256Checksum: 'sha-report-1',
      contentPreview: 'Quarterly Financial Performance Report',
    }),
  ];

  const { folderMapping } = parseClassificationFolderMapping(
    'invoice, receipt, contract, report',
    'invoice=Invoices; receipt=Receipts; contract=Contracts; report=Reports'
  );

  const classifications = await classifyDriveDocumentsWithGemini(files, {
    categories: 'invoice, receipt, contract, report',
    classificationFolders:
      'invoice=Invoices; receipt=Receipts; contract=Contracts; report=Reports',
    askWhenUncertain: true,
    confidenceThreshold: 0.72,
    classifierOverride: async () => [
      {
        fileId: 'pdf-inv',
        category: 'invoice',
        confidenceScore: 0.96,
        uncertain: false,
        summary: 'Acme Corp invoice #2026-44.',
      },
      {
        fileId: 'pdf-uncertain',
        category: 'uncertain',
        confidenceScore: 0.41,
        uncertain: true,
        uncertaintyReason: 'Ambiguous scan; could be receipt or report.',
        candidateCategories: ['receipt', 'report', 'invoice'],
        summary: 'Unclear scanned document.',
      },
      {
        fileId: 'pdf-dup-dest',
        category: 'receipt',
        confidenceScore: 0.91,
        uncertain: false,
        summary: 'Coffee shop receipt.',
      },
      {
        fileId: 'pdf-readonly-folder',
        category: 'report',
        confidenceScore: 0.93,
        uncertain: false,
        summary: 'Q3 performance report.',
      },
    ],
  });

  assert.equal(classifications[0].documentCategory, 'invoice');
  assert.equal(classifications[0].suggestedFolder, 'Invoices');
  assert.equal(classifications[1].uncertain, true);
  assert.equal(classifications[1].documentCategory, 'uncertain');

  const initialPlanned = planDriveOperations({
    files,
    rules: [],
    classifications,
    duplicateGroups: [],
    folderMapping,
    askWhenUncertain: true,
    skipDuplicates: true,
    respectOwnership: true,
  });

  const methodsCalled: string[] = [];
  const patchedIds: string[] = [];
  const apiFetch = async (req: DriveApiFetchRequest) => {
    methodsCalled.push(req.method ?? 'GET');
    if ((req.method ?? 'GET') === 'GET') {
      const q = new URL(req.url).searchParams.get('q') ?? '';
      if (q.includes("'Invoices'")) {
        return new Response(
          JSON.stringify({
            files: [{ id: 'dir-invoices', name: 'Invoices', capabilities: { canAddChildren: true } }],
          }),
          { status: 200 }
        );
      }
      if (q.includes("'Receipts'")) {
        return new Response(
          JSON.stringify({
            files: [{ id: 'dir-receipts', name: 'Receipts', capabilities: { canAddChildren: true } }],
          }),
          { status: 200 }
        );
      }
      if (q.includes("'Reports'")) {
        return new Response(
          JSON.stringify({
            files: [{ id: 'dir-reports', name: 'Reports', capabilities: { canAddChildren: false } }],
          }),
          { status: 200 }
        );
      }
      if (q.includes("'dir-receipts' in parents")) {
        return new Response(
          JSON.stringify({
            files: [
              {
                id: 'existing-rec-1',
                name: 'coffee_receipt.pdf',
                sha256Checksum: 'sha-already-in-receipts',
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    }
    if (req.method === 'PATCH') {
      const m = req.url.match(/\/files\/([^?]+)/);
      if (m) patchedIds.push(m[1]);
      return new Response(JSON.stringify({ id: m?.[1] || 'ok' }), { status: 200 });
    }
    throw new Error(`Unexpected method ${req.method}`);
  };

  const preflight = await preflightDestinationFoldersAndDuplicates(apiFetch, {
    files,
    plannedOperations: initialPlanned,
    classifications,
  });

  const byId = new Map(preflight.plannedOperations.map((o) => [o.fileId, o]));
  assert.equal(byId.get('pdf-inv')?.actionKind, 'move');
  assert.equal(byId.get('pdf-uncertain')?.actionKind, 'needs_clarification');
  assert.equal(byId.get('pdf-dup-dest')?.actionKind, 'skip_duplicate');
  assert.equal(byId.get('pdf-readonly-folder')?.actionKind, 'skip_permission');

  // Execute before user resolves uncertain file: only pdf-inv moves, uncertain stays pending!
  const firstRun = await executeApprovedDriveOperations(
    apiFetch,
    preflight.plannedOperations
  );
  assert.deepEqual(patchedIds, ['pdf-inv']);
  assert.equal(firstRun.pendingClarification.length, 1);
  assert.equal(firstRun.skippedDuplicates.length, 1);
  assert.equal(firstRun.skippedPermission.length, 1);

  // Now simulate user resolving pdf-uncertain -> Contract (Contracts folder)
  const resolvedPlanned = planDriveOperations({
    files,
    rules: [],
    classifications,
    duplicateGroups: [],
    userDecisions: {
      'pdf-uncertain': {
        fileId: 'pdf-uncertain',
        action: 'assign',
        category: 'contract',
        targetFolder: 'Contracts',
        decidedAtMs: Date.now(),
      },
    },
    folderMapping,
    askWhenUncertain: true,
    skipDuplicates: true,
  });
  const resolvedUncertain = resolvedPlanned.find((o) => o.fileId === 'pdf-uncertain');
  assert.equal(resolvedUncertain?.actionKind, 'move');
  assert.equal(resolvedUncertain?.targetFolderName, 'Contracts');
  assert.equal(methodsCalled.includes('DELETE'), false);

  const report = createEmptyDriveReport();
  report.searchedCount = 4;
  report.fileTypesIdentified = { pdf: 4 };
  report.classifications = preflight.classifications;
  report.duplicateSkippedCount = 1;
  report.skippedPermissionCount = 1;
  report.appliedCount = 1;

  const narrative = buildDriveCompletionNarrative({
    report,
    appliedOperations: firstRun.applied,
    status: 'succeeded',
  });
  assert.match(narrative, /Checked 4 Drive files/i);
  assert.match(narrative, /organised 1 file/i);
  assert.match(narrative, /skipped 1 duplicate \(no files deleted\)/i);
  assert.match(narrative, /skipped 1 item due to Drive permissions/i);
});

test('30. planDriveOperations and narrative handle user_skipped and mixed uncertain decisions cleanly', () => {
  const files = [
    makeDriveItem({ id: 'pdf-a', name: 'mystery_1.pdf' }),
    makeDriveItem({ id: 'pdf-b', name: 'mystery_2.pdf' }),
  ];
  const classifications = [
    {
      fileId: 'pdf-a',
      fileName: 'mystery_1.pdf',
      mimeType: 'application/pdf',
      fileCategory: 'pdf' as const,
      documentCategory: 'uncertain',
      confidenceScore: 0.41,
      confidenceLevel: 'low' as const,
      uncertain: true,
      candidateCategories: ['invoice', 'receipt'],
      summary: 'Partial text only',
      reasoning: 'Partial text only',
      usedAi: false,
    },
    {
      fileId: 'pdf-b',
      fileName: 'mystery_2.pdf',
      mimeType: 'application/pdf',
      fileCategory: 'pdf' as const,
      documentCategory: 'uncertain',
      confidenceScore: 0.35,
      confidenceLevel: 'low' as const,
      uncertain: true,
      candidateCategories: ['contract', 'report'],
      summary: 'Ambiguous cover sheet',
      reasoning: 'Ambiguous cover sheet',
      usedAi: false,
    },
  ];
  const { folderMapping } = parseClassificationFolderMapping(
    ['invoice', 'receipt', 'contract', 'report'],
    'invoice:Invoices,receipt:Receipts,contract:Contracts,report:Reports'
  );

  const planned = planDriveOperations({
    files,
    rules: [],
    classifications,
    duplicateGroups: [],
    userDecisions: {
      'pdf-a': {
        fileId: 'pdf-a',
        action: 'skip',
        decidedAtMs: Date.now(),
      },
    },
    folderMapping,
    askWhenUncertain: true,
  });

  const opA = planned.find((o) => o.fileId === 'pdf-a');
  const opB = planned.find((o) => o.fileId === 'pdf-b');
  assert.equal(opA?.actionKind, 'noop');
  assert.equal(opA?.userDecision, 'skip');
  assert.equal(opB?.actionKind, 'needs_clarification');

  const report = createEmptyDriveReport();
  report.searchedCount = 2;
  report.plannedOperations = planned;
  report.uncertainCount = 1;

  const narrative = buildDriveCompletionNarrative({
    report,
    appliedOperations: [],
    status: 'succeeded',
  });
  assert.match(narrative, /made no file changes/i);
  assert.match(narrative, /left 1 file in place as you chose/i);
  assert.match(narrative, /1 uncertain file left unchanged/i);
});

test('31. computeMissingScopesByService detects missing full drive scope for move/organize workflows', () => {
  const mkConn = (
    serviceId: 'gmail' | 'drive' | 'sheets' | 'calendar',
    status: 'connected' | 'not_connected',
    grantedScopes: string[] = []
  ) => ({
    serviceId,
    status,
    selectedAutomationIds: [],
    grantedScopes,
    hasRefreshToken: status === 'connected',
  });

  const driveOnlyPartial = computeMissingScopesByService(
    ['drive'],
    [
      {
        stepNumber: 1,
        actionType: 'drive_organize_or_rename_file',
        serviceId: 'drive',
        label: 'Organise or rename Drive files',
        description: 'Move categorized PDFs to destination folders',
        config: {},
      },
    ],
    'drive_file_added',
    {
      gmail: mkConn('gmail', 'not_connected'),
      drive: mkConn('drive', 'connected', [
        'https://www.googleapis.com/auth/drive.metadata.readonly',
        'https://www.googleapis.com/auth/drive.file',
      ]),
      sheets: mkConn('sheets', 'not_connected'),
      calendar: mkConn('calendar', 'not_connected'),
    }
  );
  assert.ok((driveOnlyPartial.drive ?? []).includes('drive'));

  const driveFull = computeMissingScopesByService(
    ['drive'],
    [
      {
        stepNumber: 1,
        actionType: 'drive_organize_or_rename_file',
        serviceId: 'drive',
        label: 'Organise or rename Drive files',
        description: 'Move categorized PDFs to destination folders',
        config: {},
      },
    ],
    'drive_file_added',
    {
      gmail: mkConn('gmail', 'not_connected'),
      drive: mkConn('drive', 'connected', [
        'https://www.googleapis.com/auth/drive',
      ]),
      sheets: mkConn('sheets', 'not_connected'),
      calendar: mkConn('calendar', 'not_connected'),
    }
  );
  assert.deepEqual(driveFull.drive, []);
});

test('32. drive_search_files preserves filtered drive_file_added results and prevents re-processing 0-match scans', async () => {
  const spec = validateAndBuildWorkflowSpec({
    workflowName: 'Auto-Classify PDFs',
    instructionSummary:
      'Whenever I upload a new PDF, identify whether it is an invoice, receipt, contract or report and move it to the appropriate folder.',
    triggerType: 'drive_file_added',
    triggerConfigEntries: [{ key: 'fileTypes', value: 'pdf' }],
    conditions: ['PDF files only'],
    requiredGoogleIntegrations: ['drive'],
    orderedActions: [
      {
        actionType: 'drive_search_files',
        description: 'Scan Drive for unhandled PDFs.',
        configEntries: [{ key: 'fileTypes', value: 'pdf' }],
      },
      {
        actionType: 'drive_classify_documents',
        description: 'Classify PDFs.',
        configEntries: [],
      },
    ],
    destinationResources: [
      {
        serviceId: 'drive',
        resourceType: 'Google Drive folder',
        targetName: 'Invoices, Receipts, Contracts, Reports',
        detail: 'Destination folders',
      },
    ],
    scheduleMode: 'event_driven',
    scheduleIntervalLabel: 'When triggered',
    scheduleFrequencySummary: 'Runs when new PDFs appear.',
  });

  const emptyAfterTriggerCtx = {
    executionId: 'exec-empty-trigger',
    uid: 'user-1',
    workflowId: 'wf-drive-1',
    workflowName: 'Auto-Classify PDFs',
    spec,
    approvedSensitiveCategories: new Set(),
    approvedTaskActionKeys: new Set(),
    accountEmails: {},
    triggerSource: 'event_trigger_scan',
    triggerMatchedCount: 0,
    gmailMessages: [],
    followupCandidates: [],
    sentMessages: [],
    driveTriggerScanned: true,
    driveFiles: [],
    driveSharedDrivesCount: 1,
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
    sheetsUpdatedRows: 0,
    classifications: [],
    detectedDuplicates: [],
    detectedConflicts: [],
    pendingApprovalTasksCreated: [],
    summaryNotes: [],
  } as unknown as WorkflowExecutionContext;

  // Should reuse the empty filtered trigger scan without hitting Google OAuth/Drive API again
  const searchOutcome = await executeAuthoritativeActionStep(
    spec.orderedActions[0],
    emptyAfterTriggerCtx,
    'idem-step-1'
  );
  assert.equal(searchOutcome.outcomeStatus, 'succeeded');
  assert.equal(searchOutcome.itemsProcessed, 0);
  assert.equal(emptyAfterTriggerCtx.driveFiles.length, 0);

  // Downstream classify step is immediately skipped by condition evaluator
  const branchDecision = evaluateActionBranch(
    spec.orderedActions[1],
    emptyAfterTriggerCtx
  );
  assert.equal(branchDecision.shouldExecute, false);

  // Checkpoint serialization & restore preserves driveTriggerScanned
  const checkpoint = buildSanitizedCheckpoint(emptyAfterTriggerCtx);
  assert.equal(checkpoint.driveTriggerScanned, true);
  const restored = {
    ...emptyAfterTriggerCtx,
    driveTriggerScanned: false,
  } as WorkflowExecutionContext;
  restoreContextFromCheckpoint(restored, checkpoint);
  assert.equal(restored.driveTriggerScanned, true);
});

test('33. resolveSenderFolderNameFromHeader and resolveAttachmentTargetFolderName file client attachments into sender-named Drive folders', () => {
  assert.equal(
    resolveSenderFolderNameFromHeader('Acme Architecture <billing@acme.io>'),
    'Acme Architecture'
  );
  assert.equal(
    resolveSenderFolderNameFromHeader('rohan.sharma@northstar.co'),
    'Rohan Sharma'
  );
  assert.equal(
    resolveSenderFolderNameFromHeader('info@horizonbuild.com'),
    'horizonbuild.com'
  );

  // Uses sender's name when instruction asks for a folder named after the sender
  assert.equal(
    resolveAttachmentTargetFolderName({
      fromHeader: '"Priya Patel" <priya@clientcorp.com>',
      defaultFolderName: 'Client Attachments',
      instructionSummary:
        'When an email arrives with PDF or spreadsheet attachments from a project client, file them into the matching Drive folder named after the sender.',
      workflowName: 'Automated Client Attachment Filing to Drive By Sender Name Folder',
    }),
    'Priya Patel'
  );

  // Substitutes explicit {sender} templates when configured
  assert.equal(
    resolveAttachmentTargetFolderName({
      fromHeader: 'Marcus Vance <marcus@studio.io>',
      defaultFolderName: 'Clients/{sender}',
    }),
    'Clients/Marcus Vance'
  );

  // Preserves static folder name for standard invoice workflows
  assert.equal(
    resolveAttachmentTargetFolderName({
      fromHeader: 'Stripe <receipts@stripe.com>',
      defaultFolderName: 'Finance Invoices',
      instructionSummary: 'Save PDF invoices from Gmail into Finance Invoices folder.',
    }),
    'Finance Invoices'
  );
});



