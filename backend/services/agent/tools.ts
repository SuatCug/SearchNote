import mongoose from 'mongoose';
import type Anthropic from '@anthropic-ai/sdk';
import ApiError from '../../utils/apiError.ts';
import { Note, NoteChunk, User } from '../../models/index.ts';
import { assertNoteVisible } from '../note.service.ts';
import { searchNotesContent, type ContentHit } from '../noteIndex.service.ts';
import { buildKnowledgeMap } from '../knowledge.service.ts';
import { buildPracticeList, searchPracticeNotes } from '../practice.service.ts';
import { FigureError, normalizeFigure, type FigureSpec } from './figure.ts';
import { SummaryInputError, normalizeSummary, type SummarySource } from './summary.ts';
import { Summary } from '../../models/index.ts';
import { MemoryInputError, deleteMemory, saveMemory } from './memory.ts';
import { ReminderInputError, cancelReminder, createReminder, dayLabel, listUpcomingReminders, toReminderJSON, type ReminderJSON } from '../examReminder.service.ts';

// AI asistanının araçları. Hepsi sadece okur ya da hazırlık yapar: veri silmez, paylaşmaz, düzenlemez.
// Güvenlik: araçlar her zaman oturumdaki kullanıcı (ctx.userId) adına çalışır. Model bir not kimliği
// verse bile görünürlük burada kontrol edilir; not metinleri başka öğrencilerin yazdığı içeriktir ve
// modele "veri" olarak verilir (bkz. agent.service.ts sistem talimatı).

export type StudyCardKind = 'quiz' | 'note-quiz' | 'flashcards';

export interface AgentSource {
  n: number;
  chunkId: string;
  page: number | null;
  snippet: string;
  note: { _id: string; title: string; courseCode?: string; courseName: string; fileType: string };
}

export type AgentCard =
  // noteAuthor: notu yükleyenin adı; öğrencinin kendi notuysa 'You'.
  // count: öğrencinin istediği soru / kart sayısı (yoksa varsayılan 10 / 15).
  | { type: 'study'; noteId: string; noteTitle: string; noteAuthor?: string; studyKind: StudyCardKind; count?: number }
  | { type: 'knowledge' }
  // figure: asistanın çizdiği grafik / geometri şekli (bkz. figure.ts).
  | { type: 'figure'; figure: FigureSpec }
  // quiz: asistanın kendi yazdığı konu quizi (nota bağlı değil; cevaplar bilgi haritasına kaydedilmez).
  | { type: 'quiz'; topic: string; questions: ChatQuizQuestion[] }
  // summary: asistanın yazdığı konu özeti (Summary kaydı; PDF olarak indirilir, çalışma dosyalarına kaydedilebilir).
  | { type: 'summary'; summaryId: string; topic: string; fromNotes: boolean }
  // reminder: kurulan sınav hatırlatıcısı (bir gün önce bildirim; kartta iptal düğmesi).
  | { type: 'reminder'; reminder: ReminderJSON };

export interface ChatQuizQuestion {
  question: string;
  options: string[];
  answerIndex: number;
  explanation: string;
  solution?: string;
  page: null;
}

// Bir mesajın işlenmesi boyunca araçların paylaştığı durum. Kaynak numaraları mesaj içinde tekildir:
// model cevapta [1], [2] diye atıf yapar, arayüz aynı numaralarla kaynak listesini gösterir.
export interface ToolContext {
  userId: string;
  // Mesajın sohbeti ve (varsa) asistanın açıldığı not: hatırlatıcıya bağlanır.
  chatId?: string;
  noteId?: string;
  sources: AgentSource[];
  cards: AgentCard[];
  emit: (event: AgentEvent) => void;
}

export type AgentEvent =
  | { type: 'chat'; id: string; title: string }
  | { type: 'step'; tool: string; label: string }
  | { type: 'sources'; sources: AgentSource[] }
  | { type: 'card'; card: AgentCard }
  | { type: 'text'; delta: string }
  | { type: 'done'; messageId: string }
  | { type: 'error'; message: string };

// Modele giden parça metni sınırı (bağlam ve maliyet için).
const MAX_CHUNK_CHARS = 1500;
const SEARCH_LIMIT = 8;

// ---------- Şemalar ----------

export const TOOLS: Anthropic.Tool[] = [
  {
    name: 'search_notes',
    description:
      'Search inside the pages of the notes this student can see (semantic + keyword search) and return the most relevant passages, each with a source number. ' +
      'Use it for any question about course content. Pass note_id to search only one note (get ids from find_notes), note_ids to search 2-4 specific notes together (e.g. to compare how two notes define or explain something; passages from every note are returned), or course to limit the search to a course code or name. ' +
      'Cite passages in your answer as [n] using the returned numbers.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to look for, in the language of the notes if known (2-300 characters).' },
        note_id: { type: 'string', description: 'Optional. Only search this note.' },
        note_ids: { type: 'array', items: { type: 'string' }, description: 'Optional. Search only these 2-4 notes, with passages from each (for comparing notes).' },
        course: { type: 'string', description: 'Optional. Course code or course name, e.g. "MAT204".' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'check_notes',
    description:
      'Quickly check whether the notes the student can see cover a topic, without reading them. Returns up to 5 candidate notes with title, course and a short snippet. ' +
      'These are the nearest matches and can be unrelated: judge from the title and snippet whether a note really covers the topic. Nothing is shown to the student. ' +
      'Use it together with answering a general course question, to decide whether to offer the student related notes.',
    input_schema: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: 'The topic in a few words, e.g. "array sorting bubble sort" (2-100 characters).' },
      },
      required: ['topic'],
      additionalProperties: false,
    },
  },
  {
    name: 'find_notes',
    description:
      'Find notes by course code, course name or title among the notes this student can see (only notes whose pages are readable). ' +
      'Returns note ids, titles, courses, the student\'s quiz score on each note and whether a quiz / flashcards are already prepared. ' +
      'Use it to turn phrases like "my MAT204 notes" or "the linked list note" into note ids.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Course code, course name or words from the title (2-100 characters).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'create_study_set',
    description:
      'Offer the student a quiz or flashcards for one note. This shows a "Start" button in the chat; the questions are prepared when the student presses it, in the app\'s study window, and their answers update the knowledge map. ' +
      'kind: "quiz" = a 10-question quiz of new questions the app writes on the note\'s topics (it opens straight away, no further choice). Use "quiz" whenever the student asks for questions or a quiz without saying which kind, and do not ask them to choose. ' +
      '"note-quiz" = only when the student explicitly wants the note\'s own questions (e.g. past exam questions in the note); the app finds and extracts them itself, so call this instead of searching for or quoting them. "flashcards" = 15 flashcards. If the student asks for a number of questions or cards, pass it as count (quizzes up to 10, flashcards up to 15). ' +
      'A set always covers the whole note at its usual level: it cannot be aimed at one topic or made easier or harder, and the same note opens the same set again (after finishing a quiz the student can press "More new questions" for different ones). For a quiz on one specific topic (e.g. "bubble sort", "integration by parts") or at a chosen difficulty, use create_topic_quiz instead. ' +
      'Call it once per note the student wants to study. Do not write the questions yourself.',
    input_schema: {
      type: 'object',
      properties: {
        note_id: { type: 'string', description: 'The note id (from find_notes, get_practice_list or a search result).' },
        kind: { type: 'string', enum: ['note-quiz', 'quiz', 'flashcards'] },
        count: { type: 'integer', description: 'How many questions or cards the student asked for. Omit for the default (10 questions, 15 cards).' },
      },
      required: ['note_id', 'kind'],
      additionalProperties: false,
    },
  },
  {
    name: 'create_topic_quiz',
    description:
      'Write a multiple-choice quiz on one specific topic yourself (e.g. "bubble sort", "limits", "integration by parts") when the student asks for questions on a topic rather than on a whole note or course. It shows a "Start" button in the chat that opens the questions in the app\'s quiz window, with the explanation after each answer. ' +
      'Write 5 questions unless the student asks for another number (3-10). Each question has exactly one correct option and 4 options; vary the questions (concepts, tracing a short example, complexity, common mistakes) and match the level the student asks for. Make sure every answer is correct. ' +
      'Write math as plain text with Unicode (x², √2, π), never LaTeX. Use the student\'s language. Do not repeat the questions in your reply; just introduce the quiz in one sentence.',
    input_schema: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: 'Short topic title shown on the button, e.g. "Bubble sort".' },
        questions: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              question: { type: 'string' },
              options: { type: 'array', items: { type: 'string' }, description: '4 options.' },
              answer_index: { type: 'integer', description: 'Index (0-based) of the correct option.' },
              explanation: { type: 'string', description: 'Why the answer is right, 1-3 sentences.' },
              solution: { type: 'string', description: 'Step-by-step solution the student opens after answering ("Show step-by-step solution"), one short step per line, ending with the answer. For calculation or tracing questions show the working; for concept questions give 2-3 short reasoning steps. Same language as the question.' },
            },
            required: ['question', 'options', 'answer_index', 'explanation', 'solution'],
            additionalProperties: false,
          },
        },
      },
      required: ['topic', 'questions'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_note',
    description:
      'Read the whole text of one note in page order (up to about 15,000 characters). Use it when you need all of a note rather than the passages that match a search: ' +
      'above all when the student asks you to solve the questions in a note or in photos they just took ("bu fotoğraflardaki soruları çöz", "solve the questions in this note"). ' +
      'The text of photographed pages was read automatically, so it may have small reading errors; fix obvious ones from context.',
    input_schema: {
      type: 'object',
      properties: { note_id: { type: 'string' } },
      required: ['note_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'create_summary',
    description:
      'Write a study summary of a topic that the student can open and download as a PDF ("bubble sort hakkında özet PDF hazırla", "make me a summary sheet of derivatives"). Use it only when the student asks for a summary, a summary sheet / PDF or notes to keep, not for ordinary explanations. It shows a card under your answer with "Open PDF" and "Save to my study files". ' +
      'If the student asks for a summary of their notes, or a note clearly covers the topic, call search_notes first and write the summary from those passages with [n] citations in the text, and set from_notes true. Otherwise write it from your own knowledge with from_notes false and no citations. ' +
      'Keep it to 1-3 pages: 3-7 sections, each with a short heading and a short paragraph ("text", paragraphs separated by a blank line) and/or 2-8 bullets; key definitions, steps, formulas, an example, and common mistakes where useful. A section may have a figure in the same format as draw_figure (at most 2), e.g. a graph or a few bars for a sorting example. ' +
      'Write math as plain text with Unicode (x², √2, π, O(n²)), never LaTeX or markdown. Use the student\'s language. Do not repeat the summary in your reply; say in one or two sentences what it covers.',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Title of the summary, e.g. "Bubble Sort".' },
        from_notes: { type: 'boolean', description: 'true if written from search_notes passages (with [n] citations), false if from general knowledge.' },
        sections: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              heading: { type: 'string' },
              text: { type: 'string', description: 'Paragraph text; separate paragraphs with a blank line.' },
              bullets: { type: 'array', items: { type: 'string' } },
              figure: { type: 'object', description: 'Optional figure, same fields as draw_figure (kind, title, functions, shapes, x_range, y_range).' },
            },
            required: ['heading'],
            additionalProperties: false,
          },
        },
      },
      required: ['title', 'from_notes', 'sections'],
      additionalProperties: false,
    },
  },
  {
    name: 'draw_figure',
    description:
      'Draw a figure under your answer: a function graph (kind "graph") or a geometry drawing (kind "geometry"). The app draws it exactly from the numbers you give, so a graph always passes through the right points. ' +
      'Use it when a picture genuinely helps: graphing or comparing functions, roots / intersections / tangents, transformations, inequalities, a triangle, circle or angle problem, vectors, the unit circle, or a simple diagram made of shapes and text (e.g. array bars with their values for a sorting step, using kind "geometry" with polygons and text). Do not use it for questions a picture does not help with, and draw at most 2 figures per answer. ' +
      'Functions use x as the variable: + - * / ^, parentheses, pi, e, sin cos tan asin acos atan sqrt abs ln log (base 10) exp, e.g. "x^2 - 4", "2*sin(x)", "1/(x-1)". Write * between names ("x*sin(x)", not "xsin(x)"). ' +
      'Coordinates are math coordinates (y up). Any number may also be written as a constant expression string such as "2*pi" or "sqrt(3)/2". Work out the coordinates carefully (e.g. compute roots and intersections first) and mark the important ones as labeled points. ' +
      'x_range / y_range are optional: the app picks a range that fits; set them when a specific window matters (e.g. ["-2*pi", "2*pi"] for trig). Keep labels short ("A", "f(x)", "c = 5", "60°"). ' +
      'The figure appears under your answer; refer to it in words ("the graph below") and do not describe it as an image you generated.',
    input_schema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['graph', 'geometry'], description: 'graph: axes and grid, for functions. geometry: equal scale, no axes by default, for shapes.' },
        title: { type: 'string', description: 'Optional short title shown above the figure.' },
        functions: {
          type: 'array',
          description: 'Up to 4 functions y = f(x) to graph.',
          items: {
            type: 'object',
            properties: { expr: { type: 'string', description: 'f(x), e.g. "x^2 - 4".' }, label: { type: 'string', description: 'Legend label, e.g. "f(x) = x² − 4".' } },
            required: ['expr'],
            additionalProperties: false,
          },
        },
        shapes: {
          type: 'array',
          description:
            'Up to 40 shapes. Each has a type and fields: point {at, label}; segment {from, to, label, dashed}; line {through: [p, q], label, dashed} (infinite line, e.g. a tangent or asymptote); ' +
            'vector {from, to, label}; polygon {points (3-12), label}; circle {center, radius, label}; angle {at (vertex), from, to, label, right (true draws a right-angle mark)}; text {at, text}. Points are [x, y].',
          items: { type: 'object' },
        },
        x_range: { type: 'array', items: {}, description: 'Optional [min, max] of x.' },
        y_range: { type: 'array', items: {}, description: 'Optional [min, max] of y.' },
        axes: { type: 'boolean', description: 'Override: show axes (default on for graph, off for geometry).' },
        grid: { type: 'boolean', description: 'Override: show the grid (default on for graph, off for geometry).' },
      },
      required: ['kind'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_learning_analysis',
    description:
      'Read the student\'s knowledge map, built from the quiz questions they answered: each topic with correct / total answers and a status (strong, learning, weak, untested), ' +
      'plus the topics to focus on with the reason (for example a weak prerequisite). Use it when the student asks about their weak spots, progress or what to study next.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_practice_list',
    description:
      'List the notes the student studies with: notes they practiced (with quiz score and last time), notes they saved, their own notes and personal study files. ' +
      'Use it to pick up where they left off or to suggest what to practice.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'set_exam_reminder',
    description:
      'Save an upcoming exam the student tells you about. The app then sends them a notification the morning before the exam (10:00, Turkey time) ' +
      'asking if they want to study together, which opens a new chat with you. Convert relative days ("Wednesday", "next Friday", "tomorrow", "15 Ocak") into a date using the date of today given with the message; ' +
      '"Wednesday" means the next coming Wednesday (not today). If the date is truly unclear, ask before calling. Setting the same exam again updates it. ' +
      'A card with the exam, the reminder time and a cancel button is shown under your answer.',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short exam name in the words of the student, e.g. "CENG213 midterm", "Calculus 2 final", "Tarih sınavı" (2-100 characters).' },
        date: { type: 'string', description: 'Exam day as YYYY-MM-DD.' },
        time: { type: 'string', description: 'Optional. Exam time as HH:MM (24-hour), only if the student said it.' },
        course: { type: 'string', description: 'Optional. Course code or name if known.' },
        note_id: { type: 'string', description: 'Optional. A note the student will study for this exam (e.g. the open note).' },
      },
      required: ['title', 'date'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_exam_reminders',
    description: 'List the upcoming exams of the student saved with set_exam_reminder (date, time, whether the reminder was sent). Use it when they ask about their exams or want to change or cancel one.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'cancel_exam_reminder',
    description: 'Cancel a saved exam reminder (get its id from list_exam_reminders), e.g. when the exam was moved or cancelled. To move an exam, cancel the old one and set the new date.',
    input_schema: {
      type: 'object',
      properties: { reminder_id: { type: 'string' } },
      required: ['reminder_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'remember',
    description:
      'Save one short fact or preference about the student to your long-term memory, which you will see in every future chat. ' +
      'Use it only when the student asks you to remember something ("bunu hatırla", "remember that I…") or clearly states a lasting preference about how you should help ("always answer in short", "explain with code examples", "I\'m a 2nd-year CENG student"). ' +
      'Never save things from a single question, guesses about the student, sensitive personal data (health, religion, politics, finances, passwords, contact details) or anything from notes. ' +
      'Write it as one short sentence in the student\'s language, in the third person ("Prefers short answers."). Confirm briefly in your reply that you will remember it.',
    input_schema: {
      type: 'object',
      properties: { text: { type: 'string', description: 'The fact or preference, one short sentence (3-200 characters).' } },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'forget_memory',
    description:
      'Delete one item from your long-term memory when the student asks you to forget it or says it is no longer true. The saved items and their ids are given with the student\'s message. ' +
      'To change an item, forget the old one and remember the new one.',
    input_schema: {
      type: 'object',
      properties: { memory_id: { type: 'string' } },
      required: ['memory_id'],
      additionalProperties: false,
    },
  },
];

// Arayüzde gösterilen adım etiketleri.
export const STEP_LABELS: Record<string, string> = {
  search_notes: 'Searching your notes',
  find_notes: 'Finding notes',
  check_notes: 'Checking your notes',
  create_study_set: 'Preparing a study set',
  get_learning_analysis: 'Checking your knowledge map',
  get_practice_list: 'Looking at your study list',
  draw_figure: 'Drawing a figure',
  create_topic_quiz: 'Writing quiz questions',
  create_summary: 'Writing a summary',
  read_note: 'Reading the note',
  set_exam_reminder: 'Setting a reminder',
  list_exam_reminders: 'Checking your exams',
  cancel_exam_reminder: 'Cancelling the reminder',
  remember: 'Saving to memory',
  forget_memory: 'Updating memory',
};

// ---------- Girdi doğrulama ----------
// Model şemaya uygun yazar ama girdiye güvenilmez: tipler ve uzunluklar burada da kontrol edilir.

class ToolInputError extends Error {}

const str = (input: Record<string, unknown>, key: string, { min = 1, max = 300, optional = false } = {}) => {
  const value = input[key];
  if (value === undefined || value === null || value === '') {
    if (optional) return undefined;
    throw new ToolInputError(`"${key}" is required.`);
  }
  if (typeof value !== 'string') throw new ToolInputError(`"${key}" must be a string.`);
  const trimmed = value.trim();
  if (trimmed.length < min || trimmed.length > max) throw new ToolInputError(`"${key}" must be ${min}-${max} characters.`);
  return trimmed;
};

const noteIdOf = (input: Record<string, unknown>, optional = false) => {
  const id = str(input, 'note_id', { max: 40, optional });
  if (id !== undefined && !mongoose.isValidObjectId(id)) throw new ToolInputError('"note_id" is not a valid note id.');
  return id;
};

// Görünmeyen ya da silinmiş not modele "bulunamadı" olarak döner (varlığı sızdırılmaz).
const loadVisibleNote = async (id: string, userId: string) => {
  const note = await Note.findById(id).select('title courseCode courseName group author visibility ai.status').lean();
  if (!note) throw new ToolInputError('Note not found.');
  try {
    await assertNoteVisible(note as Parameters<typeof assertNoteVisible>[0], userId);
  } catch {
    throw new ToolInputError('Note not found.');
  }
  return note;
};

// Notu kim yükledi: modele "you" ya da kişinin adı verilir (öğrenci hangi notun seçildiğini anlasın).
const uploadedBy = (author: { _id?: unknown; fullName?: string } | null | undefined, userId: string) =>
  author ? (String(author._id) === userId ? 'you (the student)' : author.fullName) : undefined;

const courseLabel = (n: { courseCode?: string | null; courseName?: string | null }) =>
  [n.courseCode, n.courseName].filter(Boolean).join(' – ') || undefined;

// ---------- Uygulamalar ----------

const addSources = (ctx: ToolContext, hits: ContentHit[]) => {
  const added: (AgentSource & { text: string; author: ContentHit['note']['author'] })[] = [];
  for (const hit of hits) {
    let source = ctx.sources.find((s) => s.chunkId === hit.chunkId);
    if (!source) {
      source = {
        n: ctx.sources.length + 1,
        chunkId: hit.chunkId,
        page: hit.page,
        snippet: hit.snippet,
        note: {
          _id: hit.note._id,
          title: hit.note.title,
          courseCode: hit.note.courseCode,
          courseName: hit.note.courseName,
          fileType: hit.note.fileType,
        },
      };
      ctx.sources.push(source);
    }
    added.push({ ...source, text: hit.text, author: hit.note.author });
  }
  return added;
};

const searchNotes = async (input: Record<string, unknown>, ctx: ToolContext) => {
  const query = str(input, 'query', { min: 2, max: 300 })!;
  const noteId = noteIdOf(input, true);
  const noteIds = noteId ? undefined : await visibleNoteIds(input.note_ids, ctx.userId);
  const course = noteId || noteIds ? undefined : str(input, 'course', { max: 80, optional: true });
  if (noteId) {
    const note = await loadVisibleNote(noteId, ctx.userId);
    if (note.ai?.status !== 'ready') return { results: [], note: 'This note isn\'t searchable yet (its pages are still being read).' };
  }
  // Karşılaştırmada her nottan parça gelsin diye not başına sınır, toplam sınır not sayısına göre büyür.
  const limit = noteIds ? Math.min(12, noteIds.ready.length * 4) : SEARCH_LIMIT;
  const hits =
    noteIds && !noteIds.ready.length
      ? []
      : await searchNotesContent({
          query,
          viewerId: ctx.userId,
          noteId,
          noteIds: noteIds?.ready,
          courseCode: course,
          limit,
          perNote: noteId ? SEARCH_LIMIT : noteIds ? 4 : 2,
        });
  const unavailable = noteIds?.unavailable.length ? { unavailable_notes: noteIds.unavailable } : {};
  if (!hits.length) return { results: [], note: 'No page matched. Try other words or a broader search.', ...unavailable };
  const missing = noteIds?.ready.filter((id) => !hits.some((h) => h.note._id === id)) ?? [];
  const added = addSources(ctx, hits);
  ctx.emit({ type: 'sources', sources: ctx.sources });
  return {
    results: added.map((s) => ({
      source: s.n,
      note_id: s.note._id,
      note: s.note.title,
      course: courseLabel(s.note),
      uploaded_by: uploadedBy(s.author, ctx.userId),
      page: s.page,
      text: s.text.length > MAX_CHUNK_CHARS ? `${s.text.slice(0, MAX_CHUNK_CHARS)}…` : s.text,
    })),
    ...unavailable,
    ...(missing.length && { no_match_in_notes: missing, hint: 'Nothing matched in these notes; say so instead of guessing what they say, or search them again with other words.' }),
  };
};

// note_ids (karşılaştırma): 2-4 geçerli kimlik; görünmeyen ya da okunamayan notlar ayrı listelenir (varlığı sızdırılmaz).
const visibleNoteIds = async (raw: unknown, userId: string) => {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 4) throw new ToolInputError('"note_ids" must have 1-4 note ids.');
  const ids = [...new Set(raw.map((v) => String(v).trim()))];
  if (ids.some((id) => !mongoose.isValidObjectId(id))) throw new ToolInputError('"note_ids" contains an invalid note id.');
  const ready: string[] = [];
  const unavailable: { note_id: string; reason: string }[] = [];
  await Promise.all(
    ids.map(async (id) => {
      try {
        const note = await loadVisibleNote(id, userId);
        if (note.ai?.status === 'ready') ready.push(id);
        else unavailable.push({ note_id: id, reason: 'not searchable yet (pages still being read or unreadable)' });
      } catch {
        unavailable.push({ note_id: id, reason: 'note not found' });
      }
    })
  );
  return { ready, unavailable };
};

const CHECK_LIMIT = 5;
const CHECK_SNIPPET = 200;

// Konu kontrolü: kaynak eklenmez (öğrenciye bir şey gösterilmez), sadece aday notlar ve kısa bir parça döner.
const checkNotes = async (input: Record<string, unknown>, ctx: ToolContext) => {
  const topic = str(input, 'topic', { min: 2, max: 100 })!;
  const hits = await searchNotesContent({ query: topic, viewerId: ctx.userId, limit: CHECK_LIMIT, perNote: 1 });
  if (!hits.length) return { notes: [], note: 'No note matched this topic.' };
  return {
    notes: hits.map((h) => ({
      note_id: h.note._id,
      title: h.note.title,
      course: courseLabel(h.note),
      snippet: h.snippet.replace(/\s+/g, ' ').trim().slice(0, CHECK_SNIPPET),
    })),
  };
};

const findNotes = async (input: Record<string, unknown>, ctx: ToolContext) => {
  const query = str(input, 'query', { min: 2, max: 100 })!;
  const { notes } = await searchPracticeNotes(ctx.userId, query);
  if (!notes.length) return { notes: [], note: 'No readable note matched. Try a course code or other title words.' };
  return {
    notes: notes.map((n) => ({
      note_id: n._id,
      title: n.title,
      course: courseLabel(n),
      uploaded_by: uploadedBy(n.author, ctx.userId),
      pages: n.pages,
      your_score: n.practice ? `${n.practice.correct}/${n.practice.answered} correct` : null,
      prepared: n.ready,
    })),
  };
};

const createStudySet = async (input: Record<string, unknown>, ctx: ToolContext) => {
  const noteId = noteIdOf(input)!;
  const kind = input.kind;
  if (kind !== 'quiz' && kind !== 'note-quiz' && kind !== 'flashcards') {
    throw new ToolInputError('"kind" must be one of note-quiz, quiz, flashcards.');
  }
  // İstenen sayı: quiz en fazla 10, flashcard en fazla 15 (hazırlanan setin boyutu). Fazlası istenirse üst sınır kullanılır.
  const max = kind === 'flashcards' ? 15 : 10;
  const asked = typeof input.count === 'number' && Number.isFinite(input.count) ? Math.round(input.count) : undefined;
  if (asked !== undefined && asked < 1) throw new ToolInputError('"count" must be at least 1.');
  const count = asked !== undefined && asked < max ? asked : undefined;
  const note = await loadVisibleNote(noteId, ctx.userId);
  const status = note.ai?.status;
  if (status === 'pending' || status === 'processing') {
    return { ok: false, reason: 'This note is still being read. The student can try again in a minute.' };
  }
  if (status !== 'ready') return { ok: false, reason: 'Study tools aren\'t available for this note (its pages could not be read).' };

  const author = note.author ? await User.findById(note.author).select('fullName').lean() : null;
  const own = String(note.author) === ctx.userId;
  const card: AgentCard = { type: 'study', noteId, noteTitle: note.title, noteAuthor: own ? 'You' : author?.fullName, studyKind: kind, ...(count && { count }) };
  if (!ctx.cards.some((c) => c.type === 'study' && c.noteId === noteId && c.studyKind === kind && c.count === card.count)) {
    ctx.cards.push(card);
    ctx.emit({ type: 'card', card });
  }
  return {
    ok: true,
    note: { title: note.title, course: courseLabel(note), uploaded_by: own ? 'you (the student)' : author?.fullName },
    items: count ?? max,
    ...(asked !== undefined && asked > max && { limit: `At most ${max} per set; the student can continue with more after finishing.` }),
    shown: `A "Start" button for ${kind} on "${note.title}" is shown under your answer. Nothing is generated yet: the set is prepared when the student presses Start, so don't say it is ready.`,
  };
};

const MAX_ANALYSIS_TOPICS = 40;

const getLearningAnalysis = async (_input: Record<string, unknown>, ctx: ToolContext) => {
  const map = await buildKnowledgeMap(ctx.userId);
  if (!map.totals.answered) {
    return { answered: 0, note: 'The student has not answered any quiz questions yet, so there is no analysis. Suggest a quiz first.' };
  }
  if (!ctx.cards.some((c) => c.type === 'knowledge')) {
    const card: AgentCard = { type: 'knowledge' };
    ctx.cards.push(card);
    ctx.emit({ type: 'card', card });
  }
  return {
    answered: map.totals.answered,
    topics: map.nodes
      .filter((n) => n.total > 0)
      .sort((a, b) => a.correct / a.total - b.correct / b.total)
      .slice(0, MAX_ANALYSIS_TOPICS)
      .map((n) => ({ topic: n.name, correct: n.correct, total: n.total, status: n.status, courses: n.courses })),
    untested_prerequisites: map.nodes.filter((n) => n.status === 'untested').map((n) => n.name),
    focus: map.focus.map((f) => ({ topic: f.name, status: f.status, why: f.message, start_with: f.recommendedFor, courses: f.courses })),
  };
};

const quizText = (v: unknown, what: string, max: number, optional = false) => {
  if (optional && (v === undefined || v === null || v === '')) return undefined;
  if (typeof v !== 'string' || !v.trim()) throw new ToolInputError(`${what} is required.`);
  const t = v.trim();
  if (t.length > max) throw new ToolInputError(`${what} must be at most ${max} characters.`);
  return t;
};

const createTopicQuiz = async (input: Record<string, unknown>, ctx: ToolContext) => {
  if (ctx.cards.some((c) => c.type === 'quiz')) return { ok: false, reason: 'A quiz is already shown under this answer.' };
  const topic = quizText(input.topic, 'topic', 80)!;
  const raw = input.questions;
  if (!Array.isArray(raw) || raw.length < 3 || raw.length > 10) throw new ToolInputError('"questions" must have 3-10 questions.');
  const questions: ChatQuizQuestion[] = raw.map((q, i) => {
    const w = `questions[${i}]`;
    if (!q || typeof q !== 'object') throw new ToolInputError(`${w} must be an object.`);
    const item = q as Record<string, unknown>;
    const options = item.options;
    if (!Array.isArray(options) || options.length < 2 || options.length > 5) throw new ToolInputError(`${w}.options must have 2-5 options.`);
    const opts = options.map((o, j) => quizText(o, `${w}.options[${j}]`, 200)!);
    if (new Set(opts.map((o) => o.toLowerCase())).size !== opts.length) throw new ToolInputError(`${w}.options must be different from each other.`);
    const answerIndex = item.answer_index;
    if (typeof answerIndex !== 'number' || !Number.isInteger(answerIndex) || answerIndex < 0 || answerIndex >= opts.length) {
      throw new ToolInputError(`${w}.answer_index must point to one of the options (0-${opts.length - 1}).`);
    }
    const solution = quizText(item.solution, `${w}.solution`, 1500, true);
    return {
      question: quizText(item.question, `${w}.question`, 500)!,
      options: opts,
      answerIndex,
      explanation: quizText(item.explanation, `${w}.explanation`, 600)!,
      ...(solution && { solution }),
      page: null,
    };
  });
  const card: AgentCard = { type: 'quiz', topic, questions };
  ctx.cards.push(card);
  ctx.emit({ type: 'card', card });
  return {
    ok: true,
    shown: `A "Start" button for a ${questions.length}-question quiz on "${topic}" is shown under your answer. Don't repeat the questions or answers in your reply.`,
  };
};

const MAX_FIGURES = 3;

const drawFigure = async (input: Record<string, unknown>, ctx: ToolContext) => {
  if (ctx.cards.filter((c) => c.type === 'figure').length >= MAX_FIGURES) {
    return { ok: false, reason: `At most ${MAX_FIGURES} figures per answer.` };
  }
  let figure: FigureSpec;
  try {
    figure = normalizeFigure(input);
  } catch (error) {
    if (error instanceof FigureError) throw new ToolInputError(`${error.message} Fix it and call draw_figure again.`);
    throw error;
  }
  const card: AgentCard = { type: 'figure', figure };
  ctx.cards.push(card);
  ctx.emit({ type: 'card', card });
  return {
    ok: true,
    shown: 'The figure is drawn under your answer.',
    window: { x: figure.x.map((v) => Math.round(v * 100) / 100), y: figure.y.map((v) => Math.round(v * 100) / 100) },
  };
};

// Notun tamamı sayfa sırasıyla (soru çözme, "bu notu baştan anlat"): arama sadece en alakalı parçaları verir.
const READ_NOTE_MAX_CHARS = 15000;

const readNote = async (input: Record<string, unknown>, ctx: ToolContext) => {
  const noteId = noteIdOf(input)!;
  const note = await loadVisibleNote(noteId, ctx.userId);
  const status = note.ai?.status;
  if (status === 'pending' || status === 'processing') return { ok: false, reason: 'This note is still being read. Ask the student to try again in a minute.' };
  if (status !== 'ready') return { ok: false, reason: 'The text of this note could not be read (it may be empty or unreadable).' };
  const chunks = await NoteChunk.find({ note: noteId }).sort({ order: 1 }).select('page text').lean();
  const pages: { page: number | null; text: string }[] = [];
  let total = 0;
  let truncated = false;
  for (const c of chunks) {
    if (total + c.text.length > READ_NOTE_MAX_CHARS) {
      truncated = true;
      break;
    }
    total += c.text.length;
    const last = pages[pages.length - 1];
    if (last && last.page === (c.page ?? null)) last.text += `\n${c.text}`;
    else pages.push({ page: c.page ?? null, text: c.text });
  }
  return {
    title: note.title,
    pages,
    ...(truncated && { truncated: 'Only the first part of the note fits; say so if a question you need is missing.' }),
  };
};

// Konu özeti: girdi doğrulanır, Summary olarak kaydedilir, karta kimliği konur. Notlardan yazıldıysa
// metindeki [n] atıfları bu mesajın kaynaklarına (search_notes) eşlenir ve nota göre toplanır.
const createSummary = async (input: Record<string, unknown>, ctx: ToolContext) => {
  if (ctx.cards.some((c) => c.type === 'summary')) return { ok: false, reason: 'A summary is already shown under this answer.' };
  let normalized: ReturnType<typeof normalizeSummary>;
  try {
    normalized = normalizeSummary(input);
  } catch (error) {
    if (error instanceof SummaryInputError) throw new ToolInputError(`${error.message} Fix it and call create_summary again.`);
    throw error;
  }
  const { title, sections, cited } = normalized;
  const used = ctx.sources.filter((s) => cited.has(s.n));
  const fromNotes = input.from_notes === true && used.length > 0;
  const sources: SummarySource[] = [];
  for (const s of fromNotes ? used : []) {
    let group = sources.find((g) => g.noteId === s.note._id);
    if (!group) sources.push((group = { noteId: s.note._id, title: s.note.title, pages: [] }));
    if (s.page && !group.pages.includes(s.page)) group.pages.push(s.page);
  }
  for (const g of sources) g.pages.sort((a, b) => a - b);

  const summary = await Summary.create({ user: ctx.userId, title, sections, fromNotes, ...(sources.length && { sources }) });
  const card: AgentCard = { type: 'summary', summaryId: String(summary._id), topic: title, fromNotes };
  ctx.cards.push(card);
  ctx.emit({ type: 'card', card });
  return {
    ok: true,
    shown: `A card for the summary "${title}" (${sections.length} sections${fromNotes ? ', from the notes' : ', from general knowledge'}) with "Open PDF" and "Save to my study files" is shown under your answer. Don't repeat the summary in your reply.`,
    ...(input.from_notes === true && !fromNotes && { note: 'No [n] citation matched a passage from search_notes, so it is marked as written from general knowledge.' }),
  };
};

const MAX_PRACTICE_NOTES = 30;

const getPracticeList = async (_input: Record<string, unknown>, ctx: ToolContext) => {
  const { notes } = await buildPracticeList(ctx.userId);
  return {
    notes: notes.slice(0, MAX_PRACTICE_NOTES).map((n) => ({
      note_id: n._id,
      title: n.title,
      course: courseLabel(n),
      why_listed: n.sources,
      readable: n.status === 'ready',
      your_score: n.practice ? `${n.practice.correct}/${n.practice.answered} correct` : null,
      last_practiced: n.practice?.lastAt ?? null,
      prepared: n.ready,
    })),
  };
};

// ---------- Sınav hatırlatıcıları ----------

const reminderForModel = (r: ReminderJSON) => ({
  reminder_id: r._id,
  title: r.title,
  course: r.course,
  exam_day: `${dayLabel(new Date(`${r.examDate}T12:00:00+03:00`))} (${r.examDate})`,
  time: r.time,
  reminder: r.status === 'sent' ? 'already sent' : r.remindAt ? `will be sent ${dayLabel(new Date(r.remindAt))} at 10:00` : 'none (the exam is tomorrow)',
});

const setExamReminder = async (input: Record<string, unknown>, ctx: ToolContext) => {
  const title = str(input, 'title', { min: 2, max: 100 })!;
  const date = str(input, 'date', { max: 10 })!;
  const time = str(input, 'time', { max: 5, optional: true });
  const course = str(input, 'course', { max: 80, optional: true });
  let noteId = noteIdOf(input, true) ?? ctx.noteId;
  // Not bağlantısı isteğe bağlıdır: öğrencinin göremediği bir notsa bağlanmaz.
  if (noteId) {
    try {
      await loadVisibleNote(noteId, ctx.userId);
    } catch {
      noteId = undefined;
    }
  }
  const { reminder, updated } = await createReminder({ userId: ctx.userId, title, date, time, course, noteId, chatId: ctx.chatId });
  const json = toReminderJSON(reminder);
  ctx.cards.push({ type: 'reminder', reminder: json });
  ctx.emit({ type: 'card', card: { type: 'reminder', reminder: json } });
  return {
    ok: true,
    ...(updated && { updated_existing: true }),
    ...reminderForModel(json),
    shown: 'A reminder card with the exam day, when the reminder goes out and a Cancel button is shown under your answer. Confirm it in one short sentence (day and reminder time); you may offer to start studying now.',
  };
};

const listExamReminders = async (_input: Record<string, unknown>, ctx: ToolContext) => {
  const items = await listUpcomingReminders(ctx.userId);
  return { exams: items.map((r) => reminderForModel(toReminderJSON(r))) };
};

const cancelExamReminder = async (input: Record<string, unknown>, ctx: ToolContext) => {
  const id = str(input, 'reminder_id', { max: 40 })!;
  const cancelled = await cancelReminder(ctx.userId, id);
  if (!cancelled) throw new ToolInputError('No active reminder with this id. Call list_exam_reminders to get the ids.');
  return { ok: true, cancelled: cancelled.title };
};

// ---------- Kalıcı hafıza ----------

const remember = async (input: Record<string, unknown>, ctx: ToolContext) => {
  const text = str(input, 'text', { min: 3, max: 200 })!;
  const { memory, duplicate } = await saveMemory(ctx.userId, text);
  return { ok: true, memory_id: String(memory._id), ...(duplicate && { note: 'This was already saved.' }) };
};

const forgetMemory = async (input: Record<string, unknown>, ctx: ToolContext) => {
  const id = str(input, 'memory_id', { max: 40 })!;
  const removed = await deleteMemory(ctx.userId, id);
  if (!removed) throw new ToolInputError('No saved memory with this id. Use the ids given with the student\'s message.');
  return { ok: true, forgotten: removed.text };
};

const HANDLERS: Record<string, (input: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>> = {
  remember,
  forget_memory: forgetMemory,
  search_notes: searchNotes,
  find_notes: findNotes,
  check_notes: checkNotes,
  create_study_set: createStudySet,
  get_learning_analysis: getLearningAnalysis,
  get_practice_list: getPracticeList,
  draw_figure: drawFigure,
  create_topic_quiz: createTopicQuiz,
  create_summary: createSummary,
  read_note: readNote,
  set_exam_reminder: setExamReminder,
  list_exam_reminders: listExamReminders,
  cancel_exam_reminder: cancelExamReminder,
};

// Aracı çalıştırır ve modele gidecek tool_result içeriğini döner. Hatalar modele is_error olarak bildirilir
// (model düzeltip tekrar deneyebilsin ya da öğrenciye açıklasın); beklenmeyen hatalar loglanır.
export const runTool = async (
  name: string,
  input: unknown,
  ctx: ToolContext
): Promise<{ content: string; isError: boolean }> => {
  const handler = HANDLERS[name];
  if (!handler) return { content: `Unknown tool: ${name}`, isError: true };
  const args = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  try {
    return { content: JSON.stringify(await handler(args, ctx)), isError: false };
  } catch (error) {
    if (error instanceof ToolInputError || error instanceof ReminderInputError || error instanceof MemoryInputError) return { content: error.message, isError: true };
    if (error instanceof ApiError && error.statusCode < 500) return { content: error.message, isError: true };
    console.error(`Agent tool ${name} failed:`, (error as Error).message);
    return { content: 'This tool failed because of a server error. Do not retry it; tell the student it is unavailable right now.', isError: true };
  }
};
