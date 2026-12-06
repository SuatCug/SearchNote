import { Router } from 'express';
import { body, param, query } from 'express-validator';
import * as aiController from '../controllers/ai.controller.ts';
import * as agentController from '../controllers/agent.controller.ts';
import { downloadSummaryPdf, saveSummary } from '../controllers/summary.controller.ts';
import { createStudyFile } from '../controllers/note.controller.ts';
import * as reminderController from '../controllers/examReminder.controller.ts';
import { uploadNoteFile } from '../middlewares/upload.middleware.ts';
import authenticate from '../middlewares/auth.middleware.ts';
import requireVerified from '../middlewares/verified.middleware.ts';
import validate from '../middlewares/validate.middleware.ts';
import { idParamRules } from '../validations/common.validation.ts';

const router = Router();
const verifiedOnly = [authenticate, requireVerified];

const askRules = [
  body('question').isString().trim().isLength({ min: 2, max: 300 }).withMessage('Write a question (2-300 characters).'),
  body('noteId').optional({ values: 'falsy' }).isMongoId().withMessage('Invalid note id.'),
  // Ders kodu ya da ders adı ("MATH203" ya da "Calculus 2").
  body('courseCode').optional({ values: 'falsy' }).isString().isLength({ max: 80 }),
  body('answer').optional().isBoolean(),
];

router.get('/status', authenticate, aiController.getStatus);

// AI asistanı (agent): sohbetler + akışla (SSE) mesaj gönderme. Bkz. docs/ai-agent.md.
router.get('/agent/chats', verifiedOnly, agentController.listChats);
router.get('/agent/chats/:id', idParamRules, validate, verifiedOnly, agentController.getChat);
router.delete('/agent/chats/:id', idParamRules, validate, verifiedOnly, agentController.deleteChat);
// Asistanın kalıcı hafızası (öğrencinin kaydettirdiği tercihler / bilgiler): listeleme ve silme.
router.get('/agent/memories', verifiedOnly, agentController.listMemories);
router.delete('/agent/memories/:id', idParamRules, validate, verifiedOnly, agentController.deleteMemory);
router.post(
  '/agent/messages',
  verifiedOnly,
  // regenerate: son cevabı yeniden üretir (mesaj gönderilmez; son kullanıcı mesajı yeniden cevaplanır).
  body('regenerate').optional().isBoolean().toBoolean(),
  body('message')
    .if((_value, { req }) => req.body.regenerate !== true)
    .isString()
    .trim()
    .isLength({ min: 1, max: 1000 })
    .withMessage('Write a message (up to 1000 characters).'),
  body('chatId')
    .if((_value, { req }) => req.body.regenerate === true)
    .notEmpty()
    .withMessage('Choose a chat to regenerate.'),
  body('chatId').optional({ values: 'falsy' }).isMongoId().withMessage('Invalid chat id.'),
  body('noteId').optional({ values: 'falsy' }).isMongoId().withMessage('Invalid note id.'),
  // attachNote: noteId, bu mesajla gönderilen fotoğraflardır (sohbette ek olarak gösterilir; öğrencinin kendi notu olmalı).
  body('attachNote').optional().isBoolean().toBoolean(),
  validate,
  agentController.sendMessage
);
// Asistanın kurduğu sınav hatırlatıcıları (bir gün önce bildirim).
router.get('/reminders', verifiedOnly, reminderController.listReminders);
router.get('/reminders/:id', idParamRules, validate, verifiedOnly, reminderController.getReminder);
router.delete('/reminders/:id', idParamRules, validate, verifiedOnly, reminderController.cancelReminder);
// Asistanın özetleri (create_summary): PDF (?inline=1 tarayıcıda açmak için) ve çalışma dosyalarına kaydetme.
router.get('/summaries/:id/pdf', idParamRules, query('inline').optional().isIn(['1']), validate, verifiedOnly, downloadSummaryPdf);
router.post('/summaries/:id/save', idParamRules, validate, verifiedOnly, saveSummary);
router.post('/ask', verifiedOnly, askRules, validate, aiController.ask);
router.post(
  '/notes/:id/study/:kind',
  idParamRules,
  param('kind').isIn(['quiz', 'note-quiz', 'flashcards', 'topic-quiz']).withMessage('Unknown study tool.'),
  // note-quiz: ?more=1 → "More questions from the note" turu.
  query('more').optional().isIn(['1']),
  // progressive=1: quiz ilk soru hazır olunca döner; poll=1 (&start=N): üretimi süren setin güncel hali.
  query('progressive').optional().isIn(['1']),
  query('poll').optional().isIn(['1']),
  query('start').optional().isInt({ min: 0, max: 100000 }),
  validate,
  verifiedOnly,
  aiController.getStudySet
);

// Bilgi haritası: quiz cevapları kaydedilir, konu grafiği + zayıf konular + öneriler döner.
router.post(
  '/notes/:id/quiz/answers',
  idParamRules,
  body('index').isInt({ min: 0, max: 500 }),
  body('choice').isInt({ min: 0, max: 10 }),
  body('set').optional().isIn(['quiz', 'note-quiz', 'topic-quiz']),
  validate,
  verifiedOnly,
  aiController.answerQuiz
);
router.get('/knowledge', verifiedOnly, aiController.getKnowledgeMap);
router.get(
  '/practice',
  query('q').optional().isString().isLength({ max: 100 }).withMessage('Search is too long.'),
  validate,
  verifiedOnly,
  aiController.getPracticeList
);

// Kişisel çalışma dosyası yükleme (multipart/form-data, dosya alanı: "file"): sadece yükleyen görür.
// Silme: DELETE /api/notes/:id (yazar).
router.post(
  '/files',
  verifiedOnly,
  uploadNoteFile,
  body('title').optional().isString().trim().isLength({ max: 150 }).withMessage('Title can be at most 150 characters.'),
  body('courseCode').optional().isString().trim().isLength({ max: 20 }).withMessage('Course code can be at most 20 characters.'),
  validate,
  createStudyFile
);

export default router;
