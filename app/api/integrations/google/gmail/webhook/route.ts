import { NextRequest } from 'next/server';
import { getAdminFirestore } from '@/lib/server/firebase-admin';
import {
  fetchGmailHistoryDelta,
  resolveUidFromGmailAddress,
  verifyPubSubWebhookRequest,
} from '@/lib/server/engine/gmail-watch';
import {
  claimAndProcessQueue,
  enqueueWorkflowExecution,
} from '@/lib/server/engine/runner';
import { safeLogWarn, sanitizeErrorMessage } from '@/lib/server/redact';
import { enforceRateLimit, jsonSecure } from '@/lib/server/request-security';

export const runtime = 'nodejs';
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  const rate = enforceRateLimit(req, 'webhook');
  if (!rate.allowed) return rate.response;

  const auth = verifyPubSubWebhookRequest(req);
  if (!auth.configured) {
    return jsonSecure(
      {
        error:
          'Gmail Pub/Sub push webhook verification token is not configured. Background polling fallback remains active.',
      },
      { status: 503, extraHeaders: rate.headers }
    );
  }
  if (!auth.authorized) {
    return jsonSecure(
      { error: 'Unauthorized' },
      { status: 401, extraHeaders: rate.headers }
    );
  }

  const rawBody = (await req.json().catch(() => null)) as {
    message?: { data?: string; messageId?: string };
  } | null;

  const encodedData = rawBody?.message?.data;
  if (typeof encodedData !== 'string' || !encodedData.trim()) {
    return jsonSecure(
      { error: 'Invalid Pub/Sub push message payload.' },
      { status: 400, extraHeaders: rate.headers }
    );
  }

  let notification: { emailAddress?: string; historyId?: string | number } = {};
  try {
    const decoded = Buffer.from(encodedData, 'base64').toString('utf8');
    notification = JSON.parse(decoded) as {
      emailAddress?: string;
      historyId?: string | number;
    };
  } catch {
    return jsonSecure(
      { error: 'Malformed base64 Pub/Sub notification data.' },
      { status: 400, extraHeaders: rate.headers }
    );
  }

  const emailAddress = notification.emailAddress?.trim();
  if (!emailAddress) {
    return jsonSecure(
      { error: 'Missing emailAddress in Gmail Pub/Sub payload.' },
      { status: 400, extraHeaders: rate.headers }
    );
  }

  const uid = await resolveUidFromGmailAddress(emailAddress);
  if (!uid) {
    return jsonSecure(
      {
        ok: true,
        ignored: true,
        reason: 'No active Gmail watch registered for this mailbox.',
      },
      { status: 200, extraHeaders: rate.headers }
    );
  }

  const incomingHistoryId = notification.historyId
    ? String(notification.historyId)
    : String(Date.now());

  const delta = await fetchGmailHistoryDelta(uid, incomingHistoryId).catch(
    () => ({
      messageIds: [] as string[],
      latestHistoryId: incomingHistoryId,
      resetRequired: false,
    })
  );

  let workflowsSnap;
  try {
    const db = getAdminFirestore();
    workflowsSnap = await db
      .collection('users')
      .doc(uid)
      .collection('workflows')
      .where('status', '==', 'active')
      .get();
  } catch (err) {
    safeLogWarn(
      'gmail_webhook.workflows_lookup_failed',
      'Failed to query active workflows for Gmail webhook notification.',
      err
    );
    return jsonSecure(
      { error: sanitizeErrorMessage(err, 'Failed to process Gmail notification.') },
      { status: 500, extraHeaders: rate.headers }
    );
  }

  const fingerprintCursor = delta.latestHistoryId || incomingHistoryId;
  let enqueuedCount = 0;

  for (const wfDoc of workflowsSnap.docs) {
    const data = wfDoc.data() as {
      triggerType?: string;
      services?: unknown[];
      workflowPlan?: { triggerType?: string };
    };
    const triggerType =
      data.workflowPlan?.triggerType || data.triggerType || '';
    const usesGmail =
      triggerType.startsWith('gmail_') ||
      (Array.isArray(data.services) && data.services.includes('gmail'));

    if (!usesGmail) continue;

    try {
      const queued = await enqueueWorkflowExecution({
        uid,
        workflowId: wfDoc.id,
        triggerSource: 'gmail_push_notification',
        triggerFingerprint: `gmail-push:${fingerprintCursor}`,
      });
      if (queued.enqueued) {
        enqueuedCount += 1;
      }
    } catch (err) {
      safeLogWarn(
        'gmail_webhook.enqueue_skipped',
        `Skipped enqueueing workflow ${wfDoc.id} from Gmail push notification.`,
        err
      );
    }
  }

  if (enqueuedCount > 0) {
    try {
      await claimAndProcessQueue({ uid, maxJobs: 5 });
    } catch (err) {
      safeLogWarn(
        'gmail_webhook.queue_process_failed',
        'Immediate queue processing failed after Gmail webhook enqueue; background worker can retry.',
        err
      );
    }
  }

  return jsonSecure(
    {
      ok: true,
      enqueuedCount,
      deltaMessageCount: delta.messageIds.length,
      latestHistoryId: fingerprintCursor,
    },
    { status: 200, extraHeaders: rate.headers }
  );
}
