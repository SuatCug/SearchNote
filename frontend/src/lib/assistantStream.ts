import { API_URL } from '@/services/baseApi';
import type { AssistantEvent } from '@/types/api';

// AI asistanına mesaj gönderir ve cevabı Server-Sent Events olarak okur (POST gövdesi ve Authorization başlığı
// gerektiği için EventSource değil fetch + ReadableStream kullanılır). Her olay onEvent ile bildirilir.
// Akış başlamadan dönen hatalar (429 hak bitti, 503 kapalı, doğrulama) Error olarak fırlatılır.

export class AssistantRequestError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function streamAssistantMessage(params: {
  token: string;
  message: string;
  // Son cevabı yeniden üret (message gönderilmez).
  regenerate?: boolean;
  chatId?: string;
  noteId?: string;
  signal: AbortSignal;
  onEvent: (event: AssistantEvent) => void;
}) {
  const res = await fetch(`${API_URL}/ai/agent/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${params.token}`, Accept: 'text/event-stream' },
    body: JSON.stringify(
      params.regenerate
        ? { regenerate: true, chatId: params.chatId, noteId: params.noteId }
        : { message: params.message, chatId: params.chatId, noteId: params.noteId }
    ),
    signal: params.signal,
  });

  if (!res.ok || !res.body) {
    let message = 'The assistant is unavailable right now. Please try again.';
    try {
      const body = (await res.json()) as { message?: string; errors?: { message: string }[] };
      message = body.errors?.[0]?.message ?? body.message ?? message;
    } catch {
      // Gövde JSON değil: genel mesaj kalır.
    }
    throw new AssistantRequestError(res.status, message);
  }

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    // Olaylar boş satırla ayrılır; yarım kalan son parça bir sonraki okumayı bekler.
    let end: number;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const data = block
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      if (!data) continue; // ": ping" gibi yorum satırları
      try {
        params.onEvent(JSON.parse(data) as AssistantEvent);
      } catch {
        // Bozuk olay atlanır.
      }
    }
  }
}
