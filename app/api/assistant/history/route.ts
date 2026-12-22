import { NextRequest } from 'next/server';
import {
  deleteAssistantConversation,
  getAssistantConversation,
  listAssistantConversations,
  listAssistantExecutions,
} from '@/lib/server/assistant/history-store';
import { jsonSecure, requireApiSession } from '@/lib/server/request-security';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'api_read' });
  if (!auth.ok) return auth.response;
  const { session, rateLimitHeaders } = auth;

  const conversationId = req.nextUrl.searchParams.get('conversationId')?.trim() || '';
  if (conversationId) {
    if (!/^[a-zA-Z0-9_-]{2,100}$/.test(conversationId)) {
      return jsonSecure(
        { error: 'Invalid conversation ID.' },
        { status: 400, extraHeaders: rateLimitHeaders }
      );
    }
    const [conversation, executions] = await Promise.all([
      getAssistantConversation(session.uid, conversationId),
      listAssistantExecutions(session.uid, { conversationId, limit: 40 }),
    ]);
    if (!conversation) {
      return jsonSecure(
        { error: 'Conversation not found.' },
        { status: 404, extraHeaders: rateLimitHeaders }
      );
    }
    return jsonSecure(
      { conversation, executions },
      { status: 200, extraHeaders: rateLimitHeaders }
    );
  }

  const [conversations, executions] = await Promise.all([
    listAssistantConversations(session.uid, 30),
    listAssistantExecutions(session.uid, { limit: 40 }),
  ]);

  return jsonSecure(
    { conversations, executions },
    { status: 200, extraHeaders: rateLimitHeaders }
  );
}

export async function DELETE(req: NextRequest) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'api_write' });
  if (!auth.ok) return auth.response;
  const { session, rateLimitHeaders } = auth;

  const conversationId = req.nextUrl.searchParams.get('conversationId')?.trim() || '';
  if (!/^[a-zA-Z0-9_-]{2,100}$/.test(conversationId)) {
    return jsonSecure(
      { error: 'Invalid conversation ID.' },
      { status: 400, extraHeaders: rateLimitHeaders }
    );
  }

  await deleteAssistantConversation(session.uid, conversationId);
  return jsonSecure(
    { deleted: true, conversationId },
    { status: 200, extraHeaders: rateLimitHeaders }
  );
}
