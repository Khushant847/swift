'use client';

import { useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { mediaUrl } from '@/lib/utils';
import { SafeImage } from './SafeImage';

type Img = { url: string; altText?: string | null };

export function ProductGallery({ images, title }: { images: Img[]; title: string }) {
  const valid = useMemo(() => images.filter((i) => i?.url), [images]);
  const [index, setIndex] = useState(0);
  const current = valid[index] || valid[0];

  if (!valid.length) {
    return (
      <div className="aspect-square overflow-hidden rounded-3xl bg-slate-100">
        <div className="flex h-full items-center justify-center text-slate-300">Swift Instruments</div>
      </div>
    );
  }

  return (
    <div>
      <div className="relative aspect-square overflow-hidden rounded-3xl bg-slate-100">
        <SafeImage
          src={mediaUrl(current.url)}
          alt={current.altText || title}
          className="h-full w-full object-cover object-center"
          fallback={<div className="flex h-full items-center justify-center text-slate-300">Swift Instruments</div>}
        />
        {valid.length > 1 ? (
          <>
            <button type="button" aria-label="Previous image" onClick={() => setIndex((i) => (i - 1 + valid.length) % valid.length)} className="absolute left-3 top-1/2 -translate-y-1/2 rounded-full bg-white/90 p-2 text-slate-700 shadow hover:bg-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500">
              <ChevronLeft className="h-5 w-5" />
            </button>
            <button type="button" aria-label="Next image" onClick={() => setIndex((i) => (i + 1) % valid.length)} className="absolute right-3 top-1/2 -translate-y-1/2 rounded-full bg-white/90 p-2 text-slate-700 shadow hover:bg-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500">
              <ChevronRight className="h-5 w-5" />
            </button>
            <div className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full bg-black/45 px-3 py-1 text-xs font-medium text-white">
              {index + 1} / {valid.length}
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
              className={`aspect-square overflow-hidden rounded-xl border-2 bg-slate-100 transition ${i === index ? 'border-brand-700 ring-2 ring-brand-100' : 'border-transparent hover:border-slate-300'}`}
            >
              <img src={mediaUrl(img.url)} alt={img.altText || `${title} image ${i + 1}`} className="h-full w-full object-cover" loading="lazy" />
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
