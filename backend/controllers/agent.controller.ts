import mongoose from 'mongoose';
import asyncHandler, { type AuthedRequest } from '../utils/asyncHandler.ts';
import ApiError from '../utils/apiError.ts';
import { AssistantChat, Note } from '../models/index.ts';
import { assertNoteVisible } from '../services/note.service.ts';
import { consumeQuota, isAiEnabled, refundQuota } from '../services/ai.service.ts';
import { runAgent, type HistoryMessage } from '../services/agent/agent.service.ts';
import type { AgentEvent } from '../services/agent/tools.ts';

// AI asistanı sohbetleri. Mesaj gönderme Server-Sent Events ile akışla cevap verir:
//   data: {"type":"chat"|"step"|"sources"|"card"|"text"|"done"|"error", ...}\n\n
// Olayların biçimi: services/agent/tools.ts → AgentEvent. Ayrıntılı tasarım: docs/ai-agent.md.

// Modele bağlam olarak giden son mesaj sayısı.
const HISTORY_MESSAGES = 12;
const MAX_MESSAGES_PER_CHAT = 100;
const MAX_CHATS_PER_USER = 50;
const KEEPALIVE_MS = 15_000;

// Kullanıcı başına aynı anda tek cevap üretilir (çift gönderim ve maliyet için).
const activeUsers = new Set<string>();

const loadOwnChat = async (id: string, userId: string) => {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Chat not found.');
  const chat = await AssistantChat.findOne({ _id: id, user: userId });
  if (!chat) throw new ApiError(404, 'Chat not found.');
  return chat;
};

// Önceki mesajlar düz metin olarak verilir; asistanın değindiği notların kimlikleri de eklenir ki
// "o nottan flashcard da yap" gibi devam istekleri çözülebilsin.
type StoredMessage = {
  role: string;
  text: string;
  sources?: { n: number; page?: number | null; note?: { _id: string; title: string } | null }[] | null;
  cards?: {
    type: string;
    noteId?: string | null;
    noteTitle?: string | null;
    studyKind?: string | null;
    count?: number | null;
    figure?: { kind?: string; title?: string; functions?: { expr: string }[] } | null;
    topic?: string | null;
    questions?: { question: string }[] | null;
    reminder?: { _id: string; title: string; examDate: string } | null;
  }[] | null;
};
const toHistory = (messages: StoredMessage[]): HistoryMessage[] => {
  const history = messages
    .slice(-HISTORY_MESSAGES)
    .filter((m) => m.text.trim())
    .map((m): HistoryMessage => {
      if (m.role === 'user') return { role: 'user', text: m.text };
      // Takip soruları için ("hangi sayfadaydı?", "o nottan quiz yap"): cevaptaki [n] kaynakları sayfalarıyla ve
      // açılan kartlar not kimlikleriyle eklenir.
      const sources = (m.sources ?? [])
        .filter((s) => s.note)
        .map((s) => `[${s.n}] "${s.note!.title}"${s.page ? ` page ${s.page}` : ''} (note_id ${s.note!._id})`);
      const cards = (m.cards ?? [])
        .filter((c) => c.noteId)
        .map((c) => `${c.type === 'study' ? `${c.studyKind}${c.count ? ` (${c.count})` : ''}` : c.type} card for "${c.noteTitle ?? ''}" (note_id ${c.noteId})`);
      // Çizilen şekiller: takip sorularında ("grafiği x=3'e kadar uzat") model neyi çizdiğini bilsin.
      const figures = (m.cards ?? [])
        .filter((c) => c.type === 'figure' && c.figure)
        .map((c) => `${c.figure!.kind ?? 'figure'}${c.figure!.title ? ` "${c.figure!.title}"` : ''}${c.figure!.functions?.length ? ` of ${c.figure!.functions.map((f) => f.expr).join(', ')}` : ''}`);
      const refs = [
        sources.length && `Sources: ${sources.join('; ')}`,
        cards.length && `Shown: ${cards.join('; ')}`,
        figures.length && `Drew: ${figures.join('; ')}`,
        ...(m.cards ?? [])
          .filter((c) => c.type === 'quiz')
          .map((c) => `Wrote a ${c.questions?.length ?? 0}-question quiz on "${c.topic ?? ''}"`),
        ...(m.cards ?? []).filter((c) => c.type === 'summary').map((c) => `Wrote a summary PDF "${c.topic ?? ''}"`),
        ...(m.cards ?? [])
          .filter((c) => c.type === 'reminder' && c.reminder)
          .map((c) => `Saved exam reminder "${c.reminder!.title}" on ${c.reminder!.examDate} (reminder_id ${c.reminder!._id})`),
      ].filter(Boolean);
      return { role: 'assistant', text: refs.length ? `${m.text}\n\n(${refs.join('. ')})` : m.text };
    });
  // Bağlam bir asistan mesajıyla başlamasın (ilk mesaj user olmalı).
  while (history[0]?.role === 'assistant') history.shift();
  return history;
};

const listChats = asyncHandler<AuthedRequest>(async (req, res) => {
  const chats = await AssistantChat.find({ user: req.user.id })
    .sort({ updatedAt: -1 })
    .limit(MAX_CHATS_PER_USER)
    .select('title updatedAt')
    .lean();
  res.json({ success: true, data: { chats } });
});

const getChat = asyncHandler<AuthedRequest>(async (req, res) => {
  const chat = await loadOwnChat(req.params.id, req.user.id);
  res.json({ success: true, data: { chat: { _id: chat._id, title: chat.title, updatedAt: chat.updatedAt, messages: chat.messages } } });
});

const deleteChat = asyncHandler<AuthedRequest>(async (req, res) => {
  const chat = await loadOwnChat(req.params.id, req.user.id);
  await chat.deleteOne();
  res.json({ success: true, data: null });
});

const sendMessage = asyncHandler<AuthedRequest>(async (req, res) => {
  if (!isAiEnabled()) throw new ApiError(503, 'AI features are not configured on this server.');
  const userId = req.user.id;
  const message = String(req.body.message).trim();
  const chatId = req.body.chatId ? String(req.body.chatId) : undefined;
  const noteId = req.body.noteId ? String(req.body.noteId) : undefined;

  if (activeUsers.has(userId)) throw new ApiError(429, 'The assistant is still answering your previous message.');

  let chat = chatId ? await loadOwnChat(chatId, userId) : null;
  if (chat && chat.messages.length >= MAX_MESSAGES_PER_CHAT) {
    throw new ApiError(409, 'This chat is full. Start a new chat.');
  }
  let note: { id: string; title: string } | undefined;
  if (noteId) {
    const doc = await Note.findById(noteId).select('title group author visibility').lean();
    if (!doc) throw new ApiError(404, 'Note not found.');
    await assertNoteVisible(doc as Parameters<typeof assertNoteVisible>[0], userId);
    note = { id: noteId, title: doc.title };
  }

  // Hak bittiyse 429 normal JSON hata olarak döner (akış henüz başlamadı).
  await consumeQuota(userId, 'agent');
  activeUsers.add(userId);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    // Render / nginx gibi vekillerin akışı biriktirmemesi için.
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();

  const abort = new AbortController();
  let finished = false;
  res.on('close', () => {
    if (!finished) abort.abort();
  });
  const send = (event: AgentEvent) => {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`);
  };
  // Uzun araç adımlarında bağlantı boşta kalıp vekil tarafından kapatılmasın.
  const keepAlive = setInterval(() => !res.writableEnded && res.write(': ping\n\n'), KEEPALIVE_MS);

  let streamed = '';
  try {
    const history = chat ? toHistory(chat.messages) : [];
    if (!chat) {
      chat = new AssistantChat({ user: userId, title: message.replace(/^\(Exam reminder[^)]*\)\s*/, '').replace(/\s+/g, ' ').slice(0, 80), messages: [] });
    }
    chat.messages.push({ role: 'user', text: message });
    await chat.save();
    send({ type: 'chat', id: String(chat._id), title: chat.title });
    if (!chatId) void pruneOldChats(userId);

    const result = await runAgent({
      userId,
      chatId: String(chat._id),
      history,
      message,
      note,
      signal: abort.signal,
      emit: (event) => {
        if (event.type === 'text') streamed += event.delta;
        send(event);
      },
    });

    chat.messages.push({
      role: 'assistant',
      text: result.text,
      sources: result.sources.length ? result.sources : undefined,
      cards: result.cards.length ? result.cards : undefined,
      steps: result.steps.length ? result.steps : undefined,
      ...(abort.signal.aborted && { incomplete: true }),
    });
    await chat.save();
    send({ type: 'sources', sources: result.sources });
    send({ type: 'done', messageId: String(chat.messages.at(-1)!._id) });
  } catch (error) {
    const aborted = abort.signal.aborted;
    if (!aborted) console.error('Agent error:', (error as Error).message);
    // Hiç cevap yazılamadıysa hak geri verilir; yarım cevap "incomplete" olarak saklanır.
    if (!streamed.trim()) await refundQuota(userId, 'agent');
    if (chat && streamed.trim()) {
      chat.messages.push({ role: 'assistant', text: streamed.trim(), incomplete: true });
      await chat.save().catch(() => undefined);
    }
    send({
      type: 'error',
      message:
        error instanceof ApiError && error.statusCode < 500
          ? error.message
          : 'The assistant couldn’t finish this answer. Please try again.',
    });
  } finally {
    finished = true;
    clearInterval(keepAlive);
    activeUsers.delete(userId);
    res.end();
  }
});

// En fazla MAX_CHATS_PER_USER sohbet tutulur; eskiler silinir.
const pruneOldChats = async (userId: string) => {
  try {
    const old = await AssistantChat.find({ user: userId })
      .sort({ updatedAt: -1 })
      .skip(MAX_CHATS_PER_USER)
      .select('_id')
      .lean();
    if (old.length) await AssistantChat.deleteMany({ _id: { $in: old.map((c) => c._id) } });
  } catch (error) {
    console.error('Could not prune old assistant chats:', (error as Error).message);
  }
};

export { listChats, getChat, deleteChat, sendMessage };
