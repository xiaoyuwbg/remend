/** 商品查询辅助：把前端/CLI 的筛选条件统一成 Repo 的 ProductFilter。 */
import type { ProductFilter, Repo } from '../db/repo.ts';

export type RawQuery = Record<string, string | undefined>;

export function toProductFilter(raw: RawQuery, shopCode: string): ProductFilter {
  const num = (v: string | undefined) => {
    if (v === undefined || v === '') return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const bool = (v: string | undefined) => v === '1' || v === 'true';
  const sort = raw.sort;
  return {
    shopCode,
    q: raw.q?.trim() || undefined,
    status: raw.status || undefined,
    categoryId: raw.categoryId || undefined,
    offerId: raw.offerId || undefined,
    minPrice: num(raw.minPrice),
    maxPrice: num(raw.maxPrice),
    zeroStock: bool(raw.zeroStock),
    archived: raw.archived === undefined || raw.archived === '' ? undefined : bool(raw.archived),
    syncedAfter: raw.syncedAfter || undefined,
    sort: (sort === 'price_asc' || sort === 'price_desc' || sort === 'name' ? sort : 'updated') as
      | 'updated'
      | 'price_asc'
      | 'price_desc'
      | 'name',
    limit: num(raw.limit) ?? 50,
    offset: num(raw.offset) ?? 0,
  };
}

export function listProductIds(repo: Repo, filter: ProductFilter): string[] {
  const { rows } = repo.searchProducts({ ...filter, limit: Math.min(filter.limit ?? 50, 500), offset: filter.offset ?? 0 });
  return rows.map((r) => r.product_id);
}
