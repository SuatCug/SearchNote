// Backend'in döndürdüğü JSON şekilleri. Tarihler JSON'da ISO string olarak gelir.
// Not: profil / oturum kullanıcısı `id` alanıyla (User.toPublicJSON), listelerdeki kullanıcı kartları `_id` ile gelir.
import type { FigureSpec } from '@/lib/figure';

export type ID = string;
export type ISODate = string;

export interface ApiResponse<T = undefined> {
  success: boolean;
  message?: string;
  data: T;
}

// Hata gövdesi: { message, errors?: [{ field, message }] }
export interface ApiErrorBody {
  success?: false;
  message?: string;
  errors?: { field?: string; message: string }[];
}

export interface Pagination {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export interface Paginated<T> {
  items: T[];
  pagination: Pagination;
}

// --- Kullanıcılar ---

// Listelerde, yazar / grup kurucusu / yorum sahibi olarak dönen kısa görünüm.
export interface UserCard {
  _id: ID;
  fullName: string;
  avatarUrl?: string;
  university?: string;
  department?: string;
  followersCount?: number;
  isOwner?: boolean; // grup üye listesinde
  isAdmin?: boolean; // grup üye listesinde
  isFollowing?: boolean; // sayfalı takipçi listelerinde (izleyici bu kişiyi takip ediyor mu)
}

// "Who to follow" önerisi: izleyiciyle aynı okulda / bölümde mi.
export interface SuggestedUser extends UserCard {
  sameUniversity?: boolean;
  sameDepartment?: boolean;
}

// Notu beğenenler listesindeki kişi: izleyicinin onu takip edip etmediği ve kendisi olup olmadığı ile.
export interface NoteLiker extends UserCard {
  isFollowing: boolean;
  isMe: boolean;
}

// Başka kullanıcıların görebileceği profil (User.toPublicJSON).
export interface PublicUser {
  id: ID;
  fullName: string;
  university: string;
  department: string;
  avatarUrl: string;
  bio: string;
  followersCount: number;
  followingCount: number;
  createdAt: ISODate;
}

// Oturum açan kullanıcının kendi hesabı (User.toSafeJSON).
export interface AuthUser extends PublicUser {
  email: string;
  isVerified: boolean;
  // Google ile açılıp henüz şifre belirlenmemiş hesapta false (eski sunucuda gelmeyebilir).
  hasPassword?: boolean;
}

// Profildeki "Courses shared" listesi (GET /users/:id/courses).
export interface UserCourse {
  code: string;
  name: string;
  count: number;
}

export type ReportReason = 'spam' | 'harassment' | 'inappropriate' | 'impersonation' | 'copyright' | 'other';

export interface ProfileStats {
  notesCount: number;
  totalLikes: number;
  totalDownloads: number;
}

export interface ProfileData {
  user: PublicUser;
  stats: ProfileStats;
  isFollowing: boolean;
  isBlocked: boolean;
  isMe: boolean;
}

// --- Notlar ---

export type FileType = 'pdf' | 'docx' | 'image' | 'archive';
// private: Quizzes & flashcards sayfasından yüklenen, sadece yükleyenin gördüğü çalışma dosyası.
export type NoteVisibility = 'public' | 'followers' | 'private';
export type NoteSort = 'newest' | 'popular' | 'downloads' | 'oldest';

interface NoteBase {
  _id: ID;
  title: string;
  description: string;
  university: string;
  department: string;
  courseCode?: string;
  courseName: string;
  instructorName?: string;
  semester?: string;
  visibility?: NoteVisibility;
  originalName: string;
  fileType: FileType;
  fileSize: number;
  downloadsCount: number;
  createdAt: ISODate;
  likesCount: number;
  commentsCount: number;
  isLiked: boolean;
  isSaved: boolean;
}

// Not listelerindeki kart görünümü.
export interface NoteCard extends NoteBase {
  author: UserCard;
}

export interface Comment {
  _id: ID;
  user: UserCard | null;
  text: string;
  createdAt: ISODate;
}

export interface NoteDetail extends NoteBase {
  author: UserCard;
  comments: Comment[];
  group?: { _id: ID; name: string; isPrivate: boolean } | null;
  isOwner: boolean;
  updatedAt: ISODate;
  // İçerik araması / çalışma araçları için metin çıkarma durumu (eski kayıtlarda yok).
  ai?: NoteAiInfo;
}

// --- Yapay zekâ: notların içinde arama, soru cevaplama, quiz / flashcard ---

export type NoteAiStatus = 'pending' | 'processing' | 'ready' | 'empty' | 'unsupported' | 'failed';

export interface NoteAiInfo {
  status?: NoteAiStatus;
  pages?: number;
  ocr?: boolean;
}

export interface AiStatus {
  enabled: boolean;
  // Yerel deneme modu (AI_MOCK): örnek içerik, gerçek yapay zekâ çıktısı değil.
  mock?: boolean;
  semanticSearch: boolean;
}

export interface ContentSource {
  chunkId: ID;
  page: number | null;
  snippet: string;
  note: {
    _id: ID;
    title: string;
    courseCode?: string;
    courseName: string;
    fileType: FileType;
    author: { _id: ID; fullName: string; avatarUrl?: string } | null;
  };
}

// ---------- AI asistanı (agent) ----------
// Kaynak numarası (n) cevaptaki [n] atıflarıyla eşleşir.
export interface AssistantSource extends Omit<ContentSource, 'note'> {
  n: number;
  note: Omit<ContentSource['note'], 'author'>;
}

export type AssistantCard =
  // noteAuthor: notu yükleyen ('You' = öğrencinin kendi notu).
  | { type: 'study'; noteId: ID; noteTitle: string; noteAuthor?: string; studyKind: 'quiz' | 'note-quiz' | 'flashcards'; count?: number }
  | { type: 'knowledge' }
  // Asistanın çizdiği grafik / geometri şekli (bkz. lib/figure.ts).
  | { type: 'figure'; figure: FigureSpec }
  // Asistanın sohbette yazdığı konu quizi (ör. "bubble sort"); nota bağlı değil, cevaplar bilgi haritasına kaydedilmez.
  | { type: 'quiz'; topic: string; questions: QuizQuestion[] }
  // summary: asistanın yazdığı özet; PDF /ai/summaries/:id/pdf adresinden.
  | { type: 'summary'; summaryId: string; topic: string; fromNotes: boolean }
  // reminder: asistanın kurduğu sınav hatırlatıcısı (sınavdan bir gün önce bildirim).
  | { type: 'reminder'; reminder: ExamReminder };

// Sınav hatırlatıcısı. examDate: İstanbul takvimiyle 'YYYY-MM-DD'; remindAt null = sınav yarın, ayrıca hatırlatma yok.
export interface ExamReminder {
  _id: ID;
  title: string;
  course: string | null;
  examDate: string;
  time: string | null;
  remindAt: ISODate | null;
  status: 'pending' | 'sent' | 'cancelled';
  noteId?: ID | null;
}

export interface AssistantMessage {
  _id: ID;
  role: 'user' | 'assistant';
  text: string;
  sources?: AssistantSource[];
  cards?: AssistantCard[];
  // Kullanıcı mesajıyla gönderilen fotoğraflar (mobilde çekilip özel çalışma dosyası olarak yüklenen not).
  attachment?: { noteId: string; title?: string; pages?: number };
  steps?: { tool: string; ok: boolean }[];
  incomplete?: boolean;
  createdAt: ISODate;
}

export interface AssistantMemory {
  _id: string;
  text: string;
  createdAt: string;
}

export interface AssistantChatSummary {
  _id: ID;
  title: string;
  updatedAt: ISODate;
}

export interface AssistantChat extends AssistantChatSummary {
  messages: AssistantMessage[];
}

// POST /ai/agent/messages akışındaki (SSE) olaylar.
export type AssistantEvent =
  | { type: 'chat'; id: ID; title: string }
  | { type: 'step'; tool: string; label: string }
  | { type: 'sources'; sources: AssistantSource[] }
  | { type: 'card'; card: AssistantCard }
  | { type: 'text'; delta: string }
  | { type: 'done'; messageId: ID }
  | { type: 'error'; message: string };

// Cevabın bir parçası ve dayandığı kaynakların sırası (sources dizisinde index).
export interface AnswerSegment {
  text: string;
  sources: number[];
}

export interface AskResult {
  sources: ContentSource[];
  answer: AnswerSegment[] | null;
  answerError?: string;
  // Bulunan sayfalar soruyu cevaplamıyor (yapay zekâ kararı): sources boş gelir.
  notCovered?: boolean;
  aiEnabled: boolean;
}

export interface AskParams {
  question: string;
  noteId?: string;
  courseCode?: string;
}

export interface QuizQuestion {
  question: string;
  // note: notta olan soru (çıkmış soru / alıştırma); similar: notta bulunan bir soruya benzer yeni soru;
  // concept: notun açıklamalarından. Eski setlerde yok.
  origin?: 'note' | 'similar' | 'concept';
  options: string[];
  answerIndex: number;
  explanation: string;
  // Adım adım çözüm (numaralı satırlar); cevaplandıktan sonra istenirse gösterilir. Eski topic-quiz setlerinde yok.
  solution?: string;
  page: number | null;
  // Bilgi haritası için sorunun konusu (eski setlerde yok).
  topic?: string;
}

export interface Flashcard {
  front: string;
  back: string;
  page: number | null;
}

// topic-quiz: notun konularından, notla sınırlı olmayan sorular (sayfa yok).
// quiz: yapay zekânın yeni soruları; note-quiz: notun öğrettiği terim ve kavramlardan sorular.
export type StudyKind = 'quiz' | 'note-quiz' | 'flashcards' | 'topic-quiz';

export type StudySet =
  // start: konu pratiğinde turun ilk sorusunun sırası (cevap kaydında soru sırasına eklenir).
  // generating: sorular hâlâ üretiliyor (kademeli üretim); kalanlar pollStudySet ile gelir.
  | { kind: 'quiz' | 'note-quiz' | 'topic-quiz'; items: QuizQuestion[]; start?: number; generating?: boolean; createdAt?: ISODate; mock?: boolean }
  | { kind: 'flashcards'; items: Flashcard[]; createdAt?: ISODate; mock?: boolean };

// --- Kişisel bilgi haritası ---

export type TopicStatus = 'strong' | 'learning' | 'weak' | 'untested';

export interface KnowledgeNode {
  key: string;
  name: string;
  correct: number;
  total: number;
  status: TopicStatus;
  // Konunun geldiği ders(ler), ör. "CENG213 – Data Structures"; hiç çalışılmamış ön koşul konularda boş.
  courses: string[];
}

// from: ön koşul konu, to: ona dayanan konu.
export interface KnowledgeEdge {
  from: string;
  to: string;
}

export interface KnowledgeFocus {
  topic: string;
  name: string;
  status: TopicStatus;
  message: string;
  foundation: { key: string; name: string } | null;
  // Önerilen çalışmanın hangi konu için olduğu (eksik temel varsa o).
  recommendedFor: string;
  // Konunun sorularının geldiği derslerin adları (ör. "CENG213 – Data Structures").
  courses: string[];
}

// Pratik listesi: quiz / flashcard çalışılabilecek notlar.
export type PracticeSource = 'practiced' | 'saved' | 'mine' | 'uploaded' | 'search';

export interface PracticeNote {
  _id: ID;
  title: string;
  courseCode?: string;
  courseName: string;
  fileType: FileType;
  author: { _id: ID; fullName: string; avatarUrl?: string } | null;
  status: NoteAiStatus;
  pages: number | null;
  sources: PracticeSource[];
  // Kendi yüklediği kişisel dosya (sadece kendisi görür, buradan silinebilir).
  isPrivate?: boolean;
  createdAt?: string;
  practice: { answered: number; correct: number; lastAt: string } | null;
  // Daha önce üretilmiş setler anında açılır.
  ready: { quiz: boolean; flashcards: boolean };
}

export interface KnowledgeMap {
  nodes: KnowledgeNode[];
  edges: KnowledgeEdge[];
  focus: KnowledgeFocus[];
  totals: { answered: number; topics: number };
}


export interface NoteFilters {
  universities: string[];
  departments: string[];
  semesters: string[];
  fileTypes: FileType[];
}

export interface TrendingCourse {
  courseCode?: string;
  courseName: string;
  notesCount: number;
}

export interface NoteSearchParams {
  q?: string;
  university?: string;
  department?: string;
  courseCode?: string;
  courseName?: string;
  instructorName?: string;
  semester?: string;
  fileType?: string;
  sort?: string;
  page?: number;
  limit?: number;
}

// --- Gruplar ---

export type GroupColor = 'navy' | 'purple' | 'teal' | 'orange' | 'blue' | 'green';

export interface GroupCard {
  _id: ID;
  name: string;
  description: string;
  isPrivate: boolean;
  createdAt: ISODate;
  // Eski gruplarda gelmeyebilir (lacivert sayılır)
  color?: GroupColor;
  courseCode?: string;
  // Grup fotoğrafı; '' / yok = renkli ikon
  avatarUrl?: string;
  // Grubun üniversitesi; '' = hiçbir okula bağlı değil, yok = eski grup
  university?: string;
  isFavorite?: boolean;
  // Son mesaj / not zamanı (içerik değil)
  lastActivityAt?: ISODate;
  // Grupta en son paylaşılan not (sadece üyelere)
  lastNote?: { title: string; fileType: FileType; createdAt: ISODate } | null;
  membersCount: number;
  notesCount: number;
  isMember: boolean;
  isPending: boolean;
  owner: UserCard;
  // Takip ettiğim üyeler (en fazla 3) ve toplam sayıları
  followedMembers?: UserCard[];
  followedMembersCount?: number;
}

// "Gruplarım" listesi satırı (GET /groups/mine/activity): son hareket + okunmamış mesaj sayısı.
export interface GroupActivity {
  _id: ID;
  name: string;
  isPrivate: boolean;
  color?: GroupColor;
  courseCode?: string;
  avatarUrl?: string;
  isFavorite?: boolean;
  isOwner: boolean;
  isAdmin?: boolean;
  membersCount: number;
  notesCount: number;
  lastActivity: {
    type: 'message' | 'note';
    text: string;
    userName: string | null;
    isMine: boolean;
    createdAt: ISODate;
  } | null;
  unreadCount: number;
  activityAt: ISODate;
}

// Katılma istekleri sayfasında grubun kısa hali.
export interface GroupSummary {
  _id: ID;
  name: string;
  color?: GroupColor;
  courseCode?: string;
  avatarUrl?: string;
  isPrivate: boolean;
  membersCount?: number;
}

// Kurucusu veya yöneticisi olduğum gruplara gelen istek (GET /groups/requests/incoming).
export interface IncomingJoinRequest {
  group: GroupSummary;
  user: UserCard;
  message: string;
  createdAt: ISODate | null;
}

// Benim gönderdiğim istek (GET /groups/requests/sent).
export interface SentJoinRequest {
  group: GroupSummary;
  message: string;
  createdAt: ISODate | null;
}

export interface GroupDetail extends GroupCard {
  updatedAt: ISODate;
  isOwner: boolean;
  isAdmin?: boolean; // eski sunucuda gelmeyebilir
  pendingCount?: number; // sadece kurucu ve yöneticilere
}

export interface GroupMessage {
  _id: ID;
  group: ID;
  user: UserCard | null;
  text: string;
  // Eklenmiş not, yanıtlanan mesajın özeti ve düzenleme zamanı (eski mesajlarda yok).
  note?: MessageNote | null;
  reply?: { message: ID; user: ID; text: string } | null;
  editedAt?: ISODate | null;
  createdAt: ISODate;
}

// --- Mesajlar ---

export interface ConversationSummary {
  _id: ID;
  otherUser: UserCard | null;
  isOnline: boolean;
  lastMessage: {
    text: string;
    hasNote: boolean;
    isMine: boolean;
    // Benim gönderdiğim son mesajı karşı taraf gördü mü?
    isRead: boolean;
    createdAt: ISODate;
  };
  unreadCount: number;
}

export interface MessageNote {
  _id: ID;
  title: string;
  courseCode?: string;
  courseName: string;
  fileType: FileType;
}

export interface DirectMessage {
  _id: ID;
  sender: ID;
  text: string;
  note: MessageNote | null;
  // Yanıtlanan mesajın gönderildiği andaki özeti.
  reply: { message: ID; sender: ID; text: string } | null;
  editedAt: ISODate | null;
  // Gönderen istemcinin verdiği kimlik ("gönderiliyor" balonunu kaydedilen mesajla eşlemek için).
  clientId?: string;
  createdAt: ISODate;
}

export interface ConversationDetail {
  conversation: {
    _id: ID;
    otherUser: UserCard | null;
    blockedByMe: boolean;
    blockedMe: boolean;
    otherOnline: boolean;
    otherLastActiveAt: ISODate | null;
    otherLastReadAt: ISODate | null;
  };
  messages: DirectMessage[];
  // Daha eski mesaj olabilir: GET .../messages?before= ile istenir.
  hasMore?: boolean;
  markedRead: boolean;
}

// --- Bildirimler ---

export type NotificationType = 'like' | 'comment' | 'follow' | 'group_join' | 'group_request' | 'group_approved' | 'exam_reminder';

export interface AppNotification {
  _id: ID;
  type: NotificationType;
  actor: UserCard;
  note?: { _id: ID; title: string } | null;
  group?: { _id: ID; name: string } | null;
  // exam_reminder: text = sınavın adı; actor öğrencinin kendisidir.
  reminder?: { _id: ID; examDate: string; time: string | null; status: ExamReminder['status'] } | null;
  text?: string;
  read: boolean;
  createdAt: ISODate;
}

export interface SiteStats {
  users: number;
  notes: number;
  groups: number;
  downloads: number;
}

// --- İstek gövdeleri ---

// Not yükleme / düzenleme formunun alanları (yüklemede FormData'ya çevrilir, group sadece yüklemede gider).
export interface NoteInput {
  title: string;
  description: string;
  courseName: string;
  courseCode: string;
  instructorName: string;
  semester: string;
  university: string;
  department: string;
  visibility: NoteVisibility;
  group: string;
}

export interface GroupInput {
  name: string;
  description: string;
  isPrivate: boolean;
  color: GroupColor;
  courseCode: string;
  university: string; // '' = hiçbir okula bağlı değil
}

export interface ProfileInput {
  fullName: string;
  university: string;
  department: string;
  bio: string;
}
