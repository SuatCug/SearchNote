import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Bot, Check, ChevronLeft, ChevronRight, ExternalLink, FileText, ListOrdered, RotateCcw, Sparkles, X } from 'lucide-react';
import MathText from '@/components/common/MathText';
import Modal from '@/components/common/Modal';
import StepProgress, { type ProgressStep } from '@/components/common/StepProgress';
import { useAppDispatch } from '@/app/hooks';
import { aiApi, useGetAiStatusQuery, useGetStudySetQuery, usePollStudySetQuery, useRecordQuizAnswerMutation } from '@/services/aiApi';
import { getErrorMessage } from '@/lib/getErrorMessage';
import type { Flashcard, QuizQuestion, StudyKind } from '@/types/api';

interface StudyModalProps {
  noteId: string;
  kind: StudyKind;
  // true: 'quiz' doğrudan yeni sorularla açılır, mod seçimi gösterilmez (ör. asistan kartından).
  skipChooser?: boolean;
  // İstenen soru / kart sayısı: ilk sette yalnız bu kadarı gösterilir (set yine tam hazırlanır ve önbellekte kalır).
  count?: number;
  // Asistan sohbetinden açıldıysa: "Review with the assistant" pencereyi kapatıp değerlendirmeyi aynı sohbete gönderir.
  onReview?: (ask: string) => void;
  onClose: () => void;
}

const TITLES: Record<StudyKind, string> = {
  quiz: 'New questions',
  'note-quiz': 'Questions from the note',
  'topic-quiz': 'More new questions',
  flashcards: 'Flashcards',
};

type QuizKind = 'quiz' | 'note-quiz' | 'topic-quiz';

// Üretim sırasında gösterilen adımlar (geçişler tahmini sürelere göre). Quiz'ler kademeli gelir: adımlar ilk soru
// hazır olana kadar (birkaç saniye) görünür, kalan sorular öğrenci çözerken yüklenir. Flashcard ~15 sn.
const LOADING_STEPS: Record<StudyKind, ProgressStep[]> = {
  quiz: [
    { label: 'Reading the note', at: 0 },
    { label: 'Finding the note’s topics and methods', at: 2500 },
    { label: 'Loading the questions', at: 5000 },
  ],
  'note-quiz': [
    { label: 'Reading the note', at: 0 },
    { label: 'Finding the note’s own questions', at: 2500 },
    { label: 'Loading the questions', at: 5000 },
  ],
  'topic-quiz': [
    { label: 'Looking at this note’s topics', at: 0 },
    { label: 'Loading the questions', at: 3000 },
  ],
  flashcards: [
    { label: 'Reading the note', at: 0 },
    { label: 'Picking the key terms', at: 3000 },
    { label: 'Making the flashcards', at: 7000 },
  ],
};

// "More questions from the note" turu üretilirken.
const NOTE_MORE_STEPS: ProgressStep[] = [
  { label: 'Reading the note again', at: 0 },
  { label: 'Finding parts you haven’t practised', at: 2500 },
  { label: 'Loading the questions', at: 5000 },
];

// Üretim sürerken beklenen soru sayısı (sunucu her turda 10 soru üretir); sayaç "Question 2 of 10" gösterir.
const EXPECTED_QUESTIONS = 10;
// Üretimi süren quiz'in yeni soruları bu aralıkla çekilir.
const POLL_MS = 2500;

// Quiz açılınca önce mod seçilir: notta anlatılanlardan sorular ya da notun konuları ve yöntemleriyle yazılmış yeni
// sorular (notun dışına çıkmaz; dışına çıkan sorular quiz bitince "More new questions"tadır).
const QUIZ_MODES: { kind: 'note-quiz' | 'quiz'; title: string; text: string; icon: typeof FileText }[] = [
  {
    kind: 'note-quiz',
    title: 'Questions from the note',
    text: 'The note’s own questions word for word, then questions on its terms and definitions.',
    icon: FileText,
  },
  {
    kind: 'quiz',
    title: 'New questions',
    text: 'New questions the AI writes on the note’s topics, with different numbers and examples.',
    icon: Sparkles,
  },
];

function QuizModeChooser({ onChoose }: { onChoose: (kind: 'note-quiz' | 'quiz') => void }) {
  return (
    <div className="px-5 py-5 sm:px-6">
      <p className="text-center text-base font-semibold text-navy-700">How do you want to practise?</p>
      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        {QUIZ_MODES.map(({ kind, title, text, icon: Icon }) => (
          <button
            key={kind}
            type="button"
            onClick={() => onChoose(kind)}
            className="flex flex-col items-center gap-2 rounded-xl border border-gray-200 p-4 text-center transition-colors hover:border-navy-300 hover:bg-navy-50/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy-500"
          >
            <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-navy-50 text-navy-700">
              <Icon size={18} />
            </span>
            <span className="text-[15px] font-semibold text-gray-900">{title}</span>
            <span className="text-sm leading-relaxed text-gray-600">{text}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

// Notta soru bulunamadıysa: diğer moda geçiş.
function NoNoteQuestions({ onNewQuestions }: { onNewQuestions: () => void }) {
  return (
    <div className="px-6 py-12 text-center">
      <p className="text-[15px] font-semibold text-gray-900">No questions in this note</p>
      <p className="mt-1 text-sm text-gray-600">
        We couldn’t find any exam questions, exercises or examples in it. The AI can write new questions instead.
      </p>
      <button type="button" onClick={onNewQuestions} className="btn-primary mt-5">
        <Sparkles size={15} /> Create new questions
      </button>
    </div>
  );
}

// Hazırlanırken içeriğin yerinde duran iskelet: quiz'de soru + 4 şık, flashcard'da kart.
function StudySkeleton({ kind }: { kind: StudyKind }) {
  if (kind === 'flashcards') {
    return <span className="skeleton-box mt-6 block h-44 w-full rounded-xl" />;
  }
  return (
    <div className="mt-6 space-y-3">
      <span className="skeleton-box block h-4 w-[85%] rounded" />
      <span className="skeleton-box block h-4 w-[55%] rounded" />
      <div className="space-y-2 pt-2">
        {[0, 1, 2, 3].map((i) => (
          <span key={i} className="skeleton-box block h-11 w-full rounded-lg" />
        ))}
      </div>
    </div>
  );
}

// Nottan üretilen quiz ya da flashcard'lar. İlk açılışta set üretilir (birkaç saniye sürer), sonra kayıtlıdır.
// Quiz istenince önce mod seçilir (notun soruları / yeni sorular). Quiz bitince "Start over" aynı soruları baştan
// açar, "Choose another quiz type" bu seçime döner;
// yeni sorulardan sonra aynı pencerede "konu pratiği"ne (More new questions) geçilebilir.
export default function StudyModal({ noteId, kind: initialKind, skipChooser = false, count, onReview, onClose }: StudyModalProps) {
  const [kind, setKind] = useState<StudyKind | null>(initialKind === 'quiz' && !skipChooser ? null : initialKind);
  // "More questions from the note": notun sorularının ek turları (yine yalnız nottan). Mod seçimine dönünce sıfırlanır.
  const [noteMore, setNoteMore] = useState(false);
  const more = kind === 'note-quiz' && noteMore;
  // Konu pratiği ve ek not turları her açılışta sunucuya sorulur: bitirilen turun yerine sıradaki (ya da yeni) tur gelir.
  const rounds = kind === 'topic-quiz' || more;
  const setArgs = useMemo(() => ({ noteId, kind: kind ?? 'quiz', ...(more && { more: true }) }), [noteId, kind, more]);
  const { data, error, isFetching, refetch } = useGetStudySetQuery(setArgs, { skip: !kind, refetchOnMountOrArgChange: rounds });
  const set = kind ? data?.data.set : undefined;
  const generating = !!set && set.kind !== 'flashcards' && !!set.generating;
  // Kademeli üretim: ilk sorular geldikten sonra kalanlar arka planda çekilir ve aynı önbellek kaydına yazılır
  // (Quiz yeni soruları destenin sonuna ekler). Bu yenilemeler yükleme ekranı açmaz.
  const { data: polled } = usePollStudySetQuery(
    { noteId, kind: kind ?? 'quiz', ...(set && set.kind !== 'flashcards' && set.start !== undefined && { start: set.start }) },
    { skip: !generating, pollingInterval: POLL_MS }
  );
  const dispatch = useAppDispatch();
  useEffect(() => {
    const live = polled?.data.set;
    if (!live || live.kind === 'flashcards') return;
    dispatch(
      aiApi.util.updateQueryData('getStudySet', setArgs, (draft) => {
        const current = draft.data.set;
        if (current.kind !== live.kind || (current.start ?? 0) !== (live.start ?? 0)) return;
        if (live.items.length >= current.items.length) draft.data.set = live;
      })
    );
  }, [polled, dispatch, setArgs]);
  const loading = !!kind && isFetching && (!set || set.kind !== kind || (rounds && !generating));
  // Üretim bitince adım listesi hemen kapanmaz: kalan adımlar hızlıca tamamlanır (StepProgress onDone), sonra
  // içerik gösterilir. Hata olursa beklemeden hata gösterilir.
  const [progressOpen, setProgressOpen] = useState(false);
  if (loading && !progressOpen) setProgressOpen(true);
  if (!loading && progressOpen && error) setProgressOpen(false);
  const closeProgress = useCallback(() => setProgressOpen(false), []);
  // Sayı sınırı sadece istenen türün ilk setinde geçerli ("More new questions" turları tam boyutludur).
  const limit = count && set && set.kind === initialKind && !rounds ? count : undefined;

  if (!kind) {
    return (
      <Modal title="Practice quiz" onClose={onClose} size="lg">
        <QuizModeChooser onChoose={setKind} />
      </Modal>
    );
  }

  return (
    <Modal title={TITLES[kind]} onClose={onClose} size="lg" tall>
      {progressOpen ? (
        <StepProgress
          key={more ? 'note-more' : kind}
          className="px-5 py-6 sm:px-6"
          steps={more ? NOTE_MORE_STEPS : LOADING_STEPS[kind]}
          finished={!loading}
          onDone={closeProgress}
          // "Uzun sürüyor" uyarısı: tahmini sürenin belirgin şekilde aşılması.
          slowAfterMs={45000}
          note={
            kind === 'flashcards'
              ? 'The first time takes about 15 seconds. After that it opens instantly.'
              : 'You can start in a few seconds. More questions load while you answer.'
          }
        >
          <StudySkeleton kind={kind} />
        </StepProgress>
      ) : error ? (
        <div className="px-6 py-12 text-center">
          <p className="text-sm text-gray-700">{getErrorMessage(error)}</p>
          <button type="button" onClick={() => refetch()} className="btn-secondary mt-4">
            Try again
          </button>
        </div>
      ) : set?.kind === 'note-quiz' && !set.items.length ? (
        <NoNoteQuestions onNewQuestions={() => setKind('quiz')} />
      ) : set?.kind === 'quiz' || set?.kind === 'note-quiz' || set?.kind === 'topic-quiz' ? (
        <>
          {set.mock && <DemoNotice />}
          {set.kind === 'topic-quiz' && <TopicNotice />}
          <Quiz
            key={`${set.kind}-${set.start ?? 0}`}
            noteId={noteId}
            kind={set.kind}
            questions={limit ? set.items.slice(0, limit) : set.items}
            generating={!!set.generating && (!limit || set.items.length < limit)}
            expected={limit}
            start={set.start ?? 0}
            onReview={onReview}
            // Bitiş ekranındaki "sıradaki adım" (üçüncü buton), aynı türden bir tur daha: notun sorularından sonra yine
            // nottan, öncekileri tekrarlamayan sorular; yeni sorulardan (ve devam turlarından) sonra aynı konulardan
            // notun dışına çıkan sorular.
            nextStep={
              set.kind === 'note-quiz'
                ? { label: 'More questions from the note', go: () => (noteMore ? refetch() : setNoteMore(true)) }
                : set.kind === 'topic-quiz'
                  ? { label: 'More new questions', go: () => refetch() }
                  : set.items.some((q) => q.topic)
                    ? { label: 'More new questions', go: () => setKind('topic-quiz') }
                    : undefined
            }
            // "Choose another quiz type": mod seçimine döner (notun soruları / yeni sorular).
            onChangeMode={() => {
              setKind(null);
              setNoteMore(false);
            }}
          />
        </>
      ) : set?.kind === 'flashcards' ? (
        <>
          {set.mock && <DemoNotice />}
          <Flashcards cards={limit ? set.items.slice(0, limit) : set.items} />
        </>
      ) : null}
    </Modal>
  );
}

// Yerel deneme modu: içerik notun satırlarından hazırlanmış örnektir.
function DemoNotice() {
  return (
    <p className="mx-5 mt-3 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
      Demo mode: these are sample items made from the note’s lines, not real AI output.
    </p>
  );
}

// Konu pratiği soruları notta yazmayabilir: sayfa bağlantısı yoktur.
function TopicNotice() {
  return (
    <p className="mx-5 mt-3 rounded-lg bg-navy-50 px-3 py-2 text-xs text-navy-800">
      These questions go beyond the note. The AI wrote them on the note’s topics, so they don’t point to a page.
    </p>
  );
}

// Sorunun / kartın geldiği sayfa yeni sekmede açılır: quiz yarıda kalmaz.
// Çözüm metni: "1. ..." gibi numaralı satırlar adım olarak, diğer satırlar (ör. son cevap) paragraf olarak gösterilir.
function SolutionSteps({ text }: { text: string }) {
  const lines = text
    // Birden çok satıra yayılmış \[ ... \] formülü tek satıra alınır (yoksa satırlara bölünürken formül kopardı).
    .replace(/\\\[[\s\S]+?\\\]/g, (m) => m.replace(/\s*\n\s*/g, ' '))
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  // Eski setlerde çözüm numarasız tek paragraf olabilir: o zaman düz metin gibi gösterilir.
  const hasSteps = lines.some((l) => /^\d+[.)]\s/.test(l));
  return (
    <div className="mt-1.5 space-y-1.5 text-sm leading-relaxed text-gray-800">
      {lines.map((line, i) => {
        const step = /^(\d+)[.)]\s+(.*)$/.exec(line);
        return step ? (
          <div key={i} className="flex gap-2">
            <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-navy-600 text-[11px] font-bold text-white">
              {step[1]}
            </span>
            <p className="min-w-0 flex-1 break-words"><MathText text={step[2]} /></p>
          </div>
        ) : (
          <p key={i} className={`break-words ${hasSteps ? 'font-medium' : ''}`}>
            <MathText text={line} />
          </p>
        );
      })}
    </div>
  );
}

function PageLink({ noteId, page }: { noteId: string; page: number | null }) {
  if (!page) return null;
  return (
    <a
      href={`/notes/${noteId}?page=${page}`}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1 text-xs font-semibold text-navy-600 hover:underline"
    >
      See page {page} <ExternalLink size={11} aria-hidden="true" />
      <span className="sr-only">(opens in a new tab)</span>
    </a>
  );
}

const shuffle = <T,>(list: T[]) => {
  const result = [...list];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
};

// Her açılışta ve "Start over"da şıkların yerleri karışır (ezber olmasın); sorular da karışır, ama notta
// anlatılanlardan yazılan sorularda (note-quiz) notun sayfa sırası korunur.
// index / order asıl sıralardır: cevap kaydı ve doğruluk kontrolü bunlarla yapılır.
// offset: kademeli üretimde sonradan gelen soruların asıl sırası offset'ten başlar (destenin sonuna eklenirler).
const deal = (questions: QuizQuestion[], keepOrder = false, offset = 0) => {
  const deck = questions.map((q, i) => ({ q, index: offset + i, order: shuffle(q.options.map((_, j) => j)) }));
  return keepOrder ? deck : shuffle(deck);
};

// Asistana giden değerlendirme isteği: skor ve yanlış yapılan sorular (asistan hangi konuların eksik olduğunu görsün).
// Mesaj sınırı 1000 karakter: en fazla 5 soru, her biri kısaltılarak.
const reviewAsk = (score: number, questions: QuizQuestion[], missed: string[], noteId?: string) => {
  const list = missed
    .slice(0, 5)
    .map((q) => `- ${q.length > 110 ? `${q.slice(0, 110)}…` : q}`)
    .join('\n');
  const what = noteId ? 'a quiz on this note' : 'the quiz you made';
  return (
    `I just finished ${what} and got ${score} of ${questions.length} right.` +
    (list ? ` I got these wrong:\n${list}\n` : ' ') +
    (noteId ? 'Which topics should I work on, and where in the note are they explained?' : 'Explain what I got wrong and what I should review.')
  );
};

function Quiz({
  noteId,
  kind,
  questions,
  generating,
  start,
  expected = EXPECTED_QUESTIONS,
  nextStep,
  onChangeMode,
  onReview,
}: {
  // Yoksa (asistanın sohbette yazdığı konu quizi) cevaplar bilgi haritasına kaydedilmez.
  noteId?: string;
  kind: QuizKind;
  questions: QuizQuestion[];
  // Sorular hâlâ üretiliyor: yeni gelenler destenin sonuna eklenir, son soruya gelen öğrenci kısa süre bekler.
  generating: boolean;
  // Konu pratiğinde turun ilk sorusunun sırası.
  start: number;
  // Üretim sürerken sayaçta gösterilecek toplam (istenen soru sayısı ya da varsayılan 10).
  expected?: number;
  // Quiz bitince sıradaki adım (ana buton): notun sorularından sonra yeni sorular, yeni sorulardan sonra bir tur daha.
  nextStep?: { label: string; go: () => void };
  // Quiz bitince "Choose another quiz type": mod seçim ekranına dönüş ("Start over" ise aynı soruları baştan açar).
  onChangeMode?: () => void;
  // Verilirse "Review with the assistant" yeni sohbet açmaz, isteği açık sohbete gönderir.
  onReview?: (ask: string) => void;
}) {
  const [recordAnswer] = useRecordQuizAnswerMutation();
  const aiEnabled = Boolean(useGetAiStatusQuery().data?.data.enabled);
  const keepOrder = kind === 'note-quiz';
  const rootRef = useRef<HTMLDivElement>(null);
  const [deck, setDeck] = useState(() => deal(questions, keepOrder));
  // Desteye alınmış soru sayısı: yeni sorular gelince yalnız onlar karıştırılıp sona eklenir (çözülenler yerinde kalır).
  const [dealt, setDealt] = useState(questions.length);
  if (questions.length > dealt) {
    setDeck((d) => [...d, ...deal(questions.slice(dealt), keepOrder, dealt)]);
    setDealt(questions.length);
  }
  const [index, setIndex] = useState(0);
  // Seçilen şıkkın asıl sırası.
  const [picked, setPicked] = useState<number | null>(null);
  const [score, setScore] = useState(0);
  // Yanlış cevaplanan sorular (asistana değerlendirme için gönderilir).
  const [missed, setMissed] = useState<string[]>([]);
  // Adım adım çözüm açık mı (her soruda kapalı başlar).
  const [showSolution, setShowSolution] = useState(false);
  const solutionRef = useRef<HTMLDivElement>(null);
  const finished = index >= deck.length && !generating;
  // Üretim sürerken sayaç beklenen toplamı gösterir; bitince gerçek sayı.
  const total = generating ? Math.max(deck.length, expected) : deck.length;

  if (index >= deck.length && generating) {
    return (
      <div className="px-5 pt-3.5 pb-6" aria-live="polite">
        <div className="flex items-center justify-between text-xs text-gray-500">
          <span>
            Question {index + 1} of {total}
          </span>
          <span>{score} correct</span>
        </div>
        <p className="mt-6 text-center text-sm text-gray-600">Preparing the next question…</p>
        <StudySkeleton kind={kind} />
      </div>
    );
  }

  if (finished) {
    return (
      <div className="px-6 py-12 text-center">
        <p className="text-4xl font-bold text-gray-900">
          {score}
          <span className="text-gray-400"> / {questions.length}</span>
        </p>
        <p className="mt-2 text-sm text-gray-600">
          {score === questions.length
            ? kind === 'note-quiz'
              ? 'All correct. You know this note.'
              : 'All correct. You know these topics.'
            : score >= questions.length * 0.7
              ? 'Good. Go over the ones you missed once more.'
              : kind === 'note-quiz'
                ? 'Read the note again and give it another try.'
                : 'Review these topics and give it another try.'}
        </p>
        <div className="mt-5 flex flex-wrap justify-center gap-2">
          <button
            type="button"
            onClick={() => {
              // Aynı sorular baştan; sorular ve şıklar yeniden karışır (note-quiz'de sayfa sırası korunur).
              setDeck(deal(questions, keepOrder));
              setDealt(questions.length);
              setIndex(0);
              setPicked(null);
              setShowSolution(false);
              setScore(0);
              setMissed([]);
            }}
            className={nextStep ? 'btn-secondary' : 'btn-primary'}
          >
            <RotateCcw size={15} /> Start over
          </button>
          {questions.some((q) => q.topic) && (
            <Link to="/knowledge" className="btn-secondary">
              See your knowledge map
            </Link>
          )}
          {/* Sonucu asistana yorumlatma: asistan bu notun bağlamında açılır ve isteği kendisi gönderir. */}
          {aiEnabled && score < questions.length && onReview && (
            <button
              type="button"
              onClick={() => onReview(reviewAsk(score, questions, missed, noteId))}
              className="btn-secondary"
            >
              <Bot size={15} /> Review with the assistant
            </button>
          )}
          {aiEnabled && score < questions.length && !onReview && noteId && (
            <Link
              to={`/assistant?${new URLSearchParams({ note: noteId, ask: reviewAsk(score, questions, missed, noteId) })}`}
              className="btn-secondary"
            >
              <Bot size={15} /> Review with the assistant
            </Link>
          )}
          {nextStep && (
            <button type="button" onClick={nextStep.go} className="btn-primary">
              <Sparkles size={15} /> {nextStep.label}
            </button>
          )}
        </div>
        {onChangeMode && (
          <button type="button" onClick={onChangeMode} className="mt-4 text-xs font-semibold text-navy-600 hover:underline">
            Choose another quiz type
          </button>
        )}
      </div>
    );
  }

  const { q, index: questionIndex, order } = deck[index];
  const answered = picked !== null;

  const choose = (i: number) => {
    if (answered) return;
    setPicked(i);
    if (i === q.answerIndex) setScore((s) => s + 1);
    else setMissed((m) => [...m, q.question]);
    // Bilgi haritası için kaydedilir (asıl soru ve şık sırasıyla); kayıt başarısız olsa da quiz devam eder.
    if (noteId) recordAnswer({ noteId, index: start + questionIndex, choice: i, ...(kind !== 'quiz' && { set: kind }) });
  };

  const next = () => {
    setIndex((i) => i + 1);
    setPicked(null);
    setShowSolution(false);
    // Yeni soru pencerenin başından başlasın (uzun bir sorudan sonra aşağıda kalmasın).
    rootRef.current?.closest('.overflow-y-auto')?.scrollTo({ top: 0 });
  };

  return (
    <div
      ref={rootRef}
      // Cevaplandıktan sonra Enter sonraki soruya geçer.
      onKeyDown={(e) => {
        if (e.key === 'Enter' && answered && (e.target as HTMLElement).tagName !== 'BUTTON') next();
      }}
    >
    <div className="px-5 pt-3.5 pb-3">
      <div className="flex items-center justify-between text-xs text-gray-500">
        <span>
          Question {index + 1} of {total}
        </span>
        <span>{score} correct</span>
      </div>
      <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-gray-100">
        <div className="h-full bg-navy-600 transition-all" style={{ width: `${(index / total) * 100}%` }} />
      </div>

      {/* Sorunun üstünde sayfa etiketi yok (sorular nottan kopyalanmış gibi görünmesin); cevabın olduğu sayfa
          cevapladıktan sonra "See page N" bağlantısıyla gösterilir. */}
      {q.topic && (
        <p className="mt-3 text-[11px] font-bold uppercase tracking-wide text-navy-600">{q.topic}</p>
      )}
      <p className={`${q.topic ? 'mt-1' : 'mt-3'} text-[15px] font-semibold leading-snug text-gray-900`}><MathText text={q.question} /></p>
      <ul className="mt-2.5 space-y-1.5">
        {order.map((i, position) => {
          const option = q.options[i];
          const isAnswer = i === q.answerIndex;
          const isPicked = i === picked;
          const tone = !answered
            ? 'border-gray-200 hover:border-navy-300 hover:bg-navy-50/50'
            : isAnswer
              ? 'border-emerald-300 bg-emerald-50 text-emerald-900'
              : isPicked
                ? 'border-rose-300 bg-rose-50 text-rose-900'
                : 'border-gray-200 text-gray-500';
          return (
            <li key={i}>
              <button
                type="button"
                onClick={() => choose(i)}
                aria-pressed={isPicked}
                className={`flex w-full items-start gap-2.5 rounded-lg border px-3.5 py-2 text-left text-sm transition-colors ${tone}`}
              >
                <span className="mt-px w-4 shrink-0 font-bold">{String.fromCharCode(65 + position)}</span>
                <span className="min-w-0 flex-1"><MathText text={option} /></span>
                {answered && isAnswer && <Check size={16} className="shrink-0 text-emerald-600" />}
                {answered && isPicked && !isAnswer && <X size={16} className="shrink-0 text-rose-600" />}
              </button>
            </li>
          );
        })}
      </ul>
      {answered && showSolution && q.solution && (
        <div ref={solutionRef} className="mt-3 rounded-lg border border-navy-100 bg-navy-50/50 px-3.5 py-3">
          <p className="text-[11px] font-bold uppercase tracking-wide text-navy-600">Step-by-step solution</p>
          <SolutionSteps text={q.solution} />
        </div>
      )}
    </div>

      {/* Açıklama ve "Next" pencerenin altına sabit: soru uzun olsa da kaydırmadan görünür. */}
      <div className="sticky bottom-0 border-t border-gray-100 bg-white px-5 py-3">
        {answered ? (
          <div className="flex items-end gap-3">
            <div className="min-w-0 flex-1" aria-live="polite">
              <p className={`text-sm font-semibold ${picked === q.answerIndex ? 'text-emerald-700' : 'text-rose-700'}`}>
                {picked === q.answerIndex ? 'Correct' : 'Not quite'}
              </p>
              <p className="mt-0.5 max-h-28 overflow-y-auto text-sm leading-snug text-gray-700"><MathText text={q.explanation} /></p>
              <div className="mt-0.5 flex flex-wrap items-center gap-x-4 gap-y-0.5">
                {q.solution && (
                  <button
                    type="button"
                    onClick={() => {
                      const open = !showSolution;
                      setShowSolution(open);
                      // Çözüm sorunun altında açılır; uzun bir soruda görünür olsun diye oraya kaydırılır.
                      if (open) requestAnimationFrame(() => solutionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }));
                    }}
                    aria-expanded={showSolution}
                    className="inline-flex items-center gap-1 text-xs font-semibold text-navy-600 hover:underline"
                  >
                    <ListOrdered size={13} /> {showSolution ? 'Hide solution' : 'Show step-by-step solution'}
                  </button>
                )}
                {/* Sayfa bağlantısı sadece nottan alınan sorularda: AI'ın yazdığı sorular nottan kopyalanmış gibi görünmesin */}
                {kind === 'note-quiz' && noteId && <PageLink noteId={noteId} page={q.page} />}
              </div>
            </div>
            <button type="button" onClick={next} className="btn-primary shrink-0">
              {!generating && index + 1 === deck.length ? 'See score' : 'Next'}
            </button>
          </div>
        ) : (
          <p className="py-1.5 text-center text-xs text-gray-400">Choose an answer</p>
        )}
      </div>
    </div>
  );
}

function Flashcards({ cards }: { cards: Flashcard[] }) {
  const [index, setIndex] = useState(0);
  const [flipped, setFlipped] = useState(false);
  const card = cards[index];

  const go = (delta: number) => {
    setIndex((i) => (i + delta + cards.length) % cards.length);
    setFlipped(false);
  };

  return (
    <div className="px-5 py-4">
      <p className="text-center text-xs text-gray-500">
        Card {index + 1} of {cards.length}
      </p>
      <button
        type="button"
        onClick={() => setFlipped((f) => !f)}
        aria-label={flipped ? 'Show question' : 'Show answer'}
        className={`mt-3 flex min-h-[200px] w-full flex-col items-center justify-center rounded-xl border px-6 py-8 text-center transition-colors ${
          flipped ? 'border-navy-200 bg-navy-50' : 'border-gray-200 bg-white hover:bg-gray-50'
        }`}
      >
        <span className="text-[11px] font-bold uppercase tracking-wide text-gray-400">{flipped ? 'Answer' : 'Question'}</span>
        <span className={`mt-2 ${flipped ? 'text-[15px] text-gray-800' : 'text-lg font-semibold text-gray-900'}`}>
          <MathText text={flipped ? card.back : card.front} />
        </span>
        {!flipped && <span className="mt-4 text-xs text-gray-400">Tap to see the answer</span>}
      </button>
      <div className="mt-2 h-5" />
      <div className="mt-2 flex items-center justify-between">
        <button type="button" onClick={() => go(-1)} className="btn-secondary" aria-label="Previous card">
          <ChevronLeft size={16} /> Previous
        </button>
        <button type="button" onClick={() => go(1)} className="btn-primary" aria-label="Next card">
          Next <ChevronRight size={16} />
        </button>
      </div>
    </div>
  );
}

// Asistanın sohbette yazdığı konu quizi (create_topic_quiz kartı): nota bağlı değil, cevaplar kaydedilmez.
export function ChatQuizModal({ topic, questions, onReview, onClose }: { topic: string; questions: QuizQuestion[]; onReview?: (ask: string) => void; onClose: () => void }) {
  return (
    <Modal title={`Quiz: ${topic}`} onClose={onClose} size="lg" tall>
      <Quiz kind="quiz" questions={questions} generating={false} start={0} expected={questions.length} onReview={onReview} />
    </Modal>
  );
}
