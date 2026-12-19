import type { ChatMessage } from './types';

/** Messages sent back as conversation history. The server trims further; this keeps the request small. */
export const MAX_HISTORY_MESSAGES = 20;

/** Failed answers are not real model turns, so they are never sent back as history. */
export function historyFor(messages: ChatMessage[]): { role: 'user' | 'model'; text: string }[] {
  return messages
    .filter((m) => !m.error)
    .slice(-MAX_HISTORY_MESSAGES)
    .map((m) => ({ role: m.role, text: m.text }));
}

export const SUGGESTIONS = [
  'Bagaimana kondisi larutan nutrisi sekarang?',
  'Apakah ada risiko dari pembacaan saat ini?',
  'Jelaskan alarm yang sedang aktif.',
  'Kenapa sensor pH tidak tersedia?',
  'Bagaimana tren EC 6 jam terakhir?',
];
