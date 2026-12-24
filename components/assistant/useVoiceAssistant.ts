'use client';

import * as React from 'react';
import {
  detectSpeechCapabilities,
  formatTextForSpeech,
  getSpeechRecognitionConstructor,
  mapSpeechErrorMessage,
  mergeVoiceTranscript,
  resolveRecognitionLanguage,
  type SpeechRecognitionLike,
} from '@/lib/assistant/voice-speech';

const STORAGE_KEY_SPEAK_REPLIES = 'flowpilot.assistant.voice.speakReplies';
const STORAGE_KEY_AUTO_SEND = 'flowpilot.assistant.voice.autoSend';
const STORAGE_KEY_LANGUAGE = 'flowpilot.assistant.voice.language';

const prefListeners = new Set<() => void>();
const subscribeNoop = () => () => {};

function subscribeVoicePrefs(listener: () => void): () => void {
  prefListeners.add(listener);
  const handleStorage = (event: StorageEvent) => {
    if (
      event.key === STORAGE_KEY_SPEAK_REPLIES ||
      event.key === STORAGE_KEY_AUTO_SEND ||
      event.key === STORAGE_KEY_LANGUAGE ||
      event.key === null
    ) {
      listener();
    }
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', handleStorage);
  }
  return () => {
    prefListeners.delete(listener);
    if (typeof window !== 'undefined') {
      window.removeEventListener('storage', handleStorage);
    }
  };
}

function readStoredBoolean(key: string, fallback: boolean): boolean {
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
  } catch {
    // Ignore storage access errors
  }
  return fallback;
}

function readStoredString(key: string, fallback: string): string {
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    if (raw && raw.trim()) return raw.trim();
  } catch {
    // Ignore storage access errors
  }
  return fallback;
}

function writeStoredValue(key: string, value: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage access errors
  }
  prefListeners.forEach((listener) => listener());
}

const getSpeakRepliesSnapshot = () => readStoredBoolean(STORAGE_KEY_SPEAK_REPLIES, false);
const getAutoSendSnapshot = () => readStoredBoolean(STORAGE_KEY_AUTO_SEND, true);
const getLanguageSnapshot = () => readStoredString(STORAGE_KEY_LANGUAGE, 'auto');

export interface UseVoiceAssistantOptions {
  currentInput: string;
  maxLength: number;
  disabled?: boolean;
  onTranscriptChange: (nextText: string) => void;
  onUtteranceComplete: (spokenText: string) => void;
}

export function useVoiceAssistant({
  currentInput,
  maxLength,
  disabled = false,
  onTranscriptChange,
  onUtteranceComplete,
}: UseVoiceAssistantOptions) {
  const hasCheckedSupport = React.useSyncExternalStore(
    subscribeNoop,
    () => true,
    () => false
  );
  const capabilities = React.useMemo(
    () =>
      hasCheckedSupport
        ? detectSpeechCapabilities()
        : { recognitionSupported: false, synthesisSupported: false },
    [hasCheckedSupport]
  );

  const speakReplies = React.useSyncExternalStore(
    subscribeVoicePrefs,
    getSpeakRepliesSnapshot,
    () => false
  );
  const autoSend = React.useSyncExternalStore(
    subscribeVoicePrefs,
    getAutoSendSnapshot,
    () => true
  );
  const language = React.useSyncExternalStore(
    subscribeVoicePrefs,
    getLanguageSnapshot,
    () => 'auto'
  );

  const [isListening, setIsListening] = React.useState(false);
  const [interimTranscript, setInterimTranscript] = React.useState('');
  const [voiceError, setVoiceError] = React.useState<string | null>(null);
  const [speakingMessageId, setSpeakingMessageId] = React.useState<string | null>(null);

  const recognitionRef = React.useRef<SpeechRecognitionLike | null>(null);
  const baseInputRef = React.useRef('');
  const finalTranscriptRef = React.useRef('');
  const interimTranscriptRef = React.useRef('');
  const canceledRef = React.useRef(false);
  const manualSendOnEndRef = React.useRef(false);
  const utteranceCounterRef = React.useRef(0);

  // Keep latest callbacks in refs so SpeechRecognition handlers never go stale.
  const onTranscriptChangeRef = React.useRef(onTranscriptChange);
  const onUtteranceCompleteRef = React.useRef(onUtteranceComplete);
  const autoSendRef = React.useRef(autoSend);
  const currentInputRef = React.useRef(currentInput);

  React.useEffect(() => {
    onTranscriptChangeRef.current = onTranscriptChange;
  }, [onTranscriptChange]);

  React.useEffect(() => {
    onUtteranceCompleteRef.current = onUtteranceComplete;
  }, [onUtteranceComplete]);

  React.useEffect(() => {
    autoSendRef.current = autoSend;
  }, [autoSend]);

  React.useEffect(() => {
    currentInputRef.current = currentInput;
  }, [currentInput]);

  const stopSpeaking = React.useCallback(() => {
    utteranceCounterRef.current += 1;
    if (typeof window !== 'undefined' && typeof window.speechSynthesis !== 'undefined') {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore synthesis cancel errors
      }
    }
    setSpeakingMessageId(null);
  }, []);

  const speakText = React.useCallback(
    (rawText: string, messageId: string = '__auto__') => {
      if (typeof window === 'undefined' || typeof window.speechSynthesis === 'undefined') {
        return;
      }
      const clean = formatTextForSpeech(rawText);
      if (!clean) return;

      stopSpeaking();
      const token = utteranceCounterRef.current;

      try {
        const utterance = new window.SpeechSynthesisUtterance(clean);
        utterance.lang = resolveRecognitionLanguage(language);
        utterance.rate = 1;
        utterance.pitch = 1;

        utterance.onstart = () => {
          if (utteranceCounterRef.current === token) {
            setSpeakingMessageId(messageId);
          }
        };
        utterance.onend = () => {
          if (utteranceCounterRef.current === token) {
            setSpeakingMessageId(null);
          }
        };
        utterance.onerror = () => {
          if (utteranceCounterRef.current === token) {
            setSpeakingMessageId(null);
          }
        };

        setSpeakingMessageId(messageId);
        window.speechSynthesis.speak(utterance);
      } catch {
        if (utteranceCounterRef.current === token) {
          setSpeakingMessageId(null);
        }
      }
    },
    [language, stopSpeaking]
  );

  const toggleSpeakReplies = React.useCallback(() => {
    const next = !getSpeakRepliesSnapshot();
    writeStoredValue(STORAGE_KEY_SPEAK_REPLIES, String(next));
    if (!next) {
      stopSpeaking();
    }
  }, [stopSpeaking]);

  const toggleAutoSend = React.useCallback(() => {
    const next = !getAutoSendSnapshot();
    writeStoredValue(STORAGE_KEY_AUTO_SEND, String(next));
  }, []);

  const setLanguage = React.useCallback((nextLang: string) => {
    const clean = nextLang || 'auto';
    writeStoredValue(STORAGE_KEY_LANGUAGE, clean);
  }, []);

  const clearVoiceError = React.useCallback(() => {
    setVoiceError(null);
  }, []);

  const stopListening = React.useCallback((submitAfterStop = false) => {
    manualSendOnEndRef.current = submitAfterStop;
    canceledRef.current = false;
    try {
      recognitionRef.current?.stop();
    } catch {
      recognitionRef.current = null;
      setIsListening(false);
    }
  }, []);

  const cancelListening = React.useCallback(() => {
    canceledRef.current = true;
    manualSendOnEndRef.current = false;
    try {
      recognitionRef.current?.abort();
    } catch {
      // Ignore abort errors
    }
    recognitionRef.current = null;
    setIsListening(false);
    setInterimTranscript('');
    finalTranscriptRef.current = '';
    interimTranscriptRef.current = '';
    onTranscriptChangeRef.current(baseInputRef.current);
  }, []);

  const startListening = React.useCallback(() => {
    if (disabled) return;
    setVoiceError(null);

    const RecognitionCtor = getSpeechRecognitionConstructor();
    if (!RecognitionCtor) {
      setVoiceError(
        'Voice input is not supported in this browser. Use Chrome, Edge, or Safari to speak your requests.'
      );
      return;
    }

    // Stop any active speech playback so the mic does not capture FlowPilot's own voice.
    stopSpeaking();

    if (recognitionRef.current) {
      try {
        recognitionRef.current.abort();
      } catch {
        // Ignore stale abort error
      }
      recognitionRef.current = null;
    }

    baseInputRef.current = currentInputRef.current.trim();
    finalTranscriptRef.current = '';
    interimTranscriptRef.current = '';
    canceledRef.current = false;
    manualSendOnEndRef.current = false;

    const recognition = new RecognitionCtor();
    recognition.lang = resolveRecognitionLanguage(language);
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => {
      setIsListening(true);
      setInterimTranscript('');
    };

    recognition.onresult = (event) => {
      if (canceledRef.current) return;

      let interim = '';
      let finalized = '';
      for (let i = 0; i < event.results.length; i++) {
        const result = event.results[i];
        const phrase = result?.[0]?.transcript ?? '';
        if (!phrase) continue;
        if (result.isFinal) {
          finalized += ` ${phrase}`;
        } else {
          interim += ` ${phrase}`;
        }
      }

      finalTranscriptRef.current = finalized.trim();
      interimTranscriptRef.current = interim.trim();
      setInterimTranscript(interimTranscriptRef.current);

      const merged = mergeVoiceTranscript(
        baseInputRef.current,
        finalTranscriptRef.current,
        interimTranscriptRef.current,
        maxLength
      );
      onTranscriptChangeRef.current(merged);
    };

    recognition.onerror = (event) => {
      if (canceledRef.current) return;
      const friendly = mapSpeechErrorMessage(event.error);
      if (friendly) {
        setVoiceError(friendly);
      }
    };

    recognition.onend = () => {
      if (recognitionRef.current === recognition) {
        recognitionRef.current = null;
      }
      setIsListening(false);
      setInterimTranscript('');

      if (canceledRef.current) {
        canceledRef.current = false;
        return;
      }

      const finalMerged = mergeVoiceTranscript(
        baseInputRef.current,
        finalTranscriptRef.current,
        interimTranscriptRef.current,
        maxLength
      );
      const capturedSpeech = `${finalTranscriptRef.current} ${interimTranscriptRef.current}`.trim();
      const shouldSend =
        capturedSpeech.length > 0 &&
        finalMerged.trim().length >= 2 &&
        (manualSendOnEndRef.current || autoSendRef.current);

      manualSendOnEndRef.current = false;
      finalTranscriptRef.current = '';
      interimTranscriptRef.current = '';

      if (finalMerged) {
        onTranscriptChangeRef.current(finalMerged);
      }

      if (shouldSend) {
        onUtteranceCompleteRef.current(finalMerged);
      }
    };

    recognitionRef.current = recognition;

    try {
      recognition.start();
    } catch {
      recognitionRef.current = null;
      setIsListening(false);
      setVoiceError(
        'Could not start the microphone. Check browser permissions and try again.'
      );
    }
  }, [disabled, language, maxLength, stopSpeaking]);

  // Cleanup active recognition and synthesis on unmount.
  React.useEffect(() => {
    return () => {
      canceledRef.current = true;
      try {
        recognitionRef.current?.abort();
      } catch {
        // Ignore cleanup abort errors
      }
      recognitionRef.current = null;
      if (typeof window !== 'undefined' && typeof window.speechSynthesis !== 'undefined') {
        try {
          window.speechSynthesis.cancel();
        } catch {
          // Ignore cleanup cancel errors
        }
      }
    };
  }, []);

  return {
    hasCheckedSupport,
    recognitionSupported: capabilities.recognitionSupported,
    synthesisSupported: capabilities.synthesisSupported,
    isListening,
    interimTranscript,
    voiceError,
    speakReplies,
    autoSend,
    language,
    speakingMessageId,
    startListening,
    stopListening,
    cancelListening,
    speakText,
    stopSpeaking,
    toggleSpeakReplies,
    toggleAutoSend,
    setLanguage,
    clearVoiceError,
  };
}
