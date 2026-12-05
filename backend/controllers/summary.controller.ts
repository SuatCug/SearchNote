import asyncHandler, { type AuthedRequest } from '../utils/asyncHandler.ts';
import ApiError from '../utils/apiError.ts';
import { Note, Summary, User } from '../models/index.ts';
import { saveNoteFile, removeFile } from '../services/storage.service.ts';
import { enqueueNoteIndex, removeNoteAiData } from '../services/noteIndex.service.ts';
import { renderSummaryPdf, type SummaryContent } from '../services/agent/summary.ts';

// AI asistanının özetleri (create_summary aracı): PDF indirme ve "Save to my study files".
// Sadece özetin sahibi erişir; başkasının özeti "bulunamadı" döner (varlığı sızdırılmaz).

const MAX_STUDY_FILES = 100;

const loadOwnSummary = async (id: string, userId: string) => {
  const summary = await Summary.findOne({ _id: id, user: userId });
  if (!summary) throw new ApiError(404, 'Summary not found.');
  return summary;
};

const fileNameOf = (title: string) => `${title.replace(/[\\/:*?"<>|\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Summary'}.pdf`;

const pdfOf = (summary: InstanceType<typeof Summary>) =>
  renderSummaryPdf({ ...(summary.toObject() as unknown as SummaryContent), createdAt: summary.createdAt });

// GET /api/ai/summaries/:id/pdf — her istekte üretilir (birkaç yüz ms; dosya saklanmaz).
const downloadSummaryPdf = asyncHandler<AuthedRequest>(async (req, res) => {
  const summary = await loadOwnSummary(String(req.params.id), req.user.id);
  const pdf = await pdfOf(summary);
  const name = fileNameOf(summary.title);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Length', String(pdf.length));
  res.setHeader('Content-Disposition', `${req.query.inline === '1' ? 'inline' : 'attachment'}; filename="${name.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(pdf);
});

// POST /api/ai/summaries/:id/save — PDF'i kişisel çalışma dosyası (özel not) olarak kaydeder; ikinci kez basılırsa
// aynı notu döner. Not metni arka planda okunur: sonra quiz / flashcard üretilebilir, asistan içinde arayabilir.
const saveSummary = asyncHandler<AuthedRequest>(async (req, res) => {
  const summary = await loadOwnSummary(String(req.params.id), req.user.id);
  if (summary.savedNote) {
    const existing = await Note.findOne({ _id: summary.savedNote, author: req.user.id }).select('+fileUrl title courseCode fileType');
    // İlk sürümde dosya uzantısız kaydedildi (okunamıyordu): o kayıt silinip aşağıda yeniden oluşturulur.
    if (existing && !existing.fileUrl?.endsWith('.pdf')) {
      await Promise.all([removeFile(existing.fileUrl), removeNoteAiData([existing._id]), Note.deleteOne({ _id: existing._id })]);
    } else if (existing) {
      res.json({ success: true, message: 'Already in your study files.', data: { note: { _id: existing._id, title: existing.title, courseCode: existing.courseCode, fileType: existing.fileType } } });
      return;
    }
  }

  const [author, count] = await Promise.all([
    User.findById(req.user.id).select('university department'),
    Note.countDocuments({ author: req.user.id, visibility: 'private' }),
  ]);
  if (!author) throw new ApiError(404, 'User not found.');
  if (count >= MAX_STUDY_FILES) throw new ApiError(409, `You can keep up to ${MAX_STUDY_FILES} files. Delete an old one first.`);

  const pdf = await pdfOf(summary);
  const fileUrl = await saveNoteFile(pdf, '.pdf'); // uzantı noktalı (getExtension ile aynı)
  const title = summary.title.slice(0, 150);
  let note;
  try {
    note = await Note.create({
      author: req.user.id,
      title,
      university: author.university || '-',
      department: author.department || '-',
      courseName: title,
      visibility: 'private',
      fileUrl,
      originalName: fileNameOf(summary.title),
      fileType: 'pdf',
      fileSize: pdf.length,
    });
  } catch (error) {
    await removeFile(fileUrl);
    throw error;
  }
  summary.savedNote = note._id;
  await summary.save();

  enqueueNoteIndex(note._id).catch((e) => console.error('Index queue error:', (e as Error).message));
  res.status(201).json({
    success: true,
    message: 'Saved to your study files.',
    data: { note: { _id: note._id, title: note.title, courseCode: note.courseCode, fileType: note.fileType } },
  });
});

export { downloadSummaryPdf, saveSummary };
