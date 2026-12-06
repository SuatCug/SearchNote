import mongoose from 'mongoose';

// AI asistanının öğrenci hakkında kalıcı olarak hatırladıkları (uzun süreli hafıza). Sohbet geçmişinden ayrıdır:
// sadece öğrencinin açıkça "bunu hatırla" dediği ya da kalıcı olarak belirttiği tercihler / bilgiler kaydedilir
// (ör. "cevapları kısa ver", "CENG 2. sınıftayım"). Her mesajda asistana bağlam olarak verilir.
// Öğrenci asistana "unut" diyerek ya da hafıza listesinden silebilir; hesap silinince silinir.

const assistantMemorySchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    text: { type: String, required: true, maxlength: 200 },
  },
  { timestamps: true }
);

assistantMemorySchema.index({ user: 1, createdAt: 1 });

export const AssistantMemory = mongoose.model('AssistantMemory', assistantMemorySchema);
export default AssistantMemory;
