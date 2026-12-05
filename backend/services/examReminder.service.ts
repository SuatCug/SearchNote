import { Types } from 'mongoose';
import { ExamReminder, Notification } from '../models/index.ts';
import type { IExamReminder } from '../models/examReminder.model.ts';
import { emitToUsers } from './realtime.service.ts';
import { sendPush } from './push.service.ts';

// Sınav hatırlatıcıları: asistan kurar (set_exam_reminder), bu dosyadaki zamanlayıcı sınavdan bir gün önce
// sabah bildirim gönderir. Bildirime dokunan öğrenci asistanda "Sınavına bir gün kaldı, beraber çalışalım mı?"
// karşılamasıyla yeni sohbete gelir (/assistant?exam=<id>).
//
// Saat dilimi: kullanıcılar Türkiye'de; Türkiye 2016'dan beri yaz saati uygulamıyor (sabit UTC+3).
// "Çarşamba", "yarın" gibi günler ve hatırlatma saati İstanbul saatine göre hesaplanır.

const TZ_OFFSET_MS = 3 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
// Hatırlatma, sınavdan önceki gün bu saatte (İstanbul) gider: gün boyu çalışmaya vakit kalır.
export const REMIND_HOUR = 10;
const MAX_DAYS_AHEAD = 365;
const MAX_UPCOMING = 20;
const KEEP_AFTER_EXAM_MS = 30 * DAY_MS;
const SCHEDULER_INTERVAL_MS = 60 * 1000;
const BATCH = 50;

export class ReminderInputError extends Error {}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// İstanbul'daki takvim günü (UTC alanlarıyla okunur).
const local = (date: Date) => new Date(date.getTime() + TZ_OFFSET_MS);
// İstanbul'da o günün 00:00'ı (UTC Date).
const dayStart = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d) - TZ_OFFSET_MS);
const todayStart = (now = new Date()) => {
  const l = local(now);
  return dayStart(l.getUTCFullYear(), l.getUTCMonth() + 1, l.getUTCDate());
};

// "2026-12-09" (İstanbul günü)
export const isoDay = (date: Date) => local(date).toISOString().slice(0, 10);
// "Wednesday, Dec 9"
export const dayLabel = (date: Date) => {
  const l = local(date);
  return `${WEEKDAYS[l.getUTCDay()]}, ${MONTHS[l.getUTCMonth()]} ${l.getUTCDate()}`;
};

// Asistanın tarih hesabı için: "Today is Saturday, 2026-12-05 (Europe/Istanbul, 14:20)."
export const todayContext = (now = new Date()) => {
  const l = local(now);
  return `Today is ${WEEKDAYS[l.getUTCDay()]}, ${isoDay(now)} (Europe/Istanbul time ${l.toISOString().slice(11, 16)}).`;
};

const parseDay = (value: string) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) throw new ReminderInputError('date must be YYYY-MM-DD.');
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const start = dayStart(y, mo, d);
  if (isoDay(start) !== value) throw new ReminderInputError(`${value} is not a real date.`);
  return start;
};

const normalizeTitle = (title: string) => title.toLocaleLowerCase('tr').replace(/\s+/g, ' ').trim();

export const toReminderJSON = (r: Pick<IExamReminder, 'title' | 'course' | 'examDate' | 'time' | 'remindAt' | 'status'> & { _id: unknown }) => ({
  _id: String(r._id),
  title: r.title,
  course: r.course ?? null,
  examDate: isoDay(r.examDate),
  time: r.time ?? null,
  remindAt: r.remindAt ? r.remindAt.toISOString() : null,
  status: r.status,
});

export type ReminderJSON = ReturnType<typeof toReminderJSON>;

interface CreateInput {
  userId: string;
  title: string;
  date: string;
  time?: string;
  course?: string;
  noteId?: string;
  chatId?: string;
}

// Hatırlatıcı kurar. Aynı gün aynı adla bekleyen bir hatırlatıcı varsa yenisi açılmaz, o güncellenir.
// remindAt null dönerse sınav yarın (hatırlatma saati geçmiş): ayrıca bildirim gitmez.
export const createReminder = async ({ userId, title, date, time, course, noteId, chatId }: CreateInput) => {
  const now = new Date();
  const examDate = parseDay(date);
  const today = todayStart(now);
  if (time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new ReminderInputError('time must be HH:MM (24-hour).');
  if (examDate < today) throw new ReminderInputError(`${date} is in the past (today is ${isoDay(now)}).`);
  if (examDate.getTime() === today.getTime()) {
    throw new ReminderInputError('The exam is today, so there is nothing to remind. Help the student study right now instead.');
  }
  if (examDate.getTime() - today.getTime() > MAX_DAYS_AHEAD * DAY_MS) {
    throw new ReminderInputError('Reminders can be set up to a year ahead.');
  }

  const dayBefore = new Date(examDate.getTime() - DAY_MS + REMIND_HOUR * 60 * 60 * 1000);
  const remindAt = dayBefore > now ? dayBefore : null;
  const fields = {
    title: title.trim().slice(0, 100),
    course: course?.trim().slice(0, 80) || undefined,
    examDate,
    time: time || undefined,
    note: noteId && Types.ObjectId.isValid(noteId) ? new Types.ObjectId(noteId) : undefined,
    chat: chatId && Types.ObjectId.isValid(chatId) ? new Types.ObjectId(chatId) : undefined,
    remindAt,
    status: 'pending' as const,
    expiresAt: new Date(examDate.getTime() + KEEP_AFTER_EXAM_MS),
  };

  const sameDay = await ExamReminder.find({ user: userId, examDate, status: 'pending' });
  const existing = sameDay.find((r) => normalizeTitle(r.title) === normalizeTitle(fields.title));
  if (existing) {
    existing.set({ ...fields, note: fields.note ?? existing.note, course: fields.course ?? existing.course });
    await existing.save();
    return { reminder: existing, updated: true };
  }

  const upcoming = await ExamReminder.countDocuments({ user: userId, status: 'pending', examDate: { $gte: today } });
  if (upcoming >= MAX_UPCOMING) {
    throw new ReminderInputError(`The student already has ${MAX_UPCOMING} upcoming exam reminders; ask them to cancel one first.`);
  }
  const reminder = await ExamReminder.create({ user: userId, ...fields });
  return { reminder, updated: false };
};

// Yaklaşan (bugün ve sonrası) iptal edilmemiş sınavlar, tarih sırasıyla.
export const listUpcomingReminders = (userId: string) =>
  ExamReminder.find({ user: userId, status: { $ne: 'cancelled' }, examDate: { $gte: todayStart() } })
    .sort({ examDate: 1, time: 1 })
    .limit(MAX_UPCOMING)
    .lean();

export const getReminder = (userId: string, id: string) =>
  Types.ObjectId.isValid(id) ? ExamReminder.findOne({ _id: id, user: userId }).lean() : null;

// İptal: gönderilmemiş hatırlatma artık gitmez. Zaten gönderildiyse de listeden düşer.
export const cancelReminder = async (userId: string, id: string) => {
  if (!Types.ObjectId.isValid(id)) return null;
  return ExamReminder.findOneAndUpdate({ _id: id, user: userId, status: { $ne: 'cancelled' } }, { $set: { status: 'cancelled' } }, { returnDocument: 'after' }).lean();
};

// ---------- Zamanlayıcı ----------

const deliver = async (r: IExamReminder & { _id: Types.ObjectId }) => {
  const title = r.title;
  await Notification.create({ recipient: r.user, actor: r.user, type: 'exam_reminder', text: title.slice(0, 140), reminder: r._id, ...(r.note && { note: r.note }) });
  emitToUsers(r.user, 'notifications:changed');
  await sendPush([r.user], 'reminders', {
    title: 'Your exam is tomorrow 📚',
    body: `${title}${r.time ? ` at ${r.time}` : ''} is tomorrow. Want to study together?`,
    url: `/assistant?exam=${r._id}`,
    tag: `exam:${r._id}`,
  });
};

// Zamanı gelen hatırlatmaları gönderir. Her kayıt atomik olarak "sent" yapılarak alınır: aynı hatırlatma iki
// kez gitmez (birden fazla sunucu örneği çalışsa bile). Sunucu kapalıyken sınav günü geldiyse bildirim atlanır.
export const processDueReminders = async (now = new Date()) => {
  for (let i = 0; i < BATCH; i++) {
    const r = await ExamReminder.findOneAndUpdate(
      { status: 'pending', remindAt: { $ne: null, $lte: now } },
      { $set: { status: 'sent', sentAt: now } },
      { sort: { remindAt: 1 }, returnDocument: 'after' }
    ).lean();
    if (!r) return;
    if (r.examDate <= now) continue;
    try {
      await deliver(r);
    } catch (error) {
      console.error('Exam reminder error:', (error as Error).message);
    }
  }
};

let timer: NodeJS.Timeout | null = null;

export const startReminderScheduler = () => {
  if (timer) return;
  const tick = () => processDueReminders().catch((e) => console.error('Exam reminder scheduler error:', (e as Error).message));
  void tick();
  timer = setInterval(tick, SCHEDULER_INTERVAL_MS);
  timer.unref();
};
