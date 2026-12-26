import { useRef, useState } from 'react';
import { ImagePlus, Loader2, Star, Trash2, ArrowUp, ArrowDown } from 'lucide-react';
import { api, ApiError, mediaSrc } from '../lib/api';
import { useToast } from './ui/Toast';
import { MEDIA_PRESETS, acceptForPreset, detectFileMetadata, mediaKindFromFile, specForKind, validateMedia } from '../lib/mediaPresets';

export interface ProductImageValue {
  url: string;
  altText?: string | null;
  sortOrder?: number;
  isPrimary?: boolean;
}

const MAX_IMAGES = 20;

export function ProductImagesEditor({
  value,
  onChange,
  onUploadingChange,
}: {
  value: ProductImageValue[];
  onChange: (next: ProductImageValue[]) => void;
  /** Notifies the parent form so Save stays disabled until every upload settles. */
  onUploadingChange?: (uploading: boolean) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState('');
  const { error, success } = useToast();
  const preset = MEDIA_PRESETS.product;

  function normalize(list: ProductImageValue[]) {
    const next = list.map((img, idx) => ({ ...img, sortOrder: idx, isPrimary: Boolean(img.isPrimary) }));
    if (next.length && !next.some((i) => i.isPrimary)) next[0].isPrimary = true;
    let seen = false;
    for (const img of next) {
      if (img.isPrimary && !seen) seen = true;
      else img.isPrimary = false;
    }
    return next;
  }

  async function handleFiles(files: FileList | File[]) {
    const list = Array.from(files);
    if (!list.length) return;
    const remaining = Math.max(0, MAX_IMAGES - value.length);
    if (remaining === 0) {
      error(`Maximum ${MAX_IMAGES} images per product.`);
      if (inputRef.current) inputRef.current.value = '';
      return;
    }

    const selected = list.slice(0, remaining);
    const overLimit = list.length - selected.length;
    setUploading(true);
    setProgress(`0/${selected.length}`);
    onUploadingChange?.(true);

    // Commit each successful upload to the form immediately so a later failure
    // can never discard already-uploaded images.
    let next = [...value];
    const failures: string[] = [];
    let uploaded = 0;

    try {
      for (let i = 0; i < selected.length; i += 1) {
        const file = selected[i];
        setProgress(`${i + 1}/${selected.length}`);
        const kind = mediaKindFromFile(file);
        if (!kind || !specForKind(preset, kind)) {
          failures.push(`${file.name}: not a supported image for products`);
          continue;
        }
        const meta = await detectFileMetadata(file).catch(() => null);
        if (meta) {
          const issues = validateMedia(meta, preset);
          const blocker = issues.find((item) => item.severity === 'error');
          if (blocker) {
            failures.push(`${file.name}: ${blocker.title}`);
            continue;
          }
        }
        try {
          const form = new FormData();
          form.append('file', file);
          form.append('folder', preset.folder);
          const res = await api.upload<{ url: string }>('/admin/media/upload', form);
          if (!res?.url) throw new Error('Upload succeeded but returned no image URL');
          next.push({ url: res.url, altText: '', sortOrder: next.length, isPrimary: next.length === 0 });
          uploaded += 1;
          onChange(normalize(next));
        } catch (err) {
          const reason = err instanceof ApiError ? err.message : err instanceof Error ? err.message : 'Upload failed';
          failures.push(`${file.name}: ${reason}`);
        }
      }

      // Sanity check: every selected file must be accounted for (saved or failed).
      if (uploaded + failures.length !== selected.length) {
        failures.push('Unexpected upload state — please verify the image list before saving');
      }
      if (uploaded) {
        success(`${uploaded} image${uploaded > 1 ? 's' : ''} uploaded`);
      }
      if (failures.length) {
        error(`${failures.length} of ${selected.length} image${selected.length > 1 ? 's' : ''} could not be added: ${failures.join('; ')}. ${uploaded} uploaded image${uploaded === 1 ? '' : 's'} kept — retry the failed ones before saving.`);
      }
      if (overLimit > 0) {
        error(`Only ${remaining} image${remaining > 1 ? 's' : ''} added — maximum ${MAX_IMAGES} images per product.`);
      }
    } finally {
      setUploading(false);
      setProgress('');
      onUploadingChange?.(false);
      if (inputRef.current) inputRef.current.value = '';
    }
  }

  function removeAt(idx: number) {
    if (uploading) return;
    onChange(normalize(value.filter((_, i) => i !== idx)));
  }
  function setPrimary(idx: number) {
    if (uploading) return;
    onChange(normalize(value.map((img, i) => ({ ...img, isPrimary: i === idx }))));
  }
  function move(idx: number, dir: -1 | 1) {
    if (uploading) return;
    const j = idx + dir;
    if (j < 0 || j >= value.length) return;
    const next = [...value];
    const [item] = next.splice(idx, 1);
    next.splice(j, 0, item);
    onChange(normalize(next));
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <input
          ref={inputRef}
          type="file"
          accept={acceptForPreset(preset)}
          multiple
          className="hidden"
          onChange={(e) => { if (e.target.files?.length) void handleFiles(e.target.files); }}
        />
        <button type="button" className="btn-outline" disabled={uploading} onClick={() => inputRef.current?.click()}>
          {uploading ? <Loader2 className="h-4 w-4 animate-spin" /> : <ImagePlus className="h-4 w-4" />}
          {uploading ? `Uploading ${progress}…` : 'Add images'}
        </button>
        <span className="text-xs text-slate-500">
          Select multiple images at once. {value.length}/{MAX_IMAGES} saved. Primary image is shown first.
        </span>
      </div>

      {value.length ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
          {value.map((img, idx) => (
            <div key={`${img.url}-${idx}`} className={`group relative overflow-hidden rounded-xl border bg-slate-50 ${img.isPrimary ? 'border-brand-500 ring-2 ring-brand-100' : 'border-slate-200'}`}>
              <div className="aspect-square bg-slate-100">
                <img src={mediaSrc(img.url)} alt={img.altText || `Product image ${idx + 1}`} className="h-full w-full object-cover" />
              </div>
              <div className="space-y-2 p-2">
                <div className="flex items-center justify-between gap-1">
                  <span className={`text-[11px] font-semibold ${img.isPrimary ? 'text-brand-700' : 'text-slate-400'}`}>{img.isPrimary ? 'Primary' : `Image ${idx + 1}`}</span>
                  <button type="button" className={`rounded p-1 ${img.isPrimary ? 'text-amber-500' : 'text-slate-400 hover:bg-amber-50 hover:text-amber-500'}`} title="Set as primary" aria-label="Set as primary" disabled={uploading} onClick={() => setPrimary(idx)}>
                    <Star className={`h-4 w-4 ${img.isPrimary ? 'fill-amber-400' : ''}`} />
                  </button>
                </div>
                <div className="flex items-center gap-1">
                  <button type="button" className="btn-ghost !px-2 !py-1" title="Move left" aria-label="Move image up" onClick={() => move(idx, -1)} disabled={uploading || idx === 0}><ArrowUp className="h-3.5 w-3.5" /></button>
                  <button type="button" className="btn-ghost !px-2 !py-1" title="Move right" aria-label="Move image down" onClick={() => move(idx, 1)} disabled={uploading || idx === value.length - 1}><ArrowDown className="h-3.5 w-3.5" /></button>
                  <button type="button" className="btn-ghost !px-2 !py-1 text-red-600 hover:bg-red-50 ml-auto" title="Remove image" aria-label="Remove image" onClick={() => removeAt(idx)} disabled={uploading}><Trash2 className="h-3.5 w-3.5" /></button>
                </div>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50 px-4 py-8 text-center text-sm text-slate-500">
          No product images yet. Add one or more images.
        </div>
      )}
    </div>
  );
}
