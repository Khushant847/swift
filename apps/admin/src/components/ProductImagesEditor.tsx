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

export function ProductImagesEditor({
  value,
  onChange,
}: {
  value: ProductImageValue[];
  onChange: (next: ProductImageValue[]) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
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
    const remaining = Math.max(0, 20 - value.length);
    if (remaining === 0) {
      error('Maximum 20 images per product.');
      if (inputRef.current) inputRef.current.value = '';
      return;
    }
    setUploading(true);
    let next = [...value];
    let added = 0;
    try {
      for (const file of list.slice(0, remaining)) {
        const kind = mediaKindFromFile(file);
        if (!kind || !specForKind(preset, kind)) {
          error(`"${file.name}" is not a supported image for products.`);
          continue;
        }
        const meta = await detectFileMetadata(file).catch(() => null);
        if (meta) {
          const issues = validateMedia(meta, preset);
          const blocker = issues.find((i) => i.severity === 'error');
          if (blocker) { error(`${file.name}: ${blocker.title}`); continue; }
        }
        const form = new FormData();
        form.append('file', file);
        form.append('folder', preset.folder);
        const res = await api.upload<{ url: string }>('/admin/media/upload', form);
        next.push({ url: res.url, altText: '', sortOrder: next.length, isPrimary: next.length === 0 });
        added++;
      }
      if (added) {
        onChange(normalize(next));
        success(`${added} image${added > 1 ? 's' : ''} uploaded`);
      }
      if (list.length > remaining) {
        error(`Only ${remaining} image${remaining > 1 ? 's' : ''} added — maximum 20 images per product.`);
      }
    } catch (err) {
      error(err instanceof ApiError ? err.message : 'Upload failed');
    } finally {
      setUploading(false);
      if (inputRef.current) inputRef.current.value = '';
    }
  }

  function removeAt(idx: number) {
    onChange(normalize(value.filter((_, i) => i !== idx)));
  }
  function setPrimary(idx: number) {
    onChange(normalize(value.map((img, i) => ({ ...img, isPrimary: i === idx }))));
  }
  function move(idx: number, dir: -1 | 1) {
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
          {uploading ? 'Uploading…' : 'Add images'}
        </button>
        <span className="text-xs text-slate-500">You can select multiple images. First/primary image is used as the main product image.</span>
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
                  <button type="button" className={`rounded p-1 ${img.isPrimary ? 'text-amber-500' : 'text-slate-400 hover:bg-amber-50 hover:text-amber-500'}`} title="Set as primary" aria-label="Set as primary" onClick={() => setPrimary(idx)}>
                    <Star className={`h-4 w-4 ${img.isPrimary ? 'fill-amber-400' : ''}`} />
                  </button>
                </div>
                <div className="flex items-center gap-1">
                  <button type="button" className="btn-ghost !px-2 !py-1" title="Move left" aria-label="Move image up" onClick={() => move(idx, -1)} disabled={idx === 0}><ArrowUp className="h-3.5 w-3.5" /></button>
                  <button type="button" className="btn-ghost !px-2 !py-1" title="Move right" aria-label="Move image down" onClick={() => move(idx, 1)} disabled={idx === value.length - 1}><ArrowDown className="h-3.5 w-3.5" /></button>
                  <button type="button" className="btn-ghost !px-2 !py-1 text-red-600 hover:bg-red-50 ml-auto" title="Remove image" aria-label="Remove image" onClick={() => removeAt(idx)}><Trash2 className="h-3.5 w-3.5" /></button>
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


