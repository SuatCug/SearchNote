import mongoose from 'mongoose';
import asyncHandler, { type AuthedRequest } from '../utils/asyncHandler.ts';
import ApiError from '../utils/apiError.ts';
import { AssistantChat, Note } from '../models/index.ts';
import { assertNoteVisible } from '../services/note.service.ts';
import { consumeQuota, isAiEnabled, refundQuota } from '../services/ai.service.ts';
import { runAgent, type HistoryMessage } from '../services/agent/agent.service.ts';
import type { AgentEvent } from '../services/agent/tools.ts';
import {
  MAX_RAW_MESSAGES,
  RECENT_MESSAGES,
  deleteMemory as removeMemory,
  listMemories as loadMemories,
  summarizeChatIfNeeded,
} from '../services/agent/memory.ts';

// AI asistanı sohbetleri. Mesaj gönderme Server-Sent Events ile akışla cevap verir:
//   data: {"type":"chat"|"step"|"sources"|"card"|"text"|"done"|"error", ...}\n\n
// Olayların biçimi: services/agent/tools.ts → AgentEvent. Ayrıntılı tasarım: docs/ai-agent.md.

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
  attachment?: { noteId: string; title?: string | null; pages?: number | null } | null;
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
// Uzun sohbette: özetin kapsamadığı mesajlar düz gider (en fazla MAX_RAW_MESSAGES); özet yoksa son RECENT_MESSAGES.
// Özet, ilk düz mesajın önüne eklenir (bkz. services/agent/memory.ts).
const toHistory = (messages: StoredMessage[], summary?: { text: string; upTo: number }): HistoryMessage[] => {
  const start = Math.max(
    0,
    messages.length - MAX_RAW_MESSAGES,
    summary?.text ? Math.min(summary.upTo, messages.length - RECENT_MESSAGES) : messages.length - RECENT_MESSAGES
  );
  const history = messages
    .slice(start)
    .filter((m) => m.text.trim())
    .map((m): HistoryMessage => {
      if (m.role === 'user') {
        // Mesajla gönderilen fotoğraflar: takip sorularında ("2. soruyu tekrar anlat") model hangi not olduğunu bilsin.
        const a = m.attachment;
        return { role: 'user', text: a ? `${m.text}

(Attached ${a.pages ?? ''} photo page(s), uploaded as the note "${a.title ?? ''}", note_id ${a.noteId})` : m.text };
      }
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
  if (summary?.text && start > 0 && history[0]) {
    history[0] = { role: 'user', text: `(Summary of the earlier part of this chat: ${summary.text})

${history[0].text}` };
  }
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
  // regenerate: son cevap silinir ve son kullanıcı mesajı yeniden cevaplanır ("Regenerate" / hata sonrası "Retry").
  const regenerate = req.body.regenerate === true;
  let message = regenerate ? '' : String(req.body.message).trim();
  const chatId = req.body.chatId ? String(req.body.chatId) : undefined;
  const noteId = req.body.noteId ? String(req.body.noteId) : undefined;
  const attachNote = req.body.attachNote === true && !!noteId;

  if (activeUsers.has(userId)) throw new ApiError(429, 'The assistant is still answering your previous message.');

  let chat = chatId ? await loadOwnChat(chatId, userId) : null;
  let regeneratedAttachment: { noteId: string; title?: string | null; pages?: number | null } | undefined;
  if (regenerate) {
    if (!chat) throw new ApiError(404, 'Chat not found.');
    while (chat.messages.at(-1)?.role === 'assistant') chat.messages.pop();
    const last = chat.messages.at(-1);
    if (!last) throw new ApiError(400, 'There is no message to answer again.');
    message = last.text;
    regeneratedAttachment = last.attachment ?? undefined;
    // Kullanıcı mesajı aşağıda yeniden eklenir; özet bu mesajları kapsıyorsa geri alınır.
    chat.messages.pop();
    if ((chat.summaryUpTo ?? 0) > chat.messages.length) {
      chat.summary = '';
      chat.summaryUpTo = 0;
    }
  } else if (chat && chat.messages.length >= MAX_MESSAGES_PER_CHAT) {
    throw new ApiError(409, 'This chat is full. Start a new chat.');
  }
  let note: { id: string; title: string } | undefined;
  let attachment = regeneratedAttachment;
  if (noteId) {
    const doc = await Note.findById(noteId).select('title group author visibility ai.pages').lean();
    if (!doc) throw new ApiError(404, 'Note not found.');
    await assertNoteVisible(doc as Parameters<typeof assertNoteVisible>[0], userId);
    note = { id: noteId, title: doc.title };
    // Ek sadece öğrencinin kendi yüklediği dosya olabilir (başkasının notu sohbette "gönderilmiş fotoğraf" gibi görünmesin).
    if (attachNote && String(doc.author) === userId) {
      attachment = { noteId, title: doc.title, pages: (doc as { ai?: { pages?: number } }).ai?.pages ?? undefined };
    }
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
    const [history, memories] = await Promise.all([
      chat ? toHistory(chat.messages, { text: chat.summary ?? '', upTo: chat.summaryUpTo ?? 0 }) : [],
      loadMemories(userId),
    ]);
    if (!chat) {
      chat = new AssistantChat({ user: userId, title: message.replace(/^\(Exam reminder[^)]*\)\s*/, '').replace(/\s+/g, ' ').slice(0, 80), messages: [] });
    }
    chat.messages.push({ role: 'user', text: message, ...(attachment && { attachment }) });
    await chat.save();
    send({ type: 'chat', id: String(chat._id), title: chat.title });
    if (!chatId) void pruneOldChats(userId);

    const result = await runAgent({
      userId,
      chatId: String(chat._id),
      history,
      memories,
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
    // Uzun sohbette eski mesajlar arka planda özetlenir (cevabı geciktirmez).
    void summarizeChatIfNeeded(String(chat._id));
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

// Asistanın kalıcı hafızası: öğrenci neyin kaydedildiğini görebilir ve silebilir.
const listMemories = asyncHandler<AuthedRequest>(async (req, res) => {
  const memories = await loadMemories(req.user.id);
  res.json({ success: true, data: { memories } });
});

const deleteMemory = asyncHandler<AuthedRequest>(async (req, res) => {
  const removed = await removeMemory(req.user.id, req.params.id);
  if (!removed) throw new ApiError(404, 'Memory not found.');
  res.json({ success: true, data: null });
});

export { listChats, getChat, deleteChat, sendMessage, listMemories, deleteMemory };
