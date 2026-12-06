import assert from 'node:assert/strict';
import test from 'node:test';
import { extractGmailConstraintsFromText } from '../lib/automations/prompt-constraints.ts';
import {
  actionCreatesApprovalTask,
  isGmailAutoSendEnabled,
} from '../lib/automations/workflow-review.ts';
import { extractRequestedClosingLine } from '../lib/server/engine/gmail-intelligence.ts';
import {
  isInboundEligibleMessage,
  messageMatchesGmailCriteria,
} from '../lib/server/engine/google-executor.ts';
import { summarizeWorkflowExecutionOutcome } from '../lib/server/engine/runner.ts';
import type { FetchedGmailItem } from '../lib/server/engine/types.ts';

function makeGmailItem(overrides: Partial<FetchedGmailItem> = {}): FetchedGmailItem {
  return {
    id: 'msg-1',
    threadId: 'thread-1',
    subject: 'Special Offer This Week',
    from: 'Deals Team <deals@shop.example.com>',
    replyTo: 'support@shop.example.com',
    to: 'user@gmail.com',
    dateHeader: 'Fri, 05 Dec 2026 10:00:00 +0000',
    internalDateMs: Date.now(),
    snippet: 'Save 30% on your annual plan.',
    bodyText: 'Save 30% on your annual plan before Friday.',
    labelIds: ['INBOX', 'UNREAD', 'CATEGORY_PROMOTIONS'],
    isImportant: false,
    isUnread: true,
    attachments: [],
    ...overrides,
  };
}

test('extractGmailConstraintsFromText parses both real user auto-reply prompts accurately', () => {
  const promptOne =
    'Write an polite reply to every email at the time it arrives and send it automatically. Reply with the same language the email arrived on my gmail.';
  const c1 = extractGmailConstraintsFromText(promptOne);
  assert.equal(c1.autoSend, true);
  assert.equal(c1.allMatching, true);
  assert.equal(c1.senderFilter, undefined);
  assert.equal(c1.categoryFilter, undefined);

  const promptTwo =
    'Write an email only for promotional emails by politely giving answer and than ask any one tough question to them according to their email. And automatically send them and atlast write By regarding Durvank. Send and reply instantly at the time it arrives.';
  const c2 = extractGmailConstraintsFromText(promptTwo);
  assert.equal(c2.autoSend, true);
  assert.equal(c2.allMatching, true);
  assert.equal(c2.categoryFilter, 'promotions');
  assert.equal(c2.senderFilter, undefined);
});

test('extractRequestedClosingLine preserves requested signature phrase verbatim', () => {
  const promptTwo =
    'Write an email only for promotional emails by politely giving answer and than ask any one tough question to them according to their email. And automatically send them and atlast write By regarding Durvank. Send and reply instantly at the time it arrives.';
  assert.equal(extractRequestedClosingLine(promptTwo), 'By regarding Durvank');
});

test('auto-send Gmail action does not create blocking approval tasks while draft and manual send do', () => {
  const autoSendAction = {
    actionType: 'gmail_send_email' as const,
    description: 'Send polite reply automatically when an email arrives.',
    config: { autoSend: true, applyToAllMatched: true },
  };
  assert.equal(isGmailAutoSendEnabled(autoSendAction), true);
  assert.equal(actionCreatesApprovalTask(autoSendAction), false);

  const manualSendAction = {
    actionType: 'gmail_send_email' as const,
    description: 'Prepare reply and confirm before sending.',
    config: { autoSend: false },
  };
  assert.equal(isGmailAutoSendEnabled(manualSendAction), false);
  assert.equal(actionCreatesApprovalTask(manualSendAction), true);

  const draftAction = {
    actionType: 'gmail_create_draft' as const,
    description: 'Create draft replies for review.',
    config: { draftsPerMessage: 2 },
  };
  assert.equal(isGmailAutoSendEnabled(draftAction), false);
  assert.equal(actionCreatesApprovalTask(draftAction), true);
});

test('messageMatchesGmailCriteria filters CATEGORY_PROMOTIONS and ignores non-promotional mail', () => {
  const promoMsg = makeGmailItem({
    labelIds: ['INBOX', 'CATEGORY_PROMOTIONS'],
  });
  const primaryMsg = makeGmailItem({
    id: 'msg-2',
    labelIds: ['INBOX', 'CATEGORY_PERSONAL'],
  });

  assert.equal(
    messageMatchesGmailCriteria(promoMsg, { categoryFilter: 'promotions' }),
    true
  );
  assert.equal(
    messageMatchesGmailCriteria(primaryMsg, { categoryFilter: 'promotions' }),
    false
  );
});

test('isInboundEligibleMessage prevents self-reply loops, bounce loops, and SENT/DRAFT echoes', () => {
  assert.equal(
    isInboundEligibleMessage(makeGmailItem(), 'user@gmail.com'),
    true
  );
  assert.equal(
    isInboundEligibleMessage(
      makeGmailItem({ from: 'user@gmail.com', replyTo: 'user@gmail.com' }),
      'user@gmail.com'
    ),
    false
  );
  assert.equal(
    isInboundEligibleMessage(
      makeGmailItem({ from: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>' }),
      'user@gmail.com'
    ),
    false
  );
  assert.equal(
    isInboundEligibleMessage(
      makeGmailItem({ labelIds: ['SENT'] }),
      'user@gmail.com'
    ),
    false
  );
  assert.equal(
    isInboundEligibleMessage(
      makeGmailItem({ labelIds: ['DRAFT'] }),
      'user@gmail.com'
    ),
    false
  );
});

test('summarizeWorkflowExecutionOutcome reports accurate statuses for 0 matches, approval tasks, and sent replies', () => {
  const noMatches = summarizeWorkflowExecutionOutcome({
    workflowName: 'Promotional Auto Reply',
    stepsCount: 1,
    stepsSucceeded: 1,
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
  });
  assert.equal(noMatches.finalStatus, 'skipped');
  assert.match(noMatches.summary, /No new matching emails found/i);

  const needsApproval = summarizeWorkflowExecutionOutcome({
    workflowName: 'Trustmrr Drafts',
    stepsCount: 1,
    stepsSucceeded: 0,
    stepsSkipped: 0,
    totalItemsProcessed: 0,
    attemptNumber: 1,
    maxAttempts: 3,
    awaitingApproval: true,
    failureError: null,
    hasMeaningfulOutput: false,
    isGmailTriggeredOrSearch: true,
    sentMessages: [],
    pendingApprovalCount: 2,
  });
  assert.equal(needsApproval.finalStatus, 'awaiting_approval');
  assert.match(needsApproval.summary, /^Needs approval:/);

  const sentOk = summarizeWorkflowExecutionOutcome({
    workflowName: 'Every Email Reply',
    stepsCount: 1,
    stepsSucceeded: 1,
    stepsSkipped: 0,
    totalItemsProcessed: 2,
    attemptNumber: 1,
    maxAttempts: 3,
    awaitingApproval: false,
    failureError: null,
    hasMeaningfulOutput: true,
    isGmailTriggeredOrSearch: true,
    sentMessages: [
      { id: 's1', to: 'alice@example.com', subject: 'Re: Hi' },
      { id: 's2', to: 'bob@example.com', subject: 'Re: Quote' },
    ],
    pendingApprovalCount: 0,
  });
  assert.equal(sentOk.finalStatus, 'succeeded');
  assert.match(sentOk.summary, /Sent 2 Gmail replies automatically to alice@example.com, bob@example.com/i);
});
