'use client';

import { useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { mediaUrl } from '@/lib/utils';
import { SafeImage } from './SafeImage';

type Img = { url: string; altText?: string | null; sortOrder?: number; isPrimary?: boolean };

export function ProductGallery({ images, title }: { images: Img[]; title: string }) {
  // Primary image first, then saved order — even if the API returned another order.
  const valid = useMemo(
    () =>
      images
        .filter((i) => i?.url)
        .slice()
        .sort((a, b) => Number(Boolean(b.isPrimary)) - Number(Boolean(a.isPrimary)) || (a.sortOrder ?? 0) - (b.sortOrder ?? 0)),
    [images],
  );
  const [index, setIndex] = useState(0);
  const touchStartX = useRef<number | null>(null);
  const safeIndex = Math.min(index, Math.max(valid.length - 1, 0));
  const current = valid[safeIndex];

  if (!current) {
    return (
      <div className="aspect-square overflow-hidden rounded-3xl bg-slate-100">
        <div className="flex h-full items-center justify-center text-slate-300">Swift Instruments</div>
      </div>
    );
  }

  const go = (next: number) => {
    if (valid.length < 2) return;
    setIndex((next + valid.length) % valid.length);
  };

  return (
    <div
      tabIndex={0}
      aria-label={`${title} image gallery`}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft') go(safeIndex - 1);
        if (e.key === 'ArrowRight') go(safeIndex + 1);
      }}
      onTouchStart={(e) => { touchStartX.current = e.touches[0]?.clientX ?? null; }}
      onTouchEnd={(e) => {
        const start = touchStartX.current;
        touchStartX.current = null;
        if (start == null) return;
        const delta = (e.changedTouches[0]?.clientX ?? start) - start;
        if (Math.abs(delta) > 40) go(safeIndex + (delta < 0 ? 1 : -1));
      }}
      className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 rounded-3xl"
    >
      <div className="relative aspect-square overflow-hidden rounded-3xl bg-slate-100">
        <SafeImage
          src={mediaUrl(current.url)}
          alt={current.altText || title}
          className="h-full w-full object-cover object-center"
          fallback={<div className="flex h-full items-center justify-center text-slate-300">Swift Instruments</div>}
        />
        {valid.length > 1 ? (
          <>
            <button type="button" aria-label="Previous image" onClick={() => go(safeIndex - 1)} className="absolute left-3 top-1/2 -translate-y-1/2 rounded-full bg-white/90 p-2 text-slate-700 shadow hover:bg-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500">
              <ChevronLeft className="h-5 w-5" />
            </button>
            <button type="button" aria-label="Next image" onClick={() => go(safeIndex + 1)} className="absolute right-3 top-1/2 -translate-y-1/2 rounded-full bg-white/90 p-2 text-slate-700 shadow hover:bg-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500">
              <ChevronRight className="h-5 w-5" />
            </button>
            <div className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full bg-black/45 px-3 py-1 text-xs font-medium text-white">
              {safeIndex + 1} / {valid.length}
            </div>
          </>
        ) : null}
      </div>
      {valid.length > 1 ? (
        <div className="mt-3 grid grid-cols-5 gap-2 sm:grid-cols-6">
          {valid.map((img, i) => (
            <button
              key={img.url + i}
              type="button"
              onClick={() => setIndex(i)}
              aria-label={`Show image ${i + 1}`}
              aria-current={i === safeIndex ? 'true' : undefined}
              className={`aspect-square overflow-hidden rounded-xl border-2 bg-slate-100 transition ${i === safeIndex ? 'border-brand-700 ring-2 ring-brand-100' : 'border-transparent hover:border-slate-300'}`}
            >
              <img src={mediaUrl(img.url)} alt={img.altText || `${title} image ${i + 1}`} className="h-full w-full object-cover" loading="lazy" />
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
