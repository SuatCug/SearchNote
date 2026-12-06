import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ArrowLeft, ArrowRight, ArrowUp, BellOff, Bot, Brain, CalendarClock, Check, Copy, FileText, Image as ImageIcon, Layers, List, ListChecks, Loader2, MessageCircle, Network, Plus, RotateCcw, Square, SquarePen, Trash2, X } from 'lucide-react';
import Markdown from '@/components/ai/Markdown';
import Modal from '@/components/common/Modal';
import PageLayout from '@/components/layout/PageLayout';
import Alert from '@/components/common/Alert';
import { DESKTOP_QUERY, useMediaQuery } from '@/hooks/useMediaQuery';
import { useVisualViewport } from '@/hooks/useVisualViewport';
import StudyModal, { ChatQuizModal } from '@/components/notes/StudyModal';
import FigureCard from '@/components/ai/FigureCard';
import SummaryCard from '@/components/ai/SummaryCard';
import { useDialog } from '@/components/common/DialogProvider';
import { useAppDispatch, useAppSelector } from '@/app/hooks';
import { aiApi, useAssistantMemoriesQuery, useDeleteAssistantMemoryMutation, useCancelExamReminderMutation, useGetExamReminderQuery, useDeleteAssistantChatMutation, useGetAiStatusQuery, useGetAssistantChatQuery, useGetAssistantChatsQuery } from '@/services/aiApi';
import { useGetNoteQuery } from '@/services/notesApi';
import { AssistantRequestError, streamAssistantMessage } from '@/lib/assistantStream';
import { getErrorMessage } from '@/lib/getErrorMessage';
import { timeAgo } from '@/lib/format';
import type { AssistantCard, AssistantMessage, ExamReminder, AssistantSource, QuizQuestion, StudyKind } from '@/types/api';

// Açılacak çalışma penceresi: nottan quiz / flashcard ya da asistanın sohbette yazdığı konu quizi.
type StudyRequest = { noteId: string; kind: StudyKind; count?: number } | { topic: string; questions: QuizQuestion[] };

// AI asistanı: öğrenci doğal dille yazar, asistan notlarda arama, not bulma, quiz / flashcard hazırlama ve
// bilgi haritasını okuma araçlarından gerekenleri seçip çalıştırır. Cevap akışla gelir (lib/assistantStream.ts);
// çalışan adımlar cevabın üstünde görünür. Adres: /assistant, /assistant/:chatId, yeni sohbet için ?note=<id>
// (notun sayfasından açıldığında sohbet o nota odaklanır).

const MAX_MESSAGE = 1000;
const EXAMPLES = [
  'What are my weak topics, and what should I study next?',
  'Quiz me on my data structures notes',
  'Explain stack vs queue using my notes',
  'Make flashcards for my latest note',
];

type LiveStep = { tool: string; label: string; done: boolean };
type LiveReply = {
  chatId: string | null;
  text: string;
  steps: LiveStep[];
  sources: AssistantSource[];
  cards: AssistantCard[];
  error?: string;
  finished: boolean;
};

export default function AssistantPage() {
  const { chatId } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const dispatch = useAppDispatch();
  const dialog = useDialog();
  const token = useAppSelector((state) => state.auth.token);
  const { data: aiStatus } = useGetAiStatusQuery();
  const aiEnabled = aiStatus ? aiStatus.data.enabled : true;

  // Ekrandaki sohbet. Sunucudan yüklenen mesajlar + bu sayfada gönderilenler; akış sürerken cevap live'dadır.
  const [thread, setThread] = useState<{ id: string | null; title: string; messages: AssistantMessage[] }>({ id: null, title: '', messages: [] });
  const [live, setLive] = useState<LiveReply | null>(null);
  const streaming = !!live && !live.finished;
  const abortRef = useRef<AbortController | null>(null);

  // Not bağlamı: yeni sohbet ?note= ile açıldıysa o sohbet boyunca her mesajla gönderilir.
  const [noteContext, setNoteContext] = useState<string | null>(chatId ? null : params.get('note'));
  const contextNote = useGetNoteQuery(noteContext ?? '', { skip: !noteContext });

  // Akışın ait olduğu sohbet (bkz. aşağıdaki iptal effect'i).
  const streamChatRef = useRef<string | null>(null);
  const chatQuery = useGetAssistantChatQuery(chatId ?? '', { skip: !chatId || thread.id === chatId, refetchOnMountOrArgChange: true });
  const loaded = chatQuery.currentData?.data.chat;
  // Adres başka bir sohbete geçince o sohbet yüklenir; adres /assistant olunca ekran boşalır.
  if (chatId && thread.id !== chatId && loaded?._id === chatId && !chatQuery.isFetching) {
    setThread({ id: chatId, title: loaded.title, messages: loaded.messages });
    setLive(null);
    setNoteContext(null);
  }
  // (Yeni sohbetin ilk cevabında thread.id adresten bir render önce dolar; o sohbet boşaltılmaz.)
  if (!chatId && thread.id !== null && thread.id !== streamChatRef.current) {
    setThread({ id: null, title: '', messages: [] });
    setLive(null);
  }

  // Başka sohbete geçilince ya da sayfadan çıkılınca süren cevap durdurulur. Akışın sohbeti ref'te senkron
  // tutulur: yeni sohbette "chat" olayı gelince önce ref, sonra adres güncellenir (adres değişimi iptal sayılmaz).
  useEffect(() => {
    if (abortRef.current && streamChatRef.current !== (chatId ?? null)) abortRef.current.abort();
  }, [chatId]);
  useEffect(() => () => abortRef.current?.abort(), []);

  const [input, setInput] = useState('');
  const [requestError, setRequestError] = useState<string | null>(null);

  // regenerate: son cevap yeniden üretilir (son kullanıcı mesajı tekrar cevaplanır; "Regenerate" ve hata sonrası "Retry").
  const send = async (raw: string, noteOverride?: string | null, regenerate = false) => {
    const message = raw.trim();
    if ((!message && !regenerate) || streaming || !token) return;
    if (regenerate && !chatId) return;
    if (!regenerate) setInput('');
    setRequestError(null);

    const controller = new AbortController();
    abortRef.current = controller;
    streamChatRef.current = chatId ?? null;
    const userMessage: AssistantMessage = { _id: `local-${Date.now()}`, role: 'user', text: message, createdAt: new Date().toISOString() };
    // Önceki cevap hatayla / durdurularak bittiyse yazılan kısmı ekranda kalır.
    const unfinished: AssistantMessage[] =
      live?.finished && live.text
        ? [{ _id: `local-a-${Date.now()}`, role: 'assistant', text: live.text, sources: live.sources, cards: live.cards, incomplete: true, createdAt: new Date().toISOString() }]
        : [];
    if (regenerate) {
      // Ekrandaki son cevap(lar) kaldırılır; sunucu da onları silip son mesajı yeniden cevaplar.
      setThread((t) => {
        const messages = [...t.messages];
        while (messages.at(-1)?.role === 'assistant') messages.pop();
        return { ...t, messages };
      });
    } else {
      setThread((t) => ({ ...t, messages: [...t.messages, ...unfinished, userMessage] }));
    }
    let reply: LiveReply = { chatId: chatId ?? null, text: '', steps: [], sources: [], cards: [], finished: false };
    const update = (patch: Partial<LiveReply> | ((r: LiveReply) => Partial<LiveReply>)) => {
      reply = { ...reply, ...(typeof patch === 'function' ? patch(reply) : patch) };
      setLive(reply);
    };
    update({});

    try {
      await streamAssistantMessage({
        token,
        message,
        regenerate,
        chatId: chatId ?? undefined,
        noteId: (noteOverride !== undefined ? noteOverride : noteContext) ?? undefined,
        signal: controller.signal,
        onEvent: (event) => {
          switch (event.type) {
            case 'chat':
              // Yeni sohbet: adres hemen sohbetin adresine geçer (yenilenirse kaybolmasın).
              if (!chatId) {
                streamChatRef.current = event.id;
                setThread((t) => ({ ...t, id: event.id, title: event.title }));
                update({ chatId: event.id });
                navigate(`/assistant/${event.id}`, { replace: true });
                dispatch(aiApi.util.invalidateTags(['AssistantChats']));
              }
              break;
            case 'step':
              update((r) => ({ steps: [...r.steps.map((s) => ({ ...s, done: true })), { tool: event.tool, label: event.label, done: false }] }));
              break;
            case 'sources':
              update({ sources: event.sources });
              break;
            case 'card':
              update((r) => ({ cards: [...r.cards, event.card] }));
              break;
            case 'text':
              update((r) => ({ text: r.text + event.delta, steps: r.steps.map((s) => ({ ...s, done: true })) }));
              break;
            case 'done': {
              const done: AssistantMessage = {
                _id: event.messageId,
                role: 'assistant',
                text: reply.text.trim(),
                sources: reply.sources,
                cards: reply.cards,
                createdAt: new Date().toISOString(),
              };
              setThread((t) => ({ ...t, messages: [...t.messages, done] }));
              setLive(null);
              reply = { ...reply, finished: true };
              dispatch(aiApi.util.invalidateTags(['AssistantChats']));
              break;
            }
            case 'error':
              update({ error: event.message, finished: true, steps: reply.steps.map((s) => ({ ...s, done: true })) });
              break;
          }
        },
      });
      // Bağlantı done / error gelmeden kapandıysa.
      if (!reply.finished) update({ finished: true, error: 'The connection was lost before the answer finished.' });
    } catch (error) {
      if (controller.signal.aborted) {
        if (!reply.finished) update({ finished: true, error: reply.text ? 'Stopped.' : undefined });
        return;
      }
      if (error instanceof AssistantRequestError && !reply.text) {
        // Akış hiç başlamadı (hak bitti, sunucu kapalı...): mesaj geri kutuya konur.
        if (regenerate) {
          update({ finished: true, error: error.message });
          return;
        }
        setThread((t) => ({ ...t, messages: t.messages.filter((m) => m._id !== userMessage._id) }));
        setLive(null);
        setInput(message);
        setRequestError(error.message);
        return;
      }
      update({ finished: true, error: getErrorMessage(error) });
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        streamChatRef.current = null;
      }
    }
  };

  // ?ask=… (ör. quiz sonucu ekranındaki "Review with the assistant"): yeni sohbette istek kendiliğinden gönderilir.
  // Parametre hemen adresten silinir ki sayfa yenilenince tekrar gönderilmesin.
  const askParam = chatId ? null : params.get('ask');
  const handledAsk = useRef<string | null>(null);
  useEffect(() => {
    if (!askParam || !token || handledAsk.current === askParam) return;
    // Zamanlayıcı: StrictMode'daki "kur → temizle → tekrar kur" turunda istek bir kez gider (ilk kurulumun
    // gönderdiği istek, sahte unmount temizliğinde iptal edilirdi).
    const timer = setTimeout(() => {
      handledAsk.current = askParam;
      const note = params.get('note');
      setStudy(null);
      setNoteContext(note);
      navigate(note ? `/assistant?${new URLSearchParams({ note })}` : '/assistant', { replace: true });
      void send(askParam, note);
    }, 0);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [askParam, token]);

  const stop = () => abortRef.current?.abort();

  const newChat = () => {
    abortRef.current?.abort();
    streamChatRef.current = null;
    setNoteContext(null);
    setRequestError(null);
    navigate('/assistant');
  };

  const [deleteChat] = useDeleteAssistantChatMutation();
  const removeChat = async (id: string) => {
    const ok = await dialog.confirm({ title: 'Delete this chat?', message: 'The messages are deleted permanently.', confirmLabel: 'Delete', tone: 'danger' });
    if (!ok) return;
    try {
      await deleteChat(id).unwrap();
      if (id === chatId) newChat();
    } catch (error) {
      await dialog.alert({ title: 'Couldn’t delete the chat', message: getErrorMessage(error) });
    }
  };

  // Telefonda (lg altı) asistan, mobil uygulamadaki gibi tam ekran sohbettir: üstte kendi başlığı, ortada
  // kayan mesajlar, altta (klavye açıkken klavyenin üstünde) yazma kutusu. Site üst çubuğu ve alt sekmeler gizlenir.
  const isDesktop = useMediaQuery(DESKTOP_QUERY);
  const viewport = useVisualViewport(!isDesktop);
  useEffect(() => {
    if (isDesktop) return undefined;
    document.documentElement.classList.add('chat-open');
    return () => document.documentElement.classList.remove('chat-open');
  }, [isDesktop]);

  // Yeni içerik gelince, öğrenci zaten en alttaysa aşağı kaydırılır (yukarıda okuyorsa kaydırılmaz).
  // Büyük ekranda sayfa, telefonda mesaj alanı kayar.
  const nearBottom = useRef(true);
  const scrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = scrollRef.current;
    const onScroll = () => {
      nearBottom.current =
        isDesktop || !box
          ? window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 160
          : box.clientHeight + box.scrollTop >= box.scrollHeight - 160;
    };
    const target = isDesktop || !box ? window : box;
    target.addEventListener('scroll', onScroll, { passive: true });
    return () => target.removeEventListener('scroll', onScroll);
  }, [isDesktop]);
  const endRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (nearBottom.current) endRef.current?.scrollIntoView({ block: 'end' });
  }, [thread.messages.length, live?.text, live?.steps.length, live?.cards.length, viewport?.height]);

  // Telefondaki geri düğmesi: uygulama içinden gelindiyse önceki sayfaya, doğrudan açıldıysa ana sayfaya.
  const goBack = () => {
    if ((window.history.state as { idx?: number } | null)?.idx) navigate(-1);
    else navigate('/');
  };

  const [study, setStudy] = useState<StudyRequest | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);

  const loadingChat = !!chatId && thread.id !== chatId && !chatQuery.isError;
  const empty = !chatId && !thread.messages.length && !live;

  // ?exam=<id>: sınav hatırlatma bildiriminden gelindi. Boş sohbette "Sınavına bir gün kaldı, beraber çalışalım mı?"
  // karşılaması ve hazır seçenekler görünür; seçilen istek sınavın notuyla (varsa) gönderilir.
  const examParam = chatId ? null : params.get('exam');
  const examQuery = useGetExamReminderQuery(examParam ?? '', { skip: !examParam });
  const examReminder = examParam ? examQuery.data?.data.reminder : undefined;

  const chatList = (
    <ChatList
      activeId={chatId}
      onNew={() => {
        setHistoryOpen(false);
        newChat();
      }}
      onPick={() => setHistoryOpen(false)}
      onDelete={removeChat}
    />
  );

  return (
    <PageLayout>
      <div className="lg:grid lg:grid-cols-[240px_minmax(0,1fr)] lg:gap-8">
        <aside className="hidden lg:block">
          <div className="sticky top-24">{chatList}</div>
        </aside>

        <div
          className="fixed inset-x-0 top-0 z-[58] flex h-dvh flex-col bg-gray-100 lg:static lg:z-auto lg:mx-auto lg:h-auto lg:min-h-[calc(100vh-12rem)] lg:w-full lg:max-w-3xl lg:bg-transparent"
          style={!isDesktop && viewport ? { height: viewport.height, top: viewport.top } : undefined}
        >
          {/* Telefon başlığı (mobil uygulamadaki gibi): geri, başlık, sohbetler, yeni sohbet */}
          <header className="box-content flex h-14 shrink-0 items-center gap-1 bg-white px-1.5 pt-[env(safe-area-inset-top)] lg:hidden">
            <button type="button" onClick={goBack} aria-label="Back" className="rounded-full p-2 text-navy-700 active:bg-gray-100">
              <ArrowLeft size={24} />
            </button>
            <h1 className="ml-1 min-w-0 flex-1 truncate text-[17px] font-semibold text-gray-900">Study assistant</h1>
            <button type="button" onClick={newChat} aria-label="New chat" className="rounded-full p-2 text-navy-700 active:bg-gray-100">
              <SquarePen size={20} />
            </button>
            <button type="button" onClick={() => setHistoryOpen(true)} aria-label="Your chats" className="mr-1 rounded-full p-2 text-navy-700 active:bg-gray-100">
              <List size={22} />
            </button>
          </header>
          <header className="hidden items-center gap-2 lg:flex">
            <h1 className="flex min-w-0 items-center gap-2 text-xl font-bold text-gray-900">
              <Bot size={22} className="shrink-0 text-navy-600" />
              <span className="truncate">{thread.title || 'Study assistant'}</span>
            </h1>
          </header>

          <div ref={scrollRef} className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain px-4 py-5 lg:overflow-visible lg:px-0">
            {chatQuery.isError && chatId ? (
              <Alert>{getErrorMessage(chatQuery.error)}</Alert>
            ) : loadingChat ? (
              <p className="flex items-center gap-2 text-sm text-gray-500">
                <Loader2 size={15} className="animate-spin" /> Loading chat…
              </p>
            ) : empty ? (
              examReminder && examReminder.status !== 'cancelled' ? (
                <ExamIntro reminder={examReminder} onPick={(text) => send(text, examReminder.noteId ?? noteContext)} disabled={!aiEnabled} />
              ) : (
                <Intro onPick={send} disabled={!aiEnabled} />
              )
            ) : (
              <ol className="space-y-4 lg:space-y-6">
                {thread.messages.map((m, i) => (
                  <li key={m._id}>
                    {m.role === 'user' ? (
                      <UserBubble text={m.text} attachment={m.attachment} />
                    ) : (
                      <AssistantReply
                        text={m.text}
                        sources={m.sources ?? []}
                        cards={m.cards ?? []}
                        incomplete={m.incomplete}
                        onStudy={setStudy}
                        onRegenerate={!live && !!chatId && i === thread.messages.length - 1 ? () => send('', noteContext, true) : undefined}
                      />
                    )}
                  </li>
                ))}
                {live && (
                  <li>
                    <AssistantReply
                      text={live.text}
                      sources={live.sources}
                      cards={live.cards}
                      steps={live.steps}
                      streaming={streaming}
                      error={live.error}
                      onStudy={setStudy}
                      onRegenerate={live.finished && live.error && chatId ? () => send('', noteContext, true) : undefined}
                    />
                  </li>
                )}
              </ol>
            )}
            <div ref={endRef} />
          </div>

          <div className="shrink-0 border-t border-gray-200 bg-gray-100 px-3 pb-[max(env(safe-area-inset-bottom),0.5rem)] pt-2 lg:sticky lg:bottom-0 lg:z-10 lg:-mx-1 lg:border-0 lg:bg-gray-100/95 lg:px-1 lg:pb-3 lg:backdrop-blur">
            {requestError && <Alert className="mb-2">{requestError}</Alert>}
            {!aiEnabled && <p className="mb-2 rounded-lg bg-white px-4 py-3 text-sm text-gray-600">AI features are turned off on this server.</p>}
            {noteContext && (
              <span className="mb-2 inline-flex max-w-full items-center gap-1.5 rounded-md bg-navy-50 py-1 pl-2.5 pr-1 text-sm text-navy-800">
                <span className="truncate">
                  About: <strong>{contextNote.data?.data.note.title ?? 'this note'}</strong>
                </span>
                <button type="button" onClick={() => setNoteContext(null)} aria-label="Stop focusing on this note" className="rounded p-0.5 text-navy-600 hover:bg-navy-100">
                  <X size={14} />
                </button>
              </span>
            )}
            <Composer
              value={input}
              onChange={setInput}
              onSend={() =>
                empty && examReminder && examReminder.status !== 'cancelled' && input.trim()
                  ? send(examPrefix(examReminder) + input, examReminder.noteId ?? noteContext)
                  : send(input)
              } onStop={stop} streaming={streaming} disabled={!aiEnabled || loadingChat} />
            <p className="mt-1.5 text-center text-[11px] text-gray-400">The assistant can make mistakes. Check the cited pages.</p>
          </div>
        </div>
      </div>

      {historyOpen && !isDesktop && (
        <MobileChatList
          activeId={chatId}
          onClose={() => setHistoryOpen(false)}
          onNew={() => {
            setHistoryOpen(false);
            newChat();
          }}
          onPick={() => setHistoryOpen(false)}
          onDelete={removeChat}
        />
      )}

      {/* "Review with the assistant": pencere kapanır, değerlendirme isteği bu sohbete gönderilir (yeni sohbet açılmaz). */}
      {study &&
        ('topic' in study ? (
          <ChatQuizModal
            topic={study.topic}
            questions={study.questions}
            onReview={(ask) => {
              setStudy(null);
              void send(ask);
            }}
            onClose={() => setStudy(null)}
          />
        ) : (
          <StudyModal
            noteId={study.noteId}
            kind={study.kind}
            count={study.count}
            skipChooser
            onReview={(ask) => {
              setStudy(null);
              void send(ask, study.noteId);
            }}
            onClose={() => setStudy(null)}
          />
        ))}
    </PageLayout>
  );
}

function ChatList({ activeId, onNew, onPick, onDelete }: { activeId?: string; onNew: () => void; onPick: () => void; onDelete: (id: string) => void }) {
  const { data, isLoading } = useGetAssistantChatsQuery();
  const chats = data?.data.chats ?? [];
  const [memoryOpen, setMemoryOpen] = useState(false);
  return (
    <nav aria-label="Assistant chats">
      <button type="button" onClick={onNew} className="btn-primary w-full justify-center py-2 text-sm">
        <Plus size={16} /> New chat
      </button>
      <button type="button" onClick={() => setMemoryOpen(true)} className="mt-2 flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm text-gray-700 hover:bg-gray-100">
        <Brain size={15} className="text-navy-600" /> What the assistant remembers
      </button>
      {memoryOpen && <MemoryModal onClose={() => setMemoryOpen(false)} />}
      <p className="mt-4 px-2 text-xs font-semibold uppercase tracking-wide text-gray-400">Recent</p>
      {isLoading ? (
        <p className="px-2 py-2 text-sm text-gray-400">Loading…</p>
      ) : !chats.length ? (
        <p className="px-2 py-2 text-sm text-gray-400">No chats yet.</p>
      ) : (
        <ul className="mt-1 max-h-[60vh] space-y-0.5 overflow-y-auto">
          {chats.map((chat) => (
            <li key={chat._id} className="group flex items-center">
              <Link
                to={`/assistant/${chat._id}`}
                onClick={onPick}
                className={`min-w-0 flex-1 rounded-md px-2 py-1.5 text-sm ${
                  chat._id === activeId ? 'bg-navy-50 font-semibold text-navy-800' : 'text-gray-700 hover:bg-gray-100'
                }`}
              >
                <span className="block truncate">{chat.title}</span>
                <span className="block text-[11px] font-normal text-gray-400">{timeAgo(chat.updatedAt)}</span>
              </Link>
              <button
                type="button"
                onClick={() => onDelete(chat._id)}
                aria-label={`Delete chat: ${chat.title}`}
                className="ml-1 rounded p-1 text-gray-300 hover:bg-red-50 hover:text-red-600 focus:text-red-600 lg:opacity-0 lg:group-hover:opacity-100 lg:focus:opacity-100"
              >
                <Trash2 size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </nav>
  );
}

// Telefonda sohbet listesi: mobil uygulamadaki gibi tam ekran "Your chats" (yeni sohbet satırı + kart satırlar).
function MobileChatList({
  activeId,
  onClose,
  onNew,
  onPick,
  onDelete,
}: {
  activeId?: string;
  onClose: () => void;
  onNew: () => void;
  onPick: () => void;
  onDelete: (id: string) => void;
}) {
  const { data, isLoading } = useGetAssistantChatsQuery();
  const chats = data?.data.chats ?? [];
  const [memoryOpen, setMemoryOpen] = useState(false);
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => e.key === 'Escape' && !memoryOpen && onClose();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, memoryOpen]);

  return (
    <div role="dialog" aria-modal="true" aria-label="Your chats" className="sheet-up fixed inset-0 z-[59] flex flex-col bg-gray-100 pb-[env(safe-area-inset-bottom)] pt-[env(safe-area-inset-top)]">
      <div className="flex items-center justify-between px-4 py-3">
        <h2 className="text-lg font-extrabold text-gray-900">Your chats</h2>
        <button type="button" onClick={onClose} aria-label="Close" className="-mr-1 rounded-full p-1.5 text-gray-900 active:bg-gray-200">
          <X size={24} />
        </button>
      </div>
      <button type="button" onClick={onNew} className="mx-4 mb-2 flex items-center gap-2 rounded-xl bg-navy-50 p-3 text-[15px] font-bold text-navy-700 active:opacity-75">
        <Plus size={18} /> New chat
      </button>
      <button type="button" onClick={() => setMemoryOpen(true)} className="mx-4 mb-2 flex items-center gap-2 rounded-xl bg-white p-3 text-[15px] font-semibold text-gray-800 active:opacity-75">
        <Brain size={18} className="text-navy-600" /> What the assistant remembers
      </button>
      {memoryOpen && <MemoryModal onClose={() => setMemoryOpen(false)} />}
      {isLoading ? (
        <div className="flex flex-1 items-center justify-center text-navy-600">
          <Loader2 size={22} className="animate-spin" />
        </div>
      ) : !chats.length ? (
        <div className="flex flex-1 flex-col items-center justify-center px-8 text-center">
          <span className="flex h-14 w-14 items-center justify-center rounded-full bg-navy-50 text-navy-600">
            <MessageCircle size={26} />
          </span>
          <p className="mt-3 font-semibold text-gray-900">No chats yet</p>
          <p className="mt-1 text-sm text-gray-500">Your conversations with the assistant appear here.</p>
        </div>
      ) : (
        <ul className="flex-1 space-y-2 overflow-y-auto overscroll-contain px-4 pb-6">
          {chats.map((chat) => (
            <li
              key={chat._id}
              className={`flex items-center gap-3 rounded-xl border bg-white p-3 ${chat._id === activeId ? 'border-navy-300' : 'border-gray-200'}`}
            >
              <Link to={`/assistant/${chat._id}`} onClick={onPick} className="min-w-0 flex-1">
                <span className="block truncate text-[15px] font-semibold text-gray-900">{chat.title}</span>
                <span className="mt-0.5 block text-xs text-gray-500">{new Date(chat.updatedAt).toLocaleDateString()}</span>
              </Link>
              <button type="button" onClick={() => onDelete(chat._id)} aria-label={`Delete chat: ${chat.title}`} className="rounded-full p-1.5 text-gray-400 active:bg-red-50 active:text-red-600">
                <Trash2 size={17} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// Bildirimden gelen öğrenciye asistanın ilk sözü. Seçenekler "(Exam reminder)" ile başlar: model bunun
// hatırlatmadan geldiğini anlar (sistem talimatı); balonda bu ön ek gösterilmez (UserBubble).
const examPrefix = (r: ExamReminder) => `(Exam reminder: ${r.title}, ${r.examDate}${r.time ? ` ${r.time}` : ''}) `;
const EXAM_PREFIX_RE = /^\(Exam reminder[^)]*\)\s*/;

function ExamIntro({ reminder, onPick, disabled }: { reminder: ExamReminder; onPick: (text: string) => void; disabled: boolean }) {
  // Bildirim geç açılabilir: "yarın" yerine bugüne göre gerçek uzaklık yazılır.
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Istanbul' });
  const days = Math.round((Date.parse(reminder.examDate) - Date.parse(today)) / 86_400_000);
  const when = days === 1 ? 'is tomorrow' : days === 0 ? 'is today' : days > 1 ? `is in ${days} days` : 'has passed';
  // Seçenek metinleri sınav adını ön ekten alır (ör. "(Exam reminder: CENG213 midterm, 2026-12-09) Quiz me…").
  const options = [
    { label: 'Quiz me on the main topics', text: 'Quiz me on the main topics of this exam.' },
    { label: 'Summarize what I need to know', text: 'Make a short summary of the key topics for this exam.' },
    { label: 'Plan my study day', text: 'Make a study plan for today, starting with my weak topics.' },
    { label: 'Explain the hardest topics', text: 'Explain the topics students usually find hardest in this exam.' },
  ];
  return (
    <div className="pt-4 lg:pt-8">
      <div className="flex gap-3">
        <span className="mt-0.5 hidden h-8 w-8 shrink-0 items-center justify-center rounded-full bg-navy-50 text-navy-600 lg:flex" aria-hidden="true">
          <Bot size={17} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="inline-flex items-center gap-1.5 rounded-md bg-amber-50 px-2 py-0.5 text-xs font-semibold text-amber-700">
            <CalendarClock size={13} /> {examDayLabel(reminder.examDate)}
            {reminder.time && ` · ${reminder.time}`}
          </p>
          <p className="mt-2 text-[15px] leading-relaxed text-gray-800">
            Your exam <strong className="font-semibold">{reminder.title}</strong> {when}. {days >= 0 ? 'Want to study together? Pick a way to start, or ask me anything.' : 'Want to go over how it went?'}
          </p>
          <div className="mt-4 grid gap-2 lg:grid-cols-2">
            {options.map((o) => (
              <button
                key={o.label}
                type="button"
                disabled={disabled}
                onClick={() => onPick(examPrefix(reminder) + o.text)}
                className="rounded-xl border border-gray-200 bg-white px-4 py-3 text-left text-sm text-gray-700 transition-colors hover:border-navy-300 hover:bg-navy-50 hover:text-navy-800 disabled:opacity-50"
              >
                {o.label}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function Intro({ onPick, disabled }: { onPick: (text: string) => void; disabled: boolean }) {
  return (
    <div className="pt-6 text-center lg:pt-10 lg:text-left">
      {/* Telefon: mobil uygulamadaki giriş (ikon, başlık, kısa açıklama, alt alta örnekler) */}
      <div className="lg:hidden">
        <span className="mx-auto flex h-[52px] w-[52px] items-center justify-center rounded-full bg-navy-50 text-navy-600" aria-hidden="true">
          <Bot size={26} />
        </span>
        <h2 className="mt-2 text-xl font-extrabold text-gray-900">Study assistant</h2>
        <p className="mt-2 text-sm leading-5 text-gray-600">
          Ask about your courses. The assistant searches your notes, sets up quizzes and flashcards, and looks at your knowledge map.
        </p>
      </div>
      <h2 className="hidden text-3xl font-bold text-gray-900 lg:block">What do you want to study?</h2>
      <p className="mt-2 hidden text-gray-600 lg:block">
        Ask about a topic, get a quiz or flashcards for a note, or find out which topics need more work. Answers come from the notes you can see,
        with the pages they’re based on.
      </p>
      <div className="mt-5 grid gap-2 text-left lg:mt-6 lg:grid-cols-2">
        {EXAMPLES.map((example) => (
          <button
            key={example}
            type="button"
            disabled={disabled}
            onClick={() => onPick(example)}
            className="rounded-xl border border-gray-200 bg-white px-4 py-3 text-left text-sm text-gray-700 transition-colors hover:border-navy-300 hover:bg-navy-50 hover:text-navy-800 disabled:opacity-50"
          >
            {example}
          </button>
        ))}
      </div>
    </div>
  );
}

function Composer({
  value,
  onChange,
  onSend,
  onStop,
  streaming,
  disabled,
}: {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  onStop: () => void;
  streaming: boolean;
  disabled: boolean;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  // Yazdıkça kutu büyür (en fazla ~6 satır).
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [value]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSend();
  };
  // Enter gönderir, Shift+Enter yeni satır (telefon klavyesinde Enter yeni satırdır; gönder düğmesi kullanılır).
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && window.matchMedia('(pointer: fine)').matches) {
      e.preventDefault();
      onSend();
    }
  };

  return (
    <form onSubmit={submit} className="flex items-end gap-2 rounded-2xl border border-gray-200 bg-white py-1.5 pl-2 pr-1.5 focus-within:border-navy-400 lg:border-gray-300 lg:p-2 lg:shadow-sm">
      <textarea
        ref={ref}
        rows={1}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        maxLength={MAX_MESSAGE}
        disabled={disabled}
        placeholder="Ask about your notes…"
        aria-label="Message the study assistant"
        className="max-h-[120px] min-h-[36px] flex-1 resize-none border-0 bg-transparent px-2 py-2 text-[15px] leading-5 focus:outline-none focus:ring-0 lg:max-h-40 lg:min-h-[40px]"
      />
      {streaming ? (
        <button type="button" onClick={onStop} aria-label="Stop the answer" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-navy-800 text-white hover:bg-navy-900 lg:h-10 lg:w-10 lg:bg-gray-800 lg:hover:bg-gray-700">
          <Square size={14} fill="currentColor" />
        </button>
      ) : (
        <button
          type="submit"
          disabled={disabled || !value.trim()}
          aria-label="Send"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-navy-600 text-white hover:bg-navy-700 disabled:opacity-40 lg:h-10 lg:w-10 lg:disabled:bg-gray-200 lg:disabled:text-gray-400 lg:disabled:opacity-100"
        >
          <ArrowUp size={18} />
        </button>
      )}
    </form>
  );
}

function UserBubble({ text: raw, attachment }: { text: string; attachment?: AssistantMessage['attachment'] }) {
  const text = raw.replace(EXAM_PREFIX_RE, '');
  return (
    <div className="flex flex-col items-end gap-1.5">
      {attachment && (
        // Fotoğraflar tek PDF olarak saklanır: kart notu açar.
        <Link
          to={`/notes/${attachment.noteId}`}
          className="inline-flex max-w-[85%] items-center gap-2 rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm font-semibold text-gray-700 hover:border-navy-300"
        >
          <ImageIcon size={16} className="shrink-0 text-navy-600" />
          <span className="truncate">
            {attachment.pages ? `${attachment.pages} photo${attachment.pages > 1 ? 's' : ''}` : 'Photos'}
            {attachment.title ? ` · ${attachment.title}` : ''}
          </span>
        </Link>
      )}
      <p className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-[4px] bg-navy-600 px-3.5 py-2.5 text-[15px] leading-[21px] text-white lg:rounded-br-md lg:px-4 lg:leading-normal">{text}</p>
    </div>
  );
}

function AssistantReply({
  text,
  sources,
  cards,
  steps = [],
  streaming = false,
  incomplete,
  error,
  onStudy,
  onRegenerate,
}: {
  text: string;
  sources: AssistantSource[];
  cards: AssistantCard[];
  steps?: LiveStep[];
  streaming?: boolean;
  incomplete?: boolean;
  error?: string;
  onStudy: (study: StudyRequest) => void;
  // Sadece son cevapta: cevabı yeniden üretir (hata / yarım cevapta "Retry").
  onRegenerate?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text.replace(/[ \t]*\[\d{1,2}\]/g, '').trim());
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Pano izni yoksa sessizce geçilir.
    }
  };
  // Akış bitince sadece cevapta atıf yapılan kaynaklar listelenir.
  const cited = new Set([...text.matchAll(/\[(\d{1,2})\]/g)].map((m) => Number(m[1])));
  const shownSources = streaming ? [] : sources.filter((s) => cited.has(s.n));
  const waiting = streaming && !text && !steps.some((s) => !s.done);

  return (
    <div className="flex gap-3">
      <span className="mt-0.5 hidden h-8 w-8 shrink-0 items-center justify-center rounded-full bg-navy-50 text-navy-600 lg:flex" aria-hidden="true">
        <Bot size={17} />
      </span>
      <div className="min-w-0 flex-1">
        {steps.length > 0 && (
          <ul className={`mb-2 space-y-1.5 lg:space-y-1 ${text ? 'hidden lg:block' : ''}`}>
            {steps.map((step, i) => (
              <li key={i} className="flex items-center gap-1.5 text-sm text-gray-500">
                {step.done ? <Check size={14} className="text-emerald-600" /> : <Loader2 size={14} className="animate-spin" />}
                {step.label}
              </li>
            ))}
          </ul>
        )}
        {waiting && (
          <p className="flex items-center gap-1.5 text-sm text-gray-500">
            <Loader2 size={14} className="animate-spin" /> Thinking…
          </p>
        )}
        {text && <Markdown text={text} />}
        {streaming && text && <span className="ml-0.5 inline-block h-4 w-1.5 animate-pulse bg-gray-400 align-middle" aria-hidden="true" />}

        {/* Çizilen şekiller tam genişlikte, çalışma / bilgi haritası kartları altında yan yana */}
        {cards.map((card, i) => (card.type === 'figure' ? <FigureCard key={`f${i}`} figure={card.figure} /> : null))}
        {cards.map((card, i) =>
          card.type === 'summary' ? (
            <div key={`s${i}`} className="mt-3">
              <SummaryCard summaryId={card.summaryId} title={card.topic} fromNotes={card.fromNotes} onStudy={onStudy} />
            </div>
          ) : null
        )}
        {cards.map((card, i) =>
          card.type === 'reminder' ? (
            <div key={`r${i}`} className="mt-3">
              <ReminderCard reminder={card.reminder} />
            </div>
          ) : null
        )}
        {cards.some((card) => card.type !== 'figure' && card.type !== 'summary' && card.type !== 'reminder') && (
          <div className="mt-3 flex flex-col gap-2 lg:flex-row lg:flex-wrap">
            {cards.map((card, i) =>
              card.type === 'figure' || card.type === 'summary' || card.type === 'reminder' ? null : <StudyCard key={i} card={card} onStudy={onStudy} />
            )}
          </div>
        )}

        {shownSources.length > 0 && (
          <div className="mt-3">
            <p className="text-xs font-semibold uppercase tracking-wide text-gray-400">Sources</p>
            {/* Not başına tek satır: aynı nottan birkaç sayfa kalabalık yapmasın, sayfalar küçük bağlantılar olarak durur. */}
            <ul className="mt-1.5 space-y-1.5">
              {groupByNote(shownSources).map(({ note, pages, first }) => (
                <li key={note._id} className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm">
                  <Link to={sourceLink(first)} className="flex min-w-0 items-center gap-2 hover:text-navy-700">
                    <FileText size={14} className="shrink-0 text-navy-600" />
                    <span className="truncate font-medium text-gray-900">
                      {note.courseCode ? `${note.courseCode} – ` : ''}
                      {note.title}
                    </span>
                  </Link>
                  {pages.length > 0 && (
                    <div className="mt-1 flex flex-wrap gap-1 pl-[22px]">
                      {pages.map((page) => (
                        <Link
                          key={page}
                          to={`/notes/${note._id}?page=${page}`}
                          className="rounded bg-navy-50 px-1.5 py-0.5 text-xs font-semibold text-navy-700 hover:bg-navy-100"
                        >
                          p. {page}
                        </Link>
                      ))}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}

        {(error || incomplete) && (
          <p className="mt-2 text-sm text-amber-700">{error ?? 'This answer was cut off.'}</p>
        )}

        {!streaming && (text || onRegenerate) && (
          <div className="mt-2 flex items-center gap-1 text-gray-400">
            {text && (
              <button type="button" onClick={copy} aria-label="Copy answer" title="Copy" className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs hover:bg-gray-200/70 hover:text-gray-700">
                {copied ? <Check size={14} /> : <Copy size={14} />}
                {copied && <span>Copied</span>}
              </button>
            )}
            {onRegenerate && (
              <button
                type="button"
                onClick={onRegenerate}
                aria-label={error || incomplete ? 'Retry' : 'Regenerate answer'}
                title={error || incomplete ? 'Retry' : 'Regenerate'}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs hover:bg-gray-200/70 hover:text-gray-700"
              >
                <RotateCcw size={14} />
                {(error || incomplete) && <span>Retry</span>}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// "Sınavın Wednesday, Dec 9" gibi okunur gün (examDate İstanbul takvimiyle YYYY-MM-DD; öğle saatiyle kayma olmaz).
const examDayLabel = (day: string) =>
  new Date(`${day}T12:00:00+03:00`).toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'Europe/Istanbul' });
const reminderTimeLabel = (iso: string) =>
  new Date(iso).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Europe/Istanbul' });

// Asistanın kurduğu sınav hatırlatıcısı: sınav günü, bildirimin ne zaman geleceği ve iptal düğmesi.
function ReminderCard({ reminder }: { reminder: ExamReminder }) {
  // Kart sohbetteki anlık kopyadır; güncel durum (iptal edildi mi) sunucudan okunur.
  const { data } = useGetExamReminderQuery(reminder._id);
  const [cancel, { isLoading: cancelling }] = useCancelExamReminderMutation();
  const [error, setError] = useState('');
  const current = data?.data.reminder ?? reminder;
  const cancelled = current.status === 'cancelled';
  const past = current.examDate < new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Istanbul' });

  const onCancel = async () => {
    setError('');
    try {
      await cancel(reminder._id).unwrap();
    } catch (e) {
      setError(getErrorMessage(e));
    }
  };

  return (
    <div className={`flex items-start gap-3 rounded-xl border bg-white px-3.5 py-3 text-sm ${cancelled ? 'border-gray-200' : 'border-amber-200'}`}>
      <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full ${cancelled ? 'bg-gray-100 text-gray-400' : 'bg-amber-50 text-amber-600'}`}>
        {cancelled ? <BellOff size={18} /> : <CalendarClock size={18} />}
      </span>
      <div className="min-w-0 flex-1">
        <p className={`font-semibold ${cancelled ? 'text-gray-500 line-through' : 'text-gray-900'}`}>{current.title}</p>
        <p className="text-gray-600">
          {examDayLabel(current.examDate)}
          {current.time && ` · ${current.time}`}
        </p>
        <p className="mt-1 text-xs text-gray-500">
          {cancelled
            ? 'Reminder cancelled.'
            : current.status === 'sent'
              ? 'Reminder sent.'
              : current.remindAt
                ? `I’ll remind you ${reminderTimeLabel(current.remindAt)}.`
                : 'Your exam is tomorrow, so there’s no separate reminder.'}
        </p>
        {error && <p className="mt-1 text-xs text-red-600">{error}</p>}
      </div>
      {!cancelled && !past && (
        <button
          type="button"
          onClick={onCancel}
          disabled={cancelling}
          className="shrink-0 rounded-lg px-2 py-1 text-xs font-semibold text-gray-500 hover:bg-gray-100 hover:text-gray-800"
        >
          Cancel
        </button>
      )}
    </div>
  );
}

const STUDY_LABELS = { 'note-quiz': 'Quiz from the note', quiz: 'Practice quiz', flashcards: 'Flashcards' } as const;

function StudyCard({ card, onStudy }: { card: Exclude<AssistantCard, { type: 'figure' } | { type: 'summary' } | { type: 'reminder' }>; onStudy: (study: StudyRequest) => void }) {
  if (card.type === 'quiz') {
    // Asistanın yazdığı konu quizi: nota bağlı değil, pencere sohbetteki soruları açar.
    return (
      <button
        type="button"
        onClick={() => onStudy({ topic: card.topic, questions: card.questions })}
        className="flex w-full items-center gap-2.5 rounded-xl border border-navy-200 bg-white px-3 py-3 text-left text-sm hover:bg-navy-50 lg:inline-flex lg:w-auto lg:max-w-full lg:px-3.5 lg:py-2.5"
      >
        <ListChecks size={18} className="shrink-0 text-navy-600" />
        <span className="min-w-0">
          <span className="block font-semibold text-navy-800">Start: Quiz · {card.questions.length} questions</span>
          <span className="block truncate text-xs text-gray-500">{card.topic}</span>
        </span>
      </button>
    );
  }
  if (card.type === 'knowledge') {
    return (
      <Link to="/knowledge" className="flex w-full items-center gap-2 rounded-xl border border-navy-200 bg-white px-3 py-3 text-sm font-semibold text-navy-800 hover:bg-navy-50 lg:inline-flex lg:w-auto lg:border-gray-200 lg:px-3.5 lg:py-2.5 lg:text-gray-800 lg:hover:border-navy-300">
        <Network size={16} className="text-navy-600" /> Open your knowledge map <ArrowRight size={14} />
      </Link>
    );
  }
  const Icon = card.studyKind === 'flashcards' ? Layers : ListChecks;
  // Sorular hangi nottan: başlık + yükleyen ("Your note" / "by …") ve notu açan bağlantı.
  const owner = card.noteAuthor === 'You' ? 'Your note' : card.noteAuthor ? `by ${card.noteAuthor}` : '';
  return (
    <div className="flex w-full items-stretch overflow-hidden rounded-xl border border-navy-200 bg-white text-sm lg:inline-flex lg:w-auto lg:max-w-full">
      <button
        type="button"
        onClick={() => onStudy({ noteId: card.noteId, kind: card.studyKind, count: card.count })}
        className="flex min-w-0 flex-1 items-center gap-2.5 px-3 py-3 text-left hover:bg-navy-50 lg:flex-initial lg:px-3.5 lg:py-2.5"
      >
        <Icon size={18} className="shrink-0 text-navy-600" />
        <span className="min-w-0">
          <span className="block font-semibold text-navy-800">Start: {STUDY_LABELS[card.studyKind]}
            {card.count && ` · ${card.count} ${card.studyKind === 'flashcards' ? 'cards' : 'questions'}`}
          </span>
          <span className="block truncate text-xs text-gray-500">
            {card.noteTitle}
            {owner && ` · ${owner}`}
          </span>
        </span>
      </button>
      <Link
        to={`/notes/${card.noteId}`}
        className="flex shrink-0 items-center border-l border-navy-100 px-3 text-xs font-semibold text-navy-600 hover:bg-navy-50"
      >
        Open note
      </Link>
    </div>
  );
}

// Kaynakları nota göre toplar (ilk geçiş sırasıyla); sayfalar sıralı ve tekil.
const groupByNote = (sources: AssistantSource[]) => {
  const groups = new Map<string, { note: AssistantSource['note']; pages: number[]; first: AssistantSource }>();
  for (const s of sources) {
    const g = groups.get(s.note._id) ?? { note: s.note, pages: [], first: s };
    if (s.page && !g.pages.includes(s.page)) g.pages.push(s.page);
    groups.set(s.note._id, g);
  }
  return [...groups.values()].map((g) => ({ ...g, pages: g.pages.sort((x, y) => x - y) }));
};

const sourceLink = (source: AssistantSource) => `/notes/${source.note._id}${source.page ? `?page=${source.page}` : ''}`;

// Asistanın kalıcı hafızası: öğrencinin kaydettirdiği tercihler / bilgiler; buradan silinebilir.
function MemoryModal({ onClose }: { onClose: () => void }) {
  const { data, isLoading, isError, error } = useAssistantMemoriesQuery();
  const [remove, { isLoading: removing }] = useDeleteAssistantMemoryMutation();
  const memories = data?.data.memories ?? [];
  return (
    <Modal title="What the assistant remembers" onClose={onClose} size="sm">
      <p className="text-sm text-gray-500">
        Ask the assistant to remember something (“remember that I prefer short answers”) and it will use it in every chat. You can remove items here or ask it to forget them.
      </p>
      {isLoading ? (
        <p className="mt-4 flex items-center gap-2 text-sm text-gray-500">
          <Loader2 size={15} className="animate-spin" /> Loading…
        </p>
      ) : isError ? (
        <Alert className="mt-4">{getErrorMessage(error)}</Alert>
      ) : !memories.length ? (
        <p className="mt-4 rounded-lg bg-gray-50 px-3 py-3 text-sm text-gray-500">Nothing saved yet.</p>
      ) : (
        <ul className="mt-4 space-y-1.5">
          {memories.map((m) => (
            <li key={m._id} className="flex items-start gap-2 rounded-lg border border-gray-200 px-3 py-2 text-sm text-gray-800">
              <span className="min-w-0 flex-1 break-words">{m.text}</span>
              <button
                type="button"
                disabled={removing}
                onClick={() => void remove(m._id)}
                aria-label={`Forget: ${m.text}`}
                className="shrink-0 rounded p-1 text-gray-400 hover:bg-red-50 hover:text-red-600"
              >
                <Trash2 size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}
