import mongoose from 'mongoose';

// AI asistanı ile yapılan sohbetler (bkz. services/agent). Sadece sahibi görür.
// Mesajlarda modele giden ham içerik (tool çağrıları, not metinleri) tutulmaz: kullanıcının yazdığı metin,
// asistanın cevabı ve arayüzde gösterilen kaynak / kart özetleri saklanır.
// Son mesajdan 90 gün sonra sohbet kendiliğinden silinir (TTL: updatedAt).

const sourceSchema = new mongoose.Schema(
  {
    n: { type: Number, required: true },
    chunkId: { type: String, required: true },
    page: { type: Number, default: null },
    snippet: { type: String, default: '' },
    note: {
      _id: { type: String, required: true },
      title: { type: String, required: true },
      courseCode: String,
      courseName: String,
      fileType: String,
    },
  },
  { _id: false }
);

const cardSchema = new mongoose.Schema(
  {
    // study: "Start quiz / flashcards" (mevcut çalışma penceresini açar); knowledge: bilgi haritası bağlantısı;
    // figure: asistanın çizdiği grafik / geometri tarifi (services/agent/figure.ts, normalize edilmiş halde).
    // quiz: asistanın yazdığı konu quizi (topic + questions).
    // summary: asistanın yazdığı özet (summaryId → Summary; topic = başlık).
    // reminder: kurulan sınav hatırlatıcısı (services/examReminder.service.ts toReminderJSON biçiminde).
    type: { type: String, enum: ['study', 'knowledge', 'figure', 'quiz', 'summary', 'reminder'], required: true },
    reminder: { type: mongoose.Schema.Types.Mixed, default: undefined },
    summaryId: String,
    fromNotes: Boolean,
    topic: String,
    questions: { type: mongoose.Schema.Types.Mixed, default: undefined },
    figure: { type: mongoose.Schema.Types.Mixed, default: undefined },
    noteId: String,
    noteTitle: String,
    noteAuthor: String,
    count: Number,
    studyKind: { type: String, enum: ['quiz', 'note-quiz', 'flashcards'] },
  },
  { _id: false }
);

const messageSchema = new mongoose.Schema(
  {
    role: { type: String, enum: ['user', 'assistant'], required: true },
    text: { type: String, default: '' },
    sources: { type: [sourceSchema], default: undefined },
    cards: { type: [cardSchema], default: undefined },
    // Asistanın bu cevap için çalıştırdığı araçlar (şeffaflık ve hata ayıklama için).
    steps: { type: [{ tool: String, ok: Boolean, _id: false }], default: undefined },
    // Kullanıcı mesajının eki: mesajla gönderilen fotoğraflar (tek özel çalışma dosyası / not olarak yüklenir).
    attachment: {
      type: new mongoose.Schema({ noteId: { type: String, required: true }, title: String, pages: Number }, { _id: false }),
      default: undefined,
    },
    // Cevap yarıda kesildi (hata / bağlantı koptu).
    incomplete: Boolean,
    createdAt: { type: Date, default: Date.now },
  },
  { _id: true }
);

const assistantChatSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    title: { type: String, required: true, maxlength: 80 },
    messages: { type: [messageSchema], default: [] },
    // Uzun sohbetlerde eski mesajların özeti (bkz. services/agent/memory.ts summarizeChat): modele son mesajlar
    // düz, ondan öncekiler bu özet olarak gider. summaryUpTo: özetin kapsadığı mesaj sayısı (messages[0..summaryUpTo)).
    summary: { type: String, default: '' },
    summaryUpTo: { type: Number, default: 0 },
  },
  { timestamps: true }
);

assistantChatSchema.index({ user: 1, updatedAt: -1 });
assistantChatSchema.index({ updatedAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 90 });

export const AssistantChat = mongoose.model('AssistantChat', assistantChatSchema);
export default AssistantChat;
