import mongoose from 'mongoose';

// AI asistanının hazırladığı konu özetleri (create_summary aracı). Sadece sahibi görür.
// PDF her istekte bu kayıttan üretilir (dosya saklanmaz). "Save to my study files" ile özel not olarak
// kaydedilirse savedNote o notu gösterir (bkz. controllers/summary.controller.ts).
// Son güncellemeden 90 gün sonra kendiliğinden silinir (sohbetlerle aynı); kaydedilmiş not silinmez.

const sectionSchema = new mongoose.Schema(
  {
    heading: { type: String, required: true },
    paragraphs: { type: [String], default: undefined },
    bullets: { type: [String], default: undefined },
    // Bölümün şekli (services/agent/figure.ts, normalize edilmiş tarif).
    figure: { type: mongoose.Schema.Types.Mixed, default: undefined },
  },
  { _id: false }
);

const summarySchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    title: { type: String, required: true, maxlength: 120 },
    sections: { type: [sectionSchema], default: [] },
    // Notlardan yazıldıysa kullanılan notlar ve sayfalar; değilse AI'ın genel bilgisiyle yazılmıştır.
    fromNotes: { type: Boolean, default: false },
    sources: {
      type: [{ noteId: String, title: String, pages: [Number], _id: false }],
      default: undefined,
    },
    savedNote: { type: mongoose.Schema.Types.ObjectId, ref: 'Note', default: null },
  },
  { timestamps: true }
);

summarySchema.index({ user: 1, createdAt: -1 });
summarySchema.index({ updatedAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 90 });

export const Summary = mongoose.model('Summary', summarySchema);
export default Summary;
