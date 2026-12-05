import { Schema, model, type Types } from 'mongoose';

// Sınav hatırlatıcısı: öğrenci asistana "çarşamba CENG213 sınavım var" dediğinde asistan (set_exam_reminder
// aracı) kaydeder. Sınavdan bir gün önce sabah bildirim gider: "Sınavına bir gün kaldı, beraber çalışalım mı?"
// Bkz. services/examReminder.service.ts (zamanlayıcı) ve docs/ai-agent.md.
export const REMINDER_STATUSES = ['pending', 'sent', 'cancelled'] as const;
export type ReminderStatus = (typeof REMINDER_STATUSES)[number];

export interface IExamReminder {
  user: Types.ObjectId;
  // Öğrencinin söylediği sınav adı: "CENG213 midterm", "Calculus 2 final".
  title: string;
  course?: string;
  // Sınav günü (İstanbul saatiyle günün başı) ve varsa saati ("14:00").
  examDate: Date;
  time?: string;
  // Asistanın çalışırken kullanabileceği not (öğrenci belirttiyse / sohbet bir nottan açıldıysa).
  note?: Types.ObjectId;
  // Hatırlatıcının kurulduğu sohbet (bildirimden açılan yeni sohbet buna bağlı değildir; bilgi amaçlı).
  chat?: Types.ObjectId;
  remindAt: Date | null;
  status: ReminderStatus;
  sentAt?: Date;
  // Sınavdan 30 gün sonra kayıt MongoDB tarafından silinir (TTL).
  expiresAt: Date;
  createdAt: Date;
}

const examReminderSchema = new Schema<IExamReminder>(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    title: { type: String, required: true, trim: true, maxlength: 100 },
    course: { type: String, trim: true, maxlength: 80 },
    examDate: { type: Date, required: true },
    time: { type: String, match: /^([01]\d|2[0-3]):[0-5]\d$/ },
    note: { type: Schema.Types.ObjectId, ref: 'Note' },
    chat: { type: Schema.Types.ObjectId, ref: 'AssistantChat' },
    // null: sınav çok yakın olduğu için ayrıca hatırlatma gönderilmez (kayıt yine listelenir).
    remindAt: { type: Date, default: null },
    status: { type: String, enum: REMINDER_STATUSES, default: 'pending' },
    sentAt: { type: Date },
    expiresAt: { type: Date, required: true, expires: 0 },
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false }
);

// Zamanlayıcının sorgusu: zamanı gelmiş, bekleyen hatırlatmalar.
examReminderSchema.index({ status: 1, remindAt: 1 });
examReminderSchema.index({ user: 1, examDate: 1 });

export const ExamReminder = model<IExamReminder>('ExamReminder', examReminderSchema);
export default ExamReminder;
