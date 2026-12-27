import type { MoDOTMapDocument } from '../types/traffic';

export type SaveResult = 'saved' | 'opened' | 'cancelled';

const fileName = (doc: MoDOTMapDocument) => {
  const ext = doc.officialUrl.match(/\.(pdf|tif|tiff|zip|shp)(\?|$)/i)?.[1]?.toLowerCase() ?? (doc.format === 'PDF' || doc.format === 'GeoPDF' ? 'pdf' : 'bin');
  return `${doc.stateCode ?? 'XX'}_${doc.year}_${doc.title}`.replace(/[^\w.-]+/g, '_').slice(0, 120) + '.' + ext;
};

/** Open the agency's file in a new tab. The app never stores PDF bytes. */
export function openDocument(doc: MoDOTMapDocument) {
  window.open(doc.officialUrl, '_blank', 'noopener,noreferrer');
}

/**
 * Save the file to the user's disk for off-app viewing. Uses the save picker where available.
 * Many agency hosts block cross-origin fetches (CORS); then we fall back to opening the link so the browser can save it.
 */
export async function saveDocument(doc: MoDOTMapDocument): Promise<SaveResult> {
  const name = fileName(doc);
  const picker = (window as any).showSaveFilePicker as undefined | ((o: object) => Promise<any>);
  let handle: any;
  try {
    if (picker) handle = await picker({ suggestedName: name }); // must run inside the click gesture, before any await on the network
  } catch (e: any) {
    if (e?.name === 'AbortError') return 'cancelled';
  }
  try {
    const res = await fetch(doc.officialUrl);
    if (!res.ok) throw new Error(String(res.status));
    const blob = await res.blob();
    if (handle) {
      const w = await handle.createWritable();
      await w.write(blob);
      await w.close();
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    }
    return 'saved';
  } catch {
    openDocument(doc);
    return 'opened';
  }
}

export type BatchSaveResult = { ok: true; bytes: number; sha256: string } | { ok: false; reason: string };

/** Browser file saving does nothing inside the Android app's WebView. */
export const canSaveFiles = () => !(window as any).Capacitor?.isNativePlatform?.();

/** Ask for a target folder (Chromium desktop). null = not supported, so files go to the normal downloads folder. Throws AbortError on cancel. */
export async function pickSaveFolder(): Promise<any | null> {
  const picker = (window as any).showDirectoryPicker as undefined | ((o: object) => Promise<any>);
  return picker ? picker({ mode: 'readwrite' }) : null;
}

/** Fetch one file and write it to disk, measuring its real size and checksum. Never opens a tab: failures are reported to the caller. */
export async function saveDocumentTo(doc: MoDOTMapDocument, folder: any | null): Promise<BatchSaveResult> {
  try {
    const res = await fetch(doc.officialUrl);
    if (!res.ok) return { ok: false, reason: `server answered ${res.status}` };
    const buf = await res.arrayBuffer();
    // a moved file often comes back as an HTML page with status 200
    if (/pdf/i.test(doc.format) && !new TextDecoder('latin1').decode(buf.slice(0, 1024)).includes('%PDF-')) return { ok: false, reason: 'not a PDF (link may have moved)' };
    const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buf)), (b) => b.toString(16).padStart(2, '0')).join('');
    if (folder) {
      const w = await (await folder.getFileHandle(fileName(doc), { create: true })).createWritable();
      await w.write(buf);
      await w.close();
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([buf]));
      a.download = fileName(doc);
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    }
    return { ok: true, bytes: buf.byteLength, sha256 };
  } catch {
    return { ok: false, reason: 'blocked by the site, or offline' };
  }
}
