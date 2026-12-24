import type {
  AssistantApprovalRequest,
  AssistantMessage,
} from '@/lib/assistant/types';

export interface SpeechLanguageOption {
  code: string;
  label: string;
}

export const SUPPORTED_VOICE_LANGUAGES: readonly SpeechLanguageOption[] = [
  { code: 'auto', label: 'Device default' },
  { code: 'en-US', label: 'English (US)' },
  { code: 'en-IN', label: 'English (India)' },
  { code: 'en-GB', label: 'English (UK)' },
  { code: 'hi-IN', label: 'Hindi' },
  { code: 'mr-IN', label: 'Marathi' },
  { code: 'ta-IN', label: 'Tamil' },
  { code: 'te-IN', label: 'Telugu' },
  { code: 'gu-IN', label: 'Gujarati' },
  { code: 'es-ES', label: 'Spanish' },
  { code: 'fr-FR', label: 'French' },
  { code: 'de-DE', label: 'German' },
] as const;

export interface SpeechCapabilities {
  recognitionSupported: boolean;
  synthesisSupported: boolean;
}

export interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: {
      isFinal: boolean;
      length: number;
      [index: number]: {
        transcript: string;
        confidence: number;
      };
    };
  };
}

export interface SpeechRecognitionErrorEventLike {
  error: string;
  message?: string;
}

export interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

export type SpeechRecognitionConstructor = new () => SpeechRecognitionLike;

export function getSpeechRecognitionConstructor(): SpeechRecognitionConstructor | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionConstructor;
    webkitSpeechRecognition?: SpeechRecognitionConstructor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

export function detectSpeechCapabilities(): SpeechCapabilities {
  if (typeof window === 'undefined') {
    return { recognitionSupported: false, synthesisSupported: false };
  }
  return {
    recognitionSupported: getSpeechRecognitionConstructor() !== null,
    synthesisSupported:
      typeof window.speechSynthesis !== 'undefined' &&
      typeof window.SpeechSynthesisUtterance !== 'undefined',
  };
}

export function resolveRecognitionLanguage(selectedCode: string): string {
  if (selectedCode && selectedCode !== 'auto') {
    return selectedCode;
  }
  if (typeof navigator !== 'undefined' && typeof navigator.language === 'string') {
    const trimmed = navigator.language.trim();
    if (trimmed) return trimmed;
  }
  return 'en-US';
}

export function mergeVoiceTranscript(
  baseText: string,
  finalSegment: string,
  interimSegment: string,
  maxLength = 2000
): string {
  const parts = [baseText.trim(), finalSegment.trim(), interimSegment.trim()].filter(
    (part) => part.length > 0
  );
  const combined = parts.join(' ').replace(/\s+/g, ' ').trim();
  if (combined.length <= maxLength) return combined;
  return combined.slice(0, maxLength);
}

export function mapSpeechErrorMessage(errorCode: string): string {
  switch (errorCode) {
    case 'not-allowed':
    case 'service-not-allowed':
      return 'Microphone access was blocked. Allow microphone permission in your browser settings and try again.';
    case 'audio-capture':
      return 'No microphone was found on this device. Connect or enable a microphone and try again.';
    case 'no-speech':
      return 'No speech was detected. Tap the microphone and speak clearly.';
    case 'network':
      return 'Speech recognition could not reach the browser speech service. Check your internet connection and try again.';
    case 'language-not-supported':
      return 'The selected speech language is not supported by this browser. Try switching to Device default or English.';
    case 'aborted':
      return '';
    default:
      return 'Voice input stopped unexpectedly. Please try again or type your request.';
  }
}

export function formatTextForSpeech(raw: string, maxChars = 480): string {
  if (!raw) return '';
  let text = raw
    // Remove code blocks and inline backticks
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    // Replace markdown links with just their label
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1')
    // Remove raw URLs so speech synthesis doesn't read them character by character
    .replace(/https?:\/\/\S+/g, 'link')
    // Strip markdown heading/list/emphasis markers
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/[*_~]+/g, '')
    // Normalize line breaks into clean pauses
    .replace(/\r?\n+/g, '. ')
    .replace(/\s+/g, ' ')
    .replace(/\.\s*\./g, '.')
    .trim();

  if (text.length > maxChars) {
    const sliced = text.slice(0, maxChars);
    const lastBoundary = Math.max(
      sliced.lastIndexOf('. '),
      sliced.lastIndexOf('! '),
      sliced.lastIndexOf('? ')
    );
    text =
      lastBoundary >= 100
        ? sliced.slice(0, lastBoundary + 1)
        : `${sliced.trimEnd()}…`;
  }
  return text;
}

export function formatSpokenApprovalPrompt(
  approvals: readonly AssistantApprovalRequest[]
): string {
  const pending = approvals.filter((a) => a.status === 'pending');
  if (pending.length === 0) return '';
  if (pending.length === 1) {
    const item = pending[0];
    return formatTextForSpeech(
      `I prepared an action that needs your approval: ${item.label}. Please review and tap Approve on screen before I run it.`
    );
  }
  const labels = pending
    .slice(0, 3)
    .map((item) => item.label)
    .join(', ');
  return formatTextForSpeech(
    `I prepared ${pending.length} actions that need your approval, including ${labels}. Please review and approve them on screen.`
  );
}

export function buildSpokenOutcomeSummary(
  msg: Pick<AssistantMessage, 'status' | 'text' | 'approvals' | 'results' | 'outcome'>
): string {
  if (msg.status === 'awaiting_approval' && msg.approvals && msg.approvals.length > 0) {
    const approvalPrompt = formatSpokenApprovalPrompt(msg.approvals);
    if (approvalPrompt) return approvalPrompt;
  }

  const baseText = formatTextForSpeech(msg.text || '');
  if (baseText) return baseText;

  if (msg.status === 'error') {
    return 'I could not complete that request. Please check the error message on screen.';
  }

  if (msg.outcome && msg.outcome.incomplete.length > 0) {
    return formatTextForSpeech(
      `Some items still need attention: ${msg.outcome.incomplete[0]}.`
    );
  }

  const resultCount = msg.results?.length ?? 0;
  if (resultCount > 0) {
    return `Done. I verified ${resultCount} ${resultCount === 1 ? 'result' : 'results'} on screen.`;
  }

  return '';
}
