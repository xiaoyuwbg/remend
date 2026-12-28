/** 运营报告：完全基于本地库（已同步的真实字段）生成，不虚构任何指标。 */
import type { Repo } from '../db/repo.ts';

export type ShopReport = {
  shopCode: string;
  generatedAt: string;
  totals: {
    products: number;
    visible: number;
    invisible: number;
    archived: number;
    zeroStock: number;
    withPrice: number;
    withImages: number;
  };
  issues: Array<{ code: string; severity: string; count: number }>;
  topRiskProducts: Array<{ productId: string; offerId: string; name: string; reasons: string[] }>;
  missingData: {
    noDescriptionSynced: number;
    noCategoryType: number;
  };
  notes: string[];
};

export function buildReport(repo: Repo, shopCode: string): ShopReport {
  const counts = repo.searchProducts({ shopCode, limit: 1 });
  const total = counts.total;

  const statusCount = (status: string) => {
    const r = repo.searchProducts({ shopCode, status, limit: 1 });
    return r.total;
  };
  const zero = repo.searchProducts({ shopCode, zeroStock: true, limit: 1 }).total;

  const issues = repo.issueSummary(shopCode);
  const riskIds = repo.productsWithIssues(shopCode, 20);
  const topRiskProducts = riskIds.map((id) => {
    const p = repo.getProduct(shopCode, id);
    const list = repo.listIssues(shopCode, id);
    return {
      productId: id,
      offerId: p?.offer_id ?? '',
      name: p?.name ?? '',
      reasons: list.filter((i) => i.severity !== 'low').slice(0, 5).map((i) => i.message),
    };
  });

  const all = repo.searchProducts({ shopCode, limit: 500 });
  const rows = [...all.rows];

  const report: ShopReport = {
    shopCode,
    generatedAt: new Date().toISOString(),
    totals: {
      products: total,
      visible: statusCount('visible'),
      invisible: statusCount('invisible'),
      archived: statusCount('archived'),
      zeroStock: zero,
      withPrice: rows.filter((r) => r.price && Number(r.price) > 0).length,
      withImages: rows.filter((r) => (r.image_count ?? 0) > 0).length,
    },
    issues: issues.map((i) => ({ code: i.code, severity: i.severity, count: Number(i.count) })),
    topRiskProducts,
    missingData: {
      noDescriptionSynced: rows.filter((r) => !r.detail_synced_at).length,
      noCategoryType: rows.filter((r) => !r.description_category_id || !r.type_id).length,
    },
    notes: [],
  };

  if (total === 0) {
    report.notes.push('本地库还没有该店铺商品：请先执行 sync 同步商品列表');
  }
  if (report.missingData.noDescriptionSynced > 0) {
    report.notes.push(
      `${report.missingData.noDescriptionSynced} 个商品尚未同步描述（按需读取，避免逐条打接口），AI 生成时会自动补齐`,
    );
  }
  if (report.totals.zeroStock > 0) {
    report.notes.push(`${report.totals.zeroStock} 个商品可用库存为 0，建议核对补货`);
  }
  return report;
}

export function renderReportText(r: ShopReport): string {
  const lines: string[] = [];
  lines.push(`店铺 ${r.shopCode} 运营报告（${r.generatedAt}）`);
  lines.push('─'.repeat(48));
  lines.push(
    `商品总数 ${r.totals.products}｜可见 ${r.totals.visible}｜不可见 ${r.totals.invisible}｜已归档 ${r.totals.archived}`,
  );
  lines.push(
    `有价格 ${r.totals.withPrice}｜有图片 ${r.totals.withImages}｜零库存 ${r.totals.zeroStock}`,
  );
  if (r.issues.length > 0) {
    lines.push('问题分布：');
    for (const i of r.issues.slice(0, 12)) lines.push(`  - [${i.severity}] ${i.code} × ${i.count}`);
  }
  if (r.topRiskProducts.length > 0) {
    lines.push('高风险商品（前 10）：');
    for (const p of r.topRiskProducts.slice(0, 10)) {
      lines.push(`  - ${p.offerId || p.productId} ${p.name.slice(0, 40)}`);
      for (const reason of p.reasons) lines.push(`      · ${reason}`);
    }
  }
  if (r.notes.length > 0) {
    lines.push('备注：');
    for (const n of r.notes) lines.push(`  - ${n}`);
  }
  return lines.join('\n');
}
