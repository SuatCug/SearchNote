import asyncHandler, { type AuthedRequest } from '../utils/asyncHandler.ts';
import ApiError from '../utils/apiError.ts';
import { Notification } from '../models/index.ts';
import { OPT_IN_TYPES } from '../models/notification.model.ts';
import { isoDay } from '../services/examReminder.service.ts';
import { parsePagination, buildPagination } from '../utils/pagination.util.ts';
import { emitToUsers } from '../services/realtime.service.ts';

// Yeni bildirim türleri (sınav hatırlatması) sadece ?include=reminders gönderen istemcilere gider: eski mobil
// sürümler bilinmeyen türü çizemez. Okunmamış sayısı da aynı filtreyle sayılır ki rozet listeyle tutarlı olsun.
const baseFilter = (req: AuthedRequest) =>
  String(req.query.include ?? '').split(',').includes('reminders')
    ? { recipient: req.user.id }
    : { recipient: req.user.id, type: { $nin: OPT_IN_TYPES } };

const getNotifications = asyncHandler<AuthedRequest>(async (req, res) => {
  const { page, limit, skip } = parsePagination(req.query);
  const filter = baseFilter(req);

  const [items, total, unreadCount] = await Promise.all([
    Notification.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate('actor', 'fullName avatarUrl')
      .populate('note', 'title')
      .populate('group', 'name')
      .populate('reminder', 'title examDate time status')
      .lean(),
    Notification.countDocuments(filter),
    Notification.countDocuments({ ...filter, read: false }),
  ]);

  // Silinmiş kullanıcı / not / gruba ait bildirimler gösterilmez.
  const visible = items
    .filter((n) => n.actor && (!['like', 'comment'].includes(n.type) || n.note) && (!n.type.startsWith('group') || n.group))
    // Sınav günü İstanbul takvimiyle 'YYYY-MM-DD' olarak gider (saat dilimi kayması olmasın).
    .map((n) => {
      const r = n.reminder as unknown as { _id: unknown; examDate?: Date; time?: string; status?: string } | null | undefined;
      return r && r.examDate ? { ...n, reminder: { _id: String(r._id), examDate: isoDay(r.examDate), time: r.time ?? null, status: r.status } } : n;
    });

  res.json({ success: true, data: { items: visible, unreadCount, pagination: buildPagination(page, limit, total) } });
});

const getUnreadCount = asyncHandler<AuthedRequest>(async (req, res) => {
  const count = await Notification.countDocuments({ ...baseFilter(req), read: false });
  res.json({ success: true, data: { count } });
});

const markAllRead = asyncHandler<AuthedRequest>(async (req, res) => {
  await Notification.updateMany({ recipient: req.user.id, read: false }, { $set: { read: true } });
  emitToUsers(req.user.id, 'notifications:changed');
  res.json({ success: true, data: { count: 0 } });
});

const markRead = asyncHandler<AuthedRequest>(async (req, res) => {
  const result = await Notification.updateOne({ _id: req.params.id, recipient: req.user.id }, { $set: { read: true } });
  if (!result.matchedCount) throw new ApiError(404, 'Notification not found.');
  if (result.modifiedCount) emitToUsers(req.user.id, 'notifications:changed');
  res.json({ success: true });
});

export { getNotifications, getUnreadCount, markAllRead, markRead };
