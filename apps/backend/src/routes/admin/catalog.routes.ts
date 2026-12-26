import { Router } from 'express';
import type { Request } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { asyncHandler, ok, sanitizeHtml, sanitizeText, slugify, normalizeSearch, ciContains, ApiError } from '../../lib/http';
import { audit } from '../../lib/audit';
import { crudRouter } from './crudFactory';
import {
  bannerSchema,
  gallerySchema,
  productSchema,
  upcomingSchema,
  whySchema,
  reorderSchema,
} from '../../schemas';
import { validate } from '../../middleware/validate';

export const catalogRouter = Router();

// -- Products & Services ------------------------------------------------
const productImageSelect = { id: true, url: true, altText: true, sortOrder: true, isPrimary: true } as const;
const productInclude = { images: { orderBy: [{ isPrimary: 'desc' as const }, { sortOrder: 'asc' as const }, { createdAt: 'asc' as const }], select: productImageSelect } };

function normalizeProductImages(input: unknown, fallbackImageUrl?: string | null) {
  const raw = Array.isArray(input) ? input : [];
  const cleaned = raw
    .map((img: any, idx: number) => ({
      url: typeof img?.url === 'string' ? img.url.trim() : '',
      altText: typeof img?.altText === 'string' ? sanitizeText(img.altText).slice(0, 200) : null,
      sortOrder: Number.isFinite(Number(img?.sortOrder)) ? Number(img.sortOrder) : idx,
      isPrimary: Boolean(img?.isPrimary),
    }))
    .filter((img) => img.url);

  if (!cleaned.length && typeof fallbackImageUrl === 'string' && fallbackImageUrl.trim()) {
    cleaned.push({ url: fallbackImageUrl.trim(), altText: null, sortOrder: 0, isPrimary: true });
  }
  if (cleaned.length && !cleaned.some((i) => i.isPrimary)) cleaned[0].isPrimary = true;
  // ensure only one primary
  let seenPrimary = false;
  for (const img of cleaned) {
    if (img.isPrimary && !seenPrimary) { seenPrimary = true; }
    else if (img.isPrimary) { img.isPrimary = false; }
  }
  return cleaned.map((img, idx) => ({ ...img, sortOrder: idx }));
}

function transformProductPayload(data: Record<string, unknown>, req: Request) {
  const out = { ...data };
  if (typeof out.slug === 'string') {
    const normalized = slugify(out.slug);
    if (normalized) out.slug = normalized;
    else delete out.slug;
  }
  if (req.method === 'POST' && typeof out.title === 'string' && !out.slug) {
    out.slug = slugify(out.title) || `product-${Date.now().toString(36)}`;
  }
  if (out.title) out.title = sanitizeText(String(out.title));
  if (typeof out.description === 'string') out.description = sanitizeHtml(out.description);
  if (typeof out.shortDesc === 'string') out.shortDesc = sanitizeText(out.shortDesc);
  return out;
}

catalogRouter.get(
  '/products',
  asyncHandler(async (req, res) => {
    const { search, category, status } = req.query as Record<string, string>;
    const s = normalizeSearch(search);
    const cat = typeof category === 'string' ? category.trim() : '';
    const items = await prisma.product.findMany({
      where: {
        ...(cat && cat !== 'all' ? { category: cat } : {}),
        ...(status === 'active' ? { isActive: true } : status === 'inactive' ? { isActive: false } : {}),
        ...(s ? { OR: [{ title: ciContains(s) }, { category: ciContains(s) }, { shortDesc: ciContains(s) }, { description: ciContains(s) }] } : {}),
      },
      orderBy: [{ isFeatured: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
      include: productInclude,
    });
    return ok(res, items);
  }),
);

catalogRouter.get(
  '/products/:id',
  asyncHandler(async (req, res) => {
    const item = await prisma.product.findUnique({ where: { id: req.params.id }, include: productInclude });
    if (!item) throw ApiError.notFound('product not found');
    return ok(res, item);
  }),
);

catalogRouter.post(
  '/products',
  validate(productSchema),
  asyncHandler(async (req, res) => {
    const data = transformProductPayload(req.body, req);
    const images = normalizeProductImages((data as any).images, (data as any).imageUrl);
    delete (data as any).images;
    if (images.length) (data as any).imageUrl = images.find((i) => i.isPrimary)?.url || images[0].url;
    const created = await prisma.product.create({
      data: {
        ...(data as any),
        ...(images.length ? { images: { create: images } } : {}),
      },
      include: productInclude,
    });
    await audit({ adminId: req.admin?.sub, adminEmail: req.admin?.email ?? 'system', action: 'create', entity: 'product', entityId: created.id, details: data, req });
    return ok(res, created, 201);
  }),
);

const updateProduct = asyncHandler(async (req, res) => {
  const data = transformProductPayload(req.body, req);
  if (!data || typeof data !== 'object' || Object.keys(data).length === 0) throw ApiError.badRequest('At least one field is required');
  const hasImages = Object.prototype.hasOwnProperty.call(data, 'images');
  const images = hasImages ? normalizeProductImages((data as any).images, (data as any).imageUrl) : null;
  delete (data as any).images;
  if (images) (data as any).imageUrl = images.find((i) => i.isPrimary)?.url || images[0]?.url || (data as any).imageUrl || null;

  const updated = await prisma.$transaction(async (tx) => {
    if (images) {
      await tx.productImage.deleteMany({ where: { productId: req.params.id } });
    }
    return tx.product.update({
      where: { id: req.params.id },
      data: {
        ...(data as any),
        ...(images ? { images: { create: images } } : {}),
      },
      include: productInclude,
    });
  });
  await audit({ adminId: req.admin?.sub, adminEmail: req.admin?.email ?? 'system', action: 'update', entity: 'product', entityId: req.params.id, details: data, req });
  return ok(res, updated);
});

catalogRouter.put('/products/:id', validate(productSchema.partial()), updateProduct);
catalogRouter.patch('/products/:id', validate(productSchema.partial()), updateProduct);

catalogRouter.delete(
  '/products/:id',
  asyncHandler(async (req, res) => {
    await prisma.product.delete({ where: { id: req.params.id } });
    await audit({ adminId: req.admin?.sub, adminEmail: req.admin?.email ?? 'system', action: 'delete', entity: 'product', entityId: req.params.id, req });
    return ok(res, { id: req.params.id, deleted: true });
  }),
);

// -- Hero banners -------------------------------------------------------
catalogRouter.use(
  '/banners',
  crudRouter({
    entity: 'banner',
    delegate: prisma.heroBanner,
    createSchema: bannerSchema,
    updateSchema: bannerSchema.partial(),
    orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
  }),
);

catalogRouter.post(
  '/banners/reorder',
  validate(reorderSchema),
  asyncHandler(async (req, res) => {
    const { items } = req.body as { items: { id: string; position: number }[] };
    await prisma.$transaction(
      items.map((i) =>
        prisma.heroBanner.update({ where: { id: i.id }, data: { displayOrder: i.position } }),
      ),
    );
    return ok(res, { reordered: items.length });
  }),
);

// -- Why Choose Us ------------------------------------------------------
catalogRouter.use(
  '/why-choose-us',
  crudRouter({
    entity: 'why',
    delegate: prisma.whyChooseUs,
    createSchema: whySchema,
    updateSchema: whySchema.partial(),
    orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
    transform: (data: Record<string, unknown>) => ({
      ...data,
      ...(data.title ? { title: sanitizeText(String(data.title)) } : {}),
      ...(data.description ? { description: sanitizeText(String(data.description)) } : {}),
    }),
  }),
);

// -- Upcoming products --------------------------------------------------
catalogRouter.use(
  '/upcoming',
  crudRouter({
    entity: 'upcoming',
    delegate: prisma.upcomingProduct,
    createSchema: upcomingSchema,
    updateSchema: upcomingSchema.partial(),
    orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
    transform: (data: Record<string, unknown>) => ({
      ...data,
      ...(data.title ? { title: sanitizeText(String(data.title)) } : {}),
      ...(data.teaserDesc ? { teaserDesc: sanitizeText(String(data.teaserDesc)) } : {}),
    }),
  }),
);

catalogRouter.post(
  '/upcoming/reorder',
  validate(reorderSchema),
  asyncHandler(async (req, res) => {
    const { items } = req.body as { items: { id: string; position: number }[] };
    await prisma.$transaction(
      items.map((i) =>
        prisma.upcomingProduct.update({ where: { id: i.id }, data: { displayOrder: i.position } }),
      ),
    );
    return ok(res, { reordered: items.length });
  }),
);

// -- Gallery ------------------------------------------------------------
catalogRouter.use(
  '/gallery',
  crudRouter({
    entity: 'gallery',
    delegate: prisma.galleryMedia,
    createSchema: gallerySchema,
    updateSchema: gallerySchema.partial(),
    orderBy: [{ uploadedAt: 'desc' }, { id: 'desc' }],
    listWhere: (req) => {
      const { category } = req.query as Record<string, string>;
      return category && category !== 'all' ? { categoryTag: category } : {};
    },
  }),
);

catalogRouter.post(
  '/gallery/bulk',
  validate(z.object({ items: z.array(gallerySchema).min(1) })),
  asyncHandler(async (req, res) => {
    const { items } = req.body as { items: z.infer<typeof gallerySchema>[] };
    const created = await prisma.galleryMedia.createMany({ data: items });
    return ok(res, { created: created.count }, 201);
  }),
);
