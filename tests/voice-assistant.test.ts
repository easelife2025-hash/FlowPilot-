import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSpokenOutcomeSummary,
  formatSpokenApprovalPrompt,
  formatTextForSpeech,
  mapSpeechErrorMessage,
  mergeVoiceTranscript,
} from '@/lib/assistant/voice-speech';

test('mergeVoiceTranscript joins typed text, finalized speech, and interim speech cleanly', () => {
  assert.equal(
    mergeVoiceTranscript('Check my', 'emails from today', 'about invoices'),
    'Check my emails from today about invoices'
  );
  assert.equal(mergeVoiceTranscript('', 'Find my expense sheet', ''), 'Find my expense sheet');
  assert.equal(mergeVoiceTranscript('abc', 'def', 'ghi', 7), 'abc def');
});

test('formatTextForSpeech removes markdown syntax, code blocks, and raw URLs', () => {
  const input =
    '## Summary\n- Saved **Expense Tracker** at https://docs.google.com/spreadsheets/d/123\nSee [Open Sheet](https://docs.google.com/spreadsheets/d/123).';
  const spoken = formatTextForSpeech(input);
  assert.ok(!spoken.includes('**'));
  assert.ok(!spoken.includes('##'));
  assert.ok(!spoken.includes('https://'));
  assert.ok(spoken.includes('Expense Tracker'));
  assert.ok(spoken.includes('Open Sheet'));
});

test('formatSpokenApprovalPrompt describes single and multiple pending approvals', () => {
  const single = formatSpokenApprovalPrompt([
    {
      id: 'a1',
      stepNumber: 1,
      actionType: 'gmail_send_email',
      serviceId: 'gmail',
      label: 'Send Expense Tracker Email',
      summary: 'Send email',
      targetResource: 'user@example.com',
      riskLevel: 'high',
      status: 'pending',
    },
  ]);
  assert.match(single, /needs your approval/i);
  assert.match(single, /Send Expense Tracker Email/);

  const multi = formatSpokenApprovalPrompt([
    {
      id: 'a1',
      stepNumber: 1,
      actionType: 'gmail_send_email',
      serviceId: 'gmail',
      label: 'Send Sheet',
      summary: 'Send email',
      targetResource: 'a@example.com',
      riskLevel: 'high',
      status: 'pending',
    },
    {
      id: 'a2',
      stepNumber: 2,
      actionType: 'gmail_send_email',
      serviceId: 'gmail',
      label: 'Send Thank You',
      summary: 'Send follow-up',
      targetResource: 'a@example.com',
      riskLevel: 'medium',
      status: 'pending',
    },
  ]);
  assert.match(multi, /2 actions that need your approval/i);
});

test('buildSpokenOutcomeSummary prioritizes approval prompts and falls back cleanly on errors', () => {
  const approvalSpeech = buildSpokenOutcomeSummary({
    status: 'awaiting_approval',
    text: 'Prepared draft',
    approvals: [
      {
        id: 'a1',
        stepNumber: 1,
        actionType: 'gmail_send_email',
        serviceId: 'gmail',
        label: 'Send Invoice',
        summary: 'Send email',
        targetResource: 'billing@example.com',
        riskLevel: 'high',
        status: 'pending',
      },
    ],
  });
  assert.match(approvalSpeech, /Send Invoice/);

  const errorSpeech = buildSpokenOutcomeSummary({
    status: 'error',
    text: '',
  });
  assert.match(errorSpeech, /could not complete/i);
});

test('mapSpeechErrorMessage provides clear plain-language messages and ignores aborts', () => {
  assert.match(mapSpeechErrorMessage('not-allowed'), /permission/i);
  assert.match(mapSpeechErrorMessage('audio-capture'), /no microphone/i);
  assert.match(mapSpeechErrorMessage('no-speech'), /no speech/i);
  assert.match(mapSpeechErrorMessage('network'), /connection/i);
  assert.equal(mapSpeechErrorMessage('aborted'), '');
});
