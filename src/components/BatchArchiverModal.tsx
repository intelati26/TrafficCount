import React, { useState } from 'react';
import { 
  X, 
  DownloadCloud, 
  CheckCircle2, 
  HardDrive, 
  Layers, 
  FileText, 
  AlertCircle 
} from 'lucide-react';
import { MoDOTMapDocument } from '../types/traffic';
import { trafficDb } from '../services/db';
import { downloadFile } from '../utils/exportUtils';
import { canSaveFiles, openDocument, pickSaveFolder, saveDocumentTo } from '../utils/saveDocument';

interface BatchArchiverModalProps {
  documents: MoDOTMapDocument[];
  agency?: string;
  onClose: () => void;
  onRefresh: () => void;
}

export const BatchArchiverModal: React.FC<BatchArchiverModalProps> = ({
  documents,
  agency = 'DOT',
  onClose,
  onRefresh
}) => {
  const latestYear = Math.max(...documents.map((d) => d.year));
  const [selectedPreset, setSelectedPreset] = useState<'latest' | 'statewide' | 'all' | 'custom'>('latest');
  const [selectedIds, setSelectedIds] = useState<string[]>(
    documents.filter((d) => d.year === latestYear).map((d) => d.id)
  );

  const [isArchiving, setIsArchiving] = useState<boolean>(false);
  const [progress, setProgress] = useState<number>(0);
  const [currentFile, setCurrentFile] = useState<string>('');
  const [isComplete, setIsComplete] = useState<boolean>(false);
  const [savedCount, setSavedCount] = useState<number>(0);
  const [failed, setFailed] = useState<{ doc: MoDOTMapDocument; reason: string }[]>([]);
  const canSave = canSaveFiles();

  const handlePresetChange = (preset: 'latest' | 'statewide' | 'all' | 'custom') => {
    setSelectedPreset(preset);
    if (preset === 'latest') {
      setSelectedIds(documents.filter((d) => d.year === latestYear).map((d) => d.id));
    } else if (preset === 'statewide') {
      setSelectedIds(documents.filter((d) => d.category === 'Statewide Map').map((d) => d.id));
    } else if (preset === 'all') {
      setSelectedIds(documents.map((d) => d.id));
    }
  };

  const toggleSelectDoc = (id: string) => {
    setSelectedPreset('custom');
    if (selectedIds.includes(id)) {
      setSelectedIds(selectedIds.filter((x) => x !== id));
    } else {
      setSelectedIds([...selectedIds, id]);
    }
  };

  const handleStartArchiving = async () => {
    if (selectedIds.length === 0) return;
    let folder: any = null;
    try {
      folder = await pickSaveFolder(); // must run first, inside the click
    } catch (e: any) {
      if (e?.name === 'AbortError') return;
    }
    setIsArchiving(true);
    setProgress(0);
    setIsComplete(false);
    setFailed([]);
    setSavedCount(0);

    const targetDocs = documents.filter((d) => selectedIds.includes(d.id));
    for (let i = 0; i < targetDocs.length; i++) {
      const doc = targetDocs[i];
      setCurrentFile(doc.title);
      const r = await saveDocumentTo(doc, folder);
      if (r.ok === true) {
        setSavedCount((n) => n + 1);
        // record what was really downloaded; only files that reached the disk are marked as archived
        await trafficDb.put('documents', { ...doc, fileMeasured: true, sha256Hash: r.sha256, fileSizeBytes: r.bytes, fileSizeMb: Math.round(r.bytes / 104857.6) / 10 });
        if (!doc.archivedLocally) await trafficDb.toggleArchiveDocument(doc.id, 'Saved to disk by the batch archiver');
      } else {
        setFailed((f) => [...f, { doc, reason: r.reason }]);
      }
      setProgress(Math.round(((i + 1) / targetDocs.length) * 100));
    }

    setIsArchiving(false);
    setIsComplete(true);
    onRefresh();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
      <div className="bg-slate-900 border border-slate-700 rounded-xl max-w-xl w-full shadow-2xl overflow-hidden flex flex-col max-h-[85vh]">
        {/* Modal Header */}
        <div className="p-4 bg-slate-950 border-b border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <DownloadCloud className="w-5 h-5 text-emerald-400" />
            <div>
              <h3 className="font-bold text-slate-100 text-sm">
                {agency} Batch Document Archiver
              </h3>
              <p className="text-[11px] text-slate-400">
                Save {agency} map files to a folder on this device. The app keeps a record, not the files.
              </p>
            </div>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-white p-1">
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body Content */}
        <div className="p-5 overflow-y-auto space-y-4 text-xs">
          {/* Preset Buttons */}
          <div>
            <label className="text-slate-400 block mb-1.5 font-medium">Archiving Presets</label>
            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                onClick={() => handlePresetChange('latest')}
                className={`p-2.5 rounded-lg border text-left transition ${
                  selectedPreset === 'latest'
                    ? 'bg-slate-800 border-emerald-500 text-white font-medium'
                    : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                <div className="font-bold text-slate-200">{documents.length ? `${latestYear} maps` : 'Latest maps'}</div>
                <div className="text-[10px] text-slate-500 mt-0.5">Newest year in the catalog</div>
              </button>

              <button
                type="button"
                onClick={() => handlePresetChange('statewide')}
                className={`p-2.5 rounded-lg border text-left transition ${
                  selectedPreset === 'statewide'
                    ? 'bg-slate-800 border-emerald-500 text-white font-medium'
                    : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                <div className="font-bold text-slate-200">Statewide maps</div>
                <div className="text-[10px] text-slate-500 mt-0.5">Whole-state sheets only</div>
              </button>

              <button
                type="button"
                onClick={() => handlePresetChange('all')}
                className={`p-2.5 rounded-lg border text-left transition ${
                  selectedPreset === 'all'
                    ? 'bg-slate-800 border-emerald-500 text-white font-medium'
                    : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                <div className="font-bold text-slate-200">Everything</div>
                <div className="text-[10px] text-slate-500 mt-0.5">{documents.length} maps, all years</div>
              </button>
            </div>
          </div>

          {/* Selected Summary Card */}
          <div className="bg-slate-950 border border-slate-800 rounded-lg p-3 flex items-center justify-between text-xs">
            <div>
              <span className="text-slate-400 block">Queue Summary:</span>
              <span className="font-bold text-slate-100">
                {selectedIds.length} maps selected
              </span>
            </div>
            <span className="text-[10px] bg-slate-900 border border-slate-800 px-2 py-1 rounded text-emerald-400 font-mono">
              SHA-256 recorded on save
            </span>
          </div>

          {/* Progress Bar (Visible while archiving or complete) */}
          {(isArchiving || isComplete) && (
            <div className="bg-slate-950 border border-slate-800 rounded-lg p-3 space-y-2">
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-slate-300 font-medium">
                  {isComplete ? `Saved ${savedCount} of ${savedCount + failed.length}` : `Saving: ${currentFile}`}
                </span>
                <span className="font-mono text-emerald-400 font-bold">{progress}%</span>
              </div>
              <div className="w-full bg-slate-800 h-2 rounded-full overflow-hidden">
                <div
                  style={{ width: `${progress}%` }}
                  className="bg-emerald-500 h-full transition-all duration-200"
                />
              </div>
              {isComplete && savedCount > 0 && (
                <div className="flex items-center gap-1.5 text-emerald-400 text-[11px] pt-1">
                  <CheckCircle2 className="w-4 h-4" />
                  <span>Saved to disk and recorded in the database vault.</span>
                </div>
              )}
              {isComplete && failed.length > 0 && (
                <div className="text-[11px] text-amber-300 pt-1 space-y-1">
                  <div className="flex items-center gap-1.5"><AlertCircle className="w-4 h-4 shrink-0" />Not saved. Many agency sites, MoDOT included, block web apps from downloading. Open these yourself, or save the link list and run: wget -i map-links.txt</div>
                  <button type="button" onClick={() => downloadFile(failed.map((f) => f.doc.officialUrl).join('\n') + '\n', 'map-links.txt', 'text/plain')} className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200">Save link list</button>
                  {failed.map(({ doc, reason }) => (
                    <button key={doc.id} type="button" onClick={() => openDocument(doc)} className="block text-left underline text-sky-300 hover:text-sky-200">
                      {doc.title} <span className="text-slate-500">({reason})</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Document list checklist */}
          <div className="space-y-1.5">
            <span className="text-slate-400 block font-medium">Selected Documents Checklist</span>
            <div className="max-h-48 overflow-y-auto divide-y divide-slate-800 border border-slate-800 rounded-lg bg-slate-950">
              {documents.map((doc) => {
                const isChecked = selectedIds.includes(doc.id);
                return (
                  <label
                    key={doc.id}
                    className="p-2 flex items-center justify-between gap-2 hover:bg-slate-900 cursor-pointer"
                  >
                    <div className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={isChecked}
                        onChange={() => toggleSelectDoc(doc.id)}
                        disabled={isArchiving}
                        className="accent-emerald-500 rounded"
                      />
                      <span className="text-slate-200 font-medium">{doc.title}</span>
                    </div>
                    <span className="text-slate-500 text-[10px] font-mono">{doc.fileMeasured ? `${doc.fileSizeMb} MB` : doc.format}</span>
                  </label>
                );
              })}
            </div>
          </div>
        </div>

        {/* Modal Actions Footer */}
        <div className="p-4 bg-slate-950 border-t border-slate-800 flex items-center justify-end gap-2">
          <button
            onClick={onClose}
            className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-xs"
          >
            {isComplete ? 'Close' : 'Cancel'}
          </button>

          {!isComplete && (
            <button
              onClick={handleStartArchiving}
              disabled={!canSave || isArchiving || selectedIds.length === 0}
              className="px-4 py-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white font-medium rounded text-xs transition shadow-sm flex items-center gap-1.5"
            >
              <HardDrive className="w-3.5 h-3.5" />
              <span>{!canSave ? 'Use the desktop app to save files' : isArchiving ? 'Saving...' : 'Save selected files'}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
