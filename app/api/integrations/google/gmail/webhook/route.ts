import { NextRequest, NextResponse } from 'next/server';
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

export const runtime = 'nodejs';
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  const auth = verifyPubSubWebhookRequest(req);
  if (!auth.configured) {
    return NextResponse.json(
      {
        error:
          'Gmail Pub/Sub push webhook verification token is not configured (GMAIL_PUBSUB_VERIFICATION_TOKEN). Background polling fallback remains active.',
      },
      { status: 503 }
    );
  }
  if (!auth.authorized) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const rawBody = (await req.json().catch(() => null)) as {
    message?: { data?: string; messageId?: string };
  } | null;

  const encodedData = rawBody?.message?.data;
  if (typeof encodedData !== 'string' || !encodedData.trim()) {
    return NextResponse.json(
      { error: 'Invalid Pub/Sub push message payload.' },
      { status: 400 }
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
    return NextResponse.json(
      { error: 'Malformed base64 Pub/Sub notification data.' },
      { status: 400 }
    );
  }

  const emailAddress = notification.emailAddress?.trim();
  if (!emailAddress) {
    return NextResponse.json(
      { error: 'Missing emailAddress in Gmail Pub/Sub payload.' },
      { status: 400 }
    );
  }

  const uid = await resolveUidFromGmailAddress(emailAddress);
  if (!uid) {
    return NextResponse.json(
      {
        ok: true,
        ignored: true,
        reason: 'No active Gmail watch registered for this mailbox.',
      },
      { status: 200 }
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

  const db = getAdminFirestore();
  const workflowsSnap = await db
    .collection('users')
    .doc(uid)
    .collection('workflows')
    .where('status', '==', 'active')
    .get();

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
    } catch {
      // Skip ineligible workflow while keeping webhook 200 healthy
    }
  }

  if (enqueuedCount > 0) {
    await claimAndProcessQueue({ uid, maxJobs: 5 }).catch(() => {});
  }

  return NextResponse.json(
    {
      ok: true,
      uid,
      enqueuedCount,
      deltaMessageCount: delta.messageIds.length,
      latestHistoryId: fingerprintCursor,
    },
    { status: 200 }
  );
}
