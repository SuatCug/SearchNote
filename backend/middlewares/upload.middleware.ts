import multer from 'multer';
import type { NextFunction, Request, Response } from 'express';
import ApiError from '../utils/apiError.ts';
import { NOTE_FILE_TYPES, AVATAR_EXTENSIONS, getExtension, matchesSignature } from '../utils/fileTypes.util.ts';
import { imagesToPdf } from '../services/scan.service.ts';

const MAX_FILE_SIZE = (parseInt(process.env.MAX_FILE_SIZE_MB ?? '', 10) || 25) * 1024 * 1024;
const MAX_AVATAR_SIZE = 2 * 1024 * 1024;
// Telefonla çekilen sayfalar ("pages" alanı): en fazla bu kadar fotoğraf tek PDF'e çevrilir.
const MAX_SCAN_PAGES = 30;
const SCAN_EXTENSIONS = ['.jpg', '.jpeg', '.png']; // getExtension noktalı döner

// Dosyalar önce belleğe alınır; doğrulama başarılı olursa controller storage servisi ile kalıcı hale getirir.
// Böylece validasyon hatasında diskte artık dosya kalmaz.
const createUploader = (allowedExtensions: string[], maxSize: number, errorMessage: string, files = 1) =>
  multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxSize, files },
    fileFilter: (_req, file, cb) => {
      if (!allowedExtensions.includes(getExtension(file.originalname))) {
        return cb(new ApiError(415, errorMessage));
      }
      cb(null, true);
    },
  });

// Not / çalışma dosyası yükleme: ya tek dosya ("file") ya da sayfa fotoğrafları ("pages", sırayla).
// Fotoğraflar burada tek PDF'e çevrilir ve req.file olarak verilir; controller'lar normal bir PDF yüklemesi görür.
const noteUploader = createUploader(
  Object.keys(NOTE_FILE_TYPES),
  MAX_FILE_SIZE,
  'Unsupported file type. Allowed: PDF, DOCX, JPG, PNG, ZIP, RAR.',
  MAX_SCAN_PAGES + 1
).fields([
  { name: 'file', maxCount: 1 },
  { name: 'pages', maxCount: MAX_SCAN_PAGES },
]);

const mergeScannedPages = async (req: Request, _res: Response, next: NextFunction) => {
  try {
    const files = (req.files ?? {}) as Record<string, Express.Multer.File[]>;
    const pages = files.pages ?? [];
    if (!pages.length) {
      req.file = files.file?.[0];
      return next();
    }
    if (files.file?.length) throw new ApiError(400, 'Send either a file or page photos, not both.');
    for (const page of pages) {
      const ext = getExtension(page.originalname);
      if (!SCAN_EXTENSIONS.includes(ext) || !matchesSignature(page.buffer, ext)) {
        throw new ApiError(415, 'Page photos must be JPG or PNG images.');
      }
    }
    const title = String(req.body?.title ?? '').replace(/[\/:*?"<>|\r\n]+/g, ' ').trim().slice(0, 100) || 'Scanned pages';
    const pdf = await imagesToPdf(
      pages.map((p) => p.buffer),
      title
    );
    if (pdf.length > MAX_FILE_SIZE) {
      throw new ApiError(413, `The pages are too large together (max ${Math.round(MAX_FILE_SIZE / 1024 / 1024)} MB). Take fewer photos.`);
    }
    req.file = { ...pages[0], fieldname: 'file', originalname: `${title}.pdf`, mimetype: 'application/pdf', buffer: pdf, size: pdf.length };
    next();
  } catch (error) {
    next(error);
  }
};

const uploadNoteFile = [noteUploader, mergeScannedPages];

const uploadAvatar = createUploader(AVATAR_EXTENSIONS, MAX_AVATAR_SIZE, 'Profile photo must be a JPG or PNG.').single(
  'avatar'
);

export { uploadNoteFile, uploadAvatar };
