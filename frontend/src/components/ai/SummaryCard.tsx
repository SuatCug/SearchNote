import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Check, Download, FileText, FolderPlus, Loader2 } from 'lucide-react';
import { useAppSelector } from '@/app/hooks';
import { API_URL } from '@/services/baseApi';
import { useSaveSummaryMutation } from '@/services/aiApi';
import { getErrorMessage } from '@/lib/getErrorMessage';

// Asistanın yazdığı özet (create_summary): PDF'i yeni sekmede açar, indirir ya da çalışma dosyalarına kaydeder.
// PDF endpoint'i Authorization başlığı istediği için fetch ile blob olarak alınır (bkz. lib/downloadNote.ts).

const fetchPdf = async (summaryId: string, token: string | null) => {
  const res = await fetch(`${API_URL}/ai/summaries/${summaryId}/pdf`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) {
    let message = 'Could not load the PDF.';
    try {
      message = ((await res.json()) as { message?: string }).message || message;
    } catch {
      // JSON olmayan hata gövdesi
    }
    throw new Error(message);
  }
  return res.blob();
};

const fileName = (title: string) => `${title.replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'Summary'}.pdf`;

export default function SummaryCard({ summaryId, title, fromNotes }: { summaryId: string; title: string; fromNotes: boolean }) {
  const token = useAppSelector((state) => state.auth.token);
  const [busy, setBusy] = useState<'open' | 'download' | null>(null);
  const [error, setError] = useState('');
  const [save, { data: saved, isLoading: saving }] = useSaveSummaryMutation();
  const savedNote = saved?.data?.note;

  const open = async () => {
    setError('');
    // Pencere tıklamayla hemen açılır (açılır pencere engelleyicisine takılmasın), PDF gelince içine yüklenir.
    const win = window.open('', '_blank');
    setBusy('open');
    try {
      const url = URL.createObjectURL(await fetchPdf(summaryId, token));
      if (win) win.location.href = url;
      else window.location.href = url;
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (e) {
      win?.close();
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const download = async () => {
    setError('');
    setBusy('download');
    try {
      const url = URL.createObjectURL(await fetchPdf(summaryId, token));
      const link = document.createElement('a');
      link.href = url;
      link.download = fileName(title);
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const onSave = async () => {
    setError('');
    try {
      await save(summaryId).unwrap();
    } catch (e) {
      setError(getErrorMessage(e));
    }
  };

  const button = 'inline-flex items-center gap-1.5 rounded-lg border border-gray-200 px-2.5 py-1.5 text-xs font-semibold text-gray-700 hover:border-navy-300 hover:bg-navy-50 disabled:opacity-60';

  return (
    <div className="w-full max-w-md rounded-xl border border-navy-200 bg-white p-3.5 text-sm">
      <button type="button" onClick={open} disabled={busy !== null} className="flex w-full min-w-0 items-center gap-2.5 text-left">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-navy-50 text-navy-600">
          {busy === 'open' ? <Loader2 size={18} className="animate-spin" /> : <FileText size={20} />}
        </span>
        <span className="min-w-0">
          <span className="block truncate font-semibold text-navy-800">{title}</span>
          <span className="block text-xs text-gray-500">Summary PDF · {fromNotes ? 'from your notes' : 'written by the AI'}</span>
        </span>
      </button>
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" onClick={open} disabled={busy !== null} className={button}>
          <FileText size={14} /> Open PDF
        </button>
        <button type="button" onClick={download} disabled={busy !== null} className={button}>
          {busy === 'download' ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />} Download
        </button>
        {savedNote ? (
          <Link to={`/notes/${savedNote._id}`} className={`${button} border-green-200 text-green-700`}>
            <Check size={14} /> Saved · Open in study files
          </Link>
        ) : (
          <button type="button" onClick={onSave} disabled={saving} className={button}>
            {saving ? <Loader2 size={14} className="animate-spin" /> : <FolderPlus size={14} />} Save to my study files
          </button>
        )}
      </div>
      {error && <p className="mt-2 text-xs text-red-600">{error}</p>}
    </div>
  );
}
