import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ArrowRight, ArrowUp, Bot, Check, FileText, History, Layers, ListChecks, Loader2, Network, Plus, Square, Trash2, X } from 'lucide-react';
import PageLayout from '@/components/layout/PageLayout';
import Alert from '@/components/common/Alert';
import StudyModal, { ChatQuizModal } from '@/components/notes/StudyModal';
import FigureCard from '@/components/ai/FigureCard';
import SummaryCard from '@/components/ai/SummaryCard';
import { useDialog } from '@/components/common/DialogProvider';
import { useAppDispatch, useAppSelector } from '@/app/hooks';
import { aiApi, useDeleteAssistantChatMutation, useGetAiStatusQuery, useGetAssistantChatQuery, useGetAssistantChatsQuery } from '@/services/aiApi';
import { useGetNoteQuery } from '@/services/notesApi';
import { AssistantRequestError, streamAssistantMessage } from '@/lib/assistantStream';
import { getErrorMessage } from '@/lib/getErrorMessage';
import { timeAgo } from '@/lib/format';
import type { AssistantCard, AssistantMessage, AssistantSource, QuizQuestion, StudyKind } from '@/types/api';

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

  const send = async (raw: string, noteOverride?: string | null) => {
    const message = raw.trim();
    if (!message || streaming || !token) return;
    setInput('');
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
    setThread((t) => ({ ...t, messages: [...t.messages, ...unfinished, userMessage] }));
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

  // Yeni içerik gelince, öğrenci zaten en alttaysa sayfa aşağı kayar (yukarıda okuyorsa kaydırılmaz).
  const nearBottom = useRef(true);
  useEffect(() => {
    const onScroll = () => {
      nearBottom.current = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 160;
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);
  const endRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (nearBottom.current) endRef.current?.scrollIntoView({ block: 'end' });
  }, [thread.messages.length, live?.text, live?.steps.length, live?.cards.length]);

  const [study, setStudy] = useState<StudyRequest | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);

  const loadingChat = !!chatId && thread.id !== chatId && !chatQuery.isError;
  const empty = !chatId && !thread.messages.length && !live;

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

        <div className="mx-auto flex min-h-[calc(100vh-12rem)] w-full max-w-3xl flex-col">
          <header className="flex items-center gap-2">
            <h1 className="flex min-w-0 items-center gap-2 text-xl font-bold text-gray-900">
              <Bot size={22} className="shrink-0 text-navy-600" />
              <span className="truncate">{thread.title || 'Study assistant'}</span>
            </h1>
            <div className="ml-auto flex shrink-0 gap-1 lg:hidden">
              <button type="button" onClick={() => setHistoryOpen((o) => !o)} className="btn-secondary px-3 py-1.5 text-sm" aria-expanded={historyOpen}>
                <History size={15} /> Chats
              </button>
              {!empty && (
                <button type="button" onClick={newChat} className="btn-secondary px-3 py-1.5 text-sm">
                  <Plus size={15} /> New
                </button>
              )}
            </div>
          </header>
          {historyOpen && <div className="card mt-3 p-3 lg:hidden">{chatList}</div>}

          <div className="flex-1 py-5">
            {chatQuery.isError && chatId ? (
              <Alert>{getErrorMessage(chatQuery.error)}</Alert>
            ) : loadingChat ? (
              <p className="flex items-center gap-2 text-sm text-gray-500">
                <Loader2 size={15} className="animate-spin" /> Loading chat…
              </p>
            ) : empty ? (
              <Intro onPick={send} disabled={!aiEnabled} />
            ) : (
              <ol className="space-y-6">
                {thread.messages.map((m) => (
                  <li key={m._id}>
                    {m.role === 'user' ? (
                      <UserBubble text={m.text} />
                    ) : (
                      <AssistantReply text={m.text} sources={m.sources ?? []} cards={m.cards ?? []} incomplete={m.incomplete} onStudy={setStudy} />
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
                    />
                  </li>
                )}
              </ol>
            )}
            <div ref={endRef} />
          </div>

          <div className="sticky bottom-[calc(4rem+env(safe-area-inset-bottom))] z-10 -mx-1 bg-gray-100/95 px-1 pb-3 pt-2 backdrop-blur md:bottom-0">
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
            <Composer value={input} onChange={setInput} onSend={() => send(input)} onStop={stop} streaming={streaming} disabled={!aiEnabled || loadingChat} />
            <p className="mt-1.5 text-center text-[11px] text-gray-400">The assistant can make mistakes. Check the cited pages.</p>
          </div>
        </div>
      </div>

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
  return (
    <nav aria-label="Assistant chats">
      <button type="button" onClick={onNew} className="btn-primary w-full justify-center py-2 text-sm">
        <Plus size={16} /> New chat
      </button>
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

function Intro({ onPick, disabled }: { onPick: (text: string) => void; disabled: boolean }) {
  return (
    <div className="pt-4 sm:pt-10">
      <h2 className="text-2xl font-bold text-gray-900 sm:text-3xl">What do you want to study?</h2>
      <p className="mt-2 text-gray-600">
        Ask about a topic, get a quiz or flashcards for a note, or find out which topics need more work. Answers come from the notes you can see,
        with the pages they’re based on.
      </p>
      <div className="mt-6 grid gap-2 sm:grid-cols-2">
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
    <form onSubmit={submit} className="flex items-end gap-2 rounded-2xl border border-gray-300 bg-white p-2 shadow-sm focus-within:border-navy-400">
      <textarea
        ref={ref}
        rows={1}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        maxLength={MAX_MESSAGE}
        disabled={disabled}
        placeholder="Ask the study assistant"
        aria-label="Message the study assistant"
        className="max-h-40 min-h-[40px] flex-1 resize-none border-0 bg-transparent px-2 py-2 text-[15px] focus:outline-none focus:ring-0"
      />
      {streaming ? (
        <button type="button" onClick={onStop} aria-label="Stop the answer" className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-gray-800 text-white hover:bg-gray-700">
          <Square size={14} fill="currentColor" />
        </button>
      ) : (
        <button
          type="submit"
          disabled={disabled || !value.trim()}
          aria-label="Send"
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-navy-600 text-white hover:bg-navy-700 disabled:bg-gray-200 disabled:text-gray-400"
        >
          <ArrowUp size={18} />
        </button>
      )}
    </form>
  );
}

function UserBubble({ text }: { text: string }) {
  return (
    <div className="flex justify-end">
      <p className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-navy-600 px-4 py-2.5 text-[15px] text-white">{text}</p>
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
}: {
  text: string;
  sources: AssistantSource[];
  cards: AssistantCard[];
  steps?: LiveStep[];
  streaming?: boolean;
  incomplete?: boolean;
  error?: string;
  onStudy: (study: StudyRequest) => void;
}) {
  // Akış bitince sadece cevapta atıf yapılan kaynaklar listelenir.
  const cited = new Set([...text.matchAll(/\[(\d{1,2})\]/g)].map((m) => Number(m[1])));
  const shownSources = streaming ? [] : sources.filter((s) => cited.has(s.n));
  const waiting = streaming && !text && !steps.some((s) => !s.done);

  return (
    <div className="flex gap-3">
      <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-navy-50 text-navy-600" aria-hidden="true">
        <Bot size={17} />
      </span>
      <div className="min-w-0 flex-1">
        {steps.length > 0 && (
          <ul className="mb-2 space-y-1">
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
        {text && <RichText text={text} />}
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
        {cards.some((card) => card.type !== 'figure' && card.type !== 'summary') && (
          <div className="mt-3 flex flex-wrap gap-2">
            {cards.map((card, i) => (card.type === 'figure' || card.type === 'summary' ? null : <StudyCard key={i} card={card} onStudy={onStudy} />))}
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
      </div>
    </div>
  );
}

const STUDY_LABELS = { 'note-quiz': 'Quiz from the note', quiz: 'Practice quiz', flashcards: 'Flashcards' } as const;

function StudyCard({ card, onStudy }: { card: Exclude<AssistantCard, { type: 'figure' } | { type: 'summary' }>; onStudy: (study: StudyRequest) => void }) {
  if (card.type === 'quiz') {
    // Asistanın yazdığı konu quizi: nota bağlı değil, pencere sohbetteki soruları açar.
    return (
      <button
        type="button"
        onClick={() => onStudy({ topic: card.topic, questions: card.questions })}
        className="inline-flex max-w-full items-center gap-2.5 rounded-xl border border-navy-200 bg-white px-3.5 py-2.5 text-left text-sm hover:bg-navy-50"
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
      <Link to="/knowledge" className="inline-flex items-center gap-2 rounded-xl border border-gray-200 bg-white px-3.5 py-2.5 text-sm font-semibold text-gray-800 hover:border-navy-300 hover:bg-navy-50">
        <Network size={16} className="text-navy-600" /> Open your knowledge map <ArrowRight size={14} />
      </Link>
    );
  }
  const Icon = card.studyKind === 'flashcards' ? Layers : ListChecks;
  // Sorular hangi nottan: başlık + yükleyen ("Your note" / "by …") ve notu açan bağlantı.
  const owner = card.noteAuthor === 'You' ? 'Your note' : card.noteAuthor ? `by ${card.noteAuthor}` : '';
  return (
    <div className="inline-flex max-w-full items-stretch overflow-hidden rounded-xl border border-navy-200 bg-white text-sm">
      <button
        type="button"
        onClick={() => onStudy({ noteId: card.noteId, kind: card.studyKind, count: card.count })}
        className="flex min-w-0 items-center gap-2.5 px-3.5 py-2.5 text-left hover:bg-navy-50"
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

// Asistanın düz metni: boş satırla ayrılan paragraflar, "- " / "1. " ile başlayan satırlar liste, [n] kaynak
// atfı (kaynağın sayfasına gider). Markdown kalın / başlık işaretleri temizlenir.
const LIST_ITEM = /^\s*([-•*]|\d+[.)])\s+/;

function RichText({ text }: { text: string }) {
  // Ardışık madde satırları bir liste, diğer satırlar paragraf olur ("Üç türü var:" + altındaki maddeler gibi).
  // Boş satır grubu kapatır: sonraki satır (aynı türden olsa da) yeni paragraf / liste başlatır.
  const groups: { list: boolean; lines: string[]; closed: boolean }[] = [];
  for (const block of stripCitations(text).replace(/\*\*|__/g, '').replace(/^#+\s*/gm, '').split(/\n\s*\n/)) {
    for (const line of block.split('\n').filter((l) => l.trim())) {
      const list = LIST_ITEM.test(line);
      const last = groups.at(-1);
      if (last && !last.closed && last.list === list) last.lines.push(line);
      else groups.push({ list, lines: [line], closed: false });
    }
    const last = groups.at(-1);
    if (last) last.closed = true;
  }
  return (
    <div className="space-y-2.5 text-[15px] leading-relaxed text-gray-800">
      {groups.map(({ list, lines }, i) => {
        if (list) {
          const ordered = /^\s*\d/.test(lines[0]);
          const ListTag = ordered ? 'ol' : 'ul';
          return (
            <ListTag key={i} className={`space-y-1 pl-5 ${ordered ? 'list-decimal' : 'list-disc'}`}>
              {lines.map((l, j) => (
                <li key={j} className="break-words">
                  {l.replace(LIST_ITEM, '')}
                </li>
              ))}
            </ListTag>
          );
        }
        return (
          <p key={i} className="whitespace-pre-line break-words">
            {lines.join('\n').trim()}
          </p>
        );
      })}
    </div>
  );
}

// [n] atıfları metinde gösterilmez: kaynak sayfalar cevabın altında listelenir. Model yine [n] yazar, çünkü
// backend altta hangi kaynakların listeleneceğini bu atıflardan seçer.
const stripCitations = (text: string) => text.replace(/[ \t]*\[\d{1,2}\]/g, '');
