import { baseApi } from './baseApi';
import type { AiStatus, ApiResponse, ExamReminder, AssistantChat, AssistantChatSummary, AssistantMemory, AskParams, AskResult, KnowledgeMap, PracticeNote, StudyKind, StudySet } from '@/types/api';

export const aiApi = baseApi.injectEndpoints({
  endpoints: (builder) => ({
    getAiStatus: builder.query<ApiResponse<AiStatus>, void>({
      query: () => '/ai/status',
    }),
    // Aynı soru önbellekten döner (geri gelince tekrar ücretli cevap üretilmez).
    askNotes: builder.query<ApiResponse<AskResult>, AskParams>({
      query: (body) => ({ url: '/ai/ask', method: 'POST', body }),
      keepUnusedDataFor: 600,
    }),
    // more: notun sorularının ek turu ("More questions from the note"; sadece note-quiz).
    // Quiz'ler kademeli gelir: ilk soru hazır olunca döner, set.generating ise kalanlar pollStudySet ile çekilir.
    getStudySet: builder.query<ApiResponse<{ set: StudySet }>, { noteId: string; kind: StudyKind; more?: boolean }>({
      query: ({ noteId, kind, more }) => ({
        url: `/ai/notes/${noteId}/study/${kind}`,
        method: 'POST',
        params: { ...(more && { more: 1 }), ...(kind !== 'flashcards' && { progressive: 1 }) },
      }),
      keepUnusedDataFor: 3600,
    }),
    // Üretimi süren quiz'in güncel hali (yeni üretim / tur başlatmaz). start: turlu setlerde turun başlangıcı.
    pollStudySet: builder.query<ApiResponse<{ set: StudySet }>, { noteId: string; kind: StudyKind; start?: number }>({
      query: ({ noteId, kind, start }) => ({
        url: `/ai/notes/${noteId}/study/${kind}`,
        method: 'POST',
        params: { poll: 1, ...(start !== undefined && { start }) },
      }),
      keepUnusedDataFor: 0,
    }),
    // Quiz cevabı bilgi haritası için kaydedilir; harita bir sonraki açılışta tazelenir.
    recordQuizAnswer: builder.mutation<
      ApiResponse<{ correct: boolean; answerIndex: number }>,
      { noteId: string; index: number; choice: number; set?: 'quiz' | 'note-quiz' | 'topic-quiz' }
    >({
      query: ({ noteId, index, choice, set }) => ({
        url: `/ai/notes/${noteId}/quiz/answers`,
        method: 'POST',
        body: { index, choice, ...(set && { set }) },
      }),
      invalidatesTags: ['Knowledge'],
    }),
    getKnowledgeMap: builder.query<ApiResponse<KnowledgeMap>, void>({
      query: () => '/ai/knowledge',
      providesTags: ['Knowledge'],
    }),
    // Kişisel çalışma dosyası yükleme (FormData: file, title, courseCode). Liste tazelenir, dosya orada "okunuyor" görünür.
    uploadStudyFile: builder.mutation<ApiResponse<{ note: { _id: string; title: string } }>, FormData>({
      query: (body) => ({ url: '/ai/files', method: 'POST', body }),
      invalidatesTags: ['Knowledge'],
    }),
    // Asistanın özetini kişisel çalışma dosyası (özel not) olarak kaydeder; ikinci kez aynı notu döner.
    saveSummary: builder.mutation<ApiResponse<{ note: { _id: string; title: string } }>, string>({
      query: (id) => ({ url: `/ai/summaries/${id}/save`, method: 'POST' }),
      invalidatesTags: ['Knowledge'],
    }),
    // Quiz cevabı kaydedilince ('Knowledge') skorlar da tazelenir.
    // q verilirse görülebilen tüm notlar arasında ders / başlık araması.
    getPracticeList: builder.query<ApiResponse<{ notes: PracticeNote[] }>, { q?: string } | void>({
      query: (args) => ({ url: '/ai/practice', params: args?.q ? { q: args.q } : undefined }),
      providesTags: ['Knowledge'],
    }),
    // AI asistanı sohbetleri. Mesaj gönderme akışla (SSE) olduğu için RTK Query dışında: lib/assistantStream.ts.
    getAssistantChats: builder.query<ApiResponse<{ chats: AssistantChatSummary[] }>, void>({
      query: () => '/ai/agent/chats',
      providesTags: ['AssistantChats'],
    }),
    getAssistantChat: builder.query<ApiResponse<{ chat: AssistantChat }>, string>({
      query: (id) => `/ai/agent/chats/${id}`,
      keepUnusedDataFor: 0,
    }),
    deleteAssistantChat: builder.mutation<ApiResponse<null>, string>({
      query: (id) => ({ url: `/ai/agent/chats/${id}`, method: 'DELETE' }),
      invalidatesTags: ['AssistantChats'],
    }),
    // Asistanın kalıcı hafızası (öğrencinin kaydettirdiği tercihler); silinebilir.
    assistantMemories: builder.query<ApiResponse<{ memories: AssistantMemory[] }>, void>({
      query: () => '/ai/agent/memories',
      providesTags: ['AssistantMemories'],
      keepUnusedDataFor: 0,
    }),
    deleteAssistantMemory: builder.mutation<ApiResponse<null>, string>({
      query: (id) => ({ url: `/ai/agent/memories/${id}`, method: 'DELETE' }),
      invalidatesTags: ['AssistantMemories'],
    }),
    // Sınav hatırlatıcıları (asistan kurar). Tekil kayıt bildirimden açılan karşılama için.
    getExamReminder: builder.query<ApiResponse<{ reminder: ExamReminder }>, string>({
      query: (id) => `/ai/reminders/${id}`,
      providesTags: ['ExamReminders'],
    }),
    cancelExamReminder: builder.mutation<ApiResponse<{ reminder: ExamReminder }>, string>({
      query: (id) => ({ url: `/ai/reminders/${id}`, method: 'DELETE' }),
      invalidatesTags: ['ExamReminders'],
    }),
  }),
});

export const {
  useGetAssistantChatsQuery,
  useGetAssistantChatQuery,
  useDeleteAssistantChatMutation,
  useAssistantMemoriesQuery,
  useDeleteAssistantMemoryMutation,
  useGetExamReminderQuery,
  useCancelExamReminderMutation,
} = aiApi;

export const { useGetAiStatusQuery, useAskNotesQuery, useGetStudySetQuery, usePollStudySetQuery, useRecordQuizAnswerMutation, useGetKnowledgeMapQuery, useGetPracticeListQuery, useUploadStudyFileMutation, useSaveSummaryMutation } =
  aiApi;
