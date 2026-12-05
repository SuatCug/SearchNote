import asyncHandler, { type AuthedRequest } from '../utils/asyncHandler.ts';
import ApiError from '../utils/apiError.ts';
import { cancelReminder, getReminder, listUpcomingReminders, toReminderJSON } from '../services/examReminder.service.ts';

// Sınav hatırlatıcıları (asistan kurar; bkz. services/examReminder.service.ts).
// GET /ai/reminders: yaklaşan sınavlar · GET /ai/reminders/:id: bildirimden açılan karşılama için · DELETE: iptal.

const listReminders = asyncHandler<AuthedRequest>(async (req, res) => {
  const items = await listUpcomingReminders(req.user.id);
  res.json({ success: true, data: { reminders: items.map(toReminderJSON) } });
});

const getOne = asyncHandler<AuthedRequest>(async (req, res) => {
  const reminder = await getReminder(req.user.id, String(req.params.id));
  if (!reminder) throw new ApiError(404, 'Reminder not found.');
  res.json({ success: true, data: { reminder: { ...toReminderJSON(reminder), noteId: reminder.note ? String(reminder.note) : null } } });
});

const cancel = asyncHandler<AuthedRequest>(async (req, res) => {
  const reminder = await cancelReminder(req.user.id, String(req.params.id));
  if (!reminder) throw new ApiError(404, 'Reminder not found.');
  res.json({ success: true, data: { reminder: toReminderJSON(reminder) } });
});

export { listReminders, getOne as getReminder, cancel as cancelReminder };
