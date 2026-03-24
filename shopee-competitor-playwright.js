#!/usr/bin/env node

const { chromium } = require('playwright');

function readArg(name, fallback = '') {
  const flag = `--${name}`;
  const index = process.argv.indexOf(flag);
  if (index >= 0 && index + 1 < process.argv.length) {
    return process.argv[index + 1];
  }
  return process.env[`SHOPEE_${name.toUpperCase().replace(/-/g, '_')}`] ?? fallback;
}

function toNumber(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function normalizeShopeePrice(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }

  const num = Number(value);
  if (!Number.isFinite(num)) {
    return null;
  }

  if (Math.abs(num) >= 100000) {
    return Number((num / 100000).toFixed(2));
  }

  return num;
}

function slugify(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-+/g, '-')
    .toLowerCase();
}

function getRows(response) {
  if (Array.isArray(response?.items)) {
    return response.items;
  }
  if (Array.isArray(response?.data?.items)) {
    return response.data.items;
  }
  if (Array.isArray(response?.response?.items)) {
    return response.response.items;
  }
  return [];
}

function getReviewCount(raw) {
  const ratingCount = raw.item_rating?.rating_count;

  if (Array.isArray(ratingCount)) {
    return ratingCount.reduce((sum, value) => sum + Number(value || 0), 0);
  }

  if (ratingCount !== undefined && ratingCount !== null) {
    return Number(ratingCount);
  }

  if (raw.cmt_count !== undefined && raw.cmt_count !== null) {
    return Number(raw.cmt_count);
  }

  return null;
}

function normalizeItem(row, request, rowIndex, fetchedAt) {
  const raw = row?.item_basic || row?.item || row;
  if (!raw) {
    return null;
  }

  const itemId = raw.itemid ?? raw.item_id;
  const shopId = raw.shopid ?? raw.shop_id;

  if (itemId === undefined || itemId === null || shopId === undefined || shopId === null) {
    return null;
  }

  const itemName = raw.name ?? raw.item_name ?? '';
  const itemSlug = slugify(itemName) || 'item';
  const priceMinRaw = raw.price_min ?? raw.price ?? null;
  const priceMaxRaw = raw.price_max ?? raw.price ?? null;
  const priceBeforeDiscountRaw = raw.price_before_discount ?? raw.price_before_discount_min ?? null;
  const createdAt = raw.ctime ? new Date(Number(raw.ctime) * 1000).toISOString() : null;
  const competitorKey = `${shopId}:${itemId}`;

  return {
    keyword: request.keyword,
    market_host: request.marketHost,
    page_number: request.pageNumber,
    search_rank: request.offset + rowIndex + 1,
    item_id: Number(itemId),
    shop_id: Number(shopId),
    competitor_key: competitorKey,
    item_name: itemName,
    item_url: `https://${request.marketHost}/${itemSlug}-i.${shopId}.${itemId}`,
    currency_guess: request.marketHost.endsWith('.br') ? 'BRL' : null,
    price_min_raw: priceMinRaw,
    price_min: normalizeShopeePrice(priceMinRaw),
    price_max_raw: priceMaxRaw,
    price_max: normalizeShopeePrice(priceMaxRaw),
    price_before_discount_raw: priceBeforeDiscountRaw,
    price_before_discount: normalizeShopeePrice(priceBeforeDiscountRaw),
    historical_sold: raw.historical_sold ?? raw.sold ?? raw.sold_count ?? null,
    stock: raw.stock ?? null,
    rating_star: raw.item_rating?.rating_star ?? raw.rating_star ?? null,
    review_count: getReviewCount(raw),
    liked_count: raw.liked_count ?? null,
    shop_location: raw.shop_location ?? null,
    brand: raw.brand ?? null,
    is_official_shop: Boolean(raw.is_official_shop),
    is_preferred_plus_seller: Boolean(raw.is_preferred_plus_seller),
    is_shopee_verified: Boolean(raw.shopee_verified),
    is_ad: Boolean(row?.adsid || raw.ads_keyword || raw.is_ad),
    image_id: raw.image ?? null,
    fetched_at: fetchedAt,
    created_at: createdAt,
  };
}

async function main() {
  const keyword = String(readArg('keyword')).trim();
  if (!keyword) {
    throw new Error('Missing keyword. Use --keyword "regenesis premium" or SHOPEE_KEYWORD.');
  }

  const marketHost = String(readArg('market-host', 'shopee.com.br')).trim();
  const maxPages = Math.max(1, toNumber(readArg('max-pages', '5'), 5));
  const pageSize = Math.max(1, Math.min(toNumber(readArg('page-size', '60'), 60), 60));
  const sortBy = String(readArg('sort-by', 'relevancy')).trim();
  const headless = String(readArg('headless', 'true')).trim().toLowerCase() !== 'false';
  const excludeShopIdRaw = String(readArg('exclude-shop-id', '')).trim();
  const excludeShopId = excludeShopIdRaw ? Number(excludeShopIdRaw) : null;

  const browser = await chromium.launch({
    headless,
    args: ['--disable-blink-features=AutomationControlled'],
  });

  const context = await browser.newContext({
    locale: 'en-US',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    viewport: { width: 1440, height: 900 },
  });

  const page = await context.newPage();
  const seen = new Set();
  const output = [];
  const fetchedAt = new Date().toISOString();

  try {
    for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
      const pageNumber = pageIndex + 1;
      const offset = pageIndex * pageSize;
      const pageUrl = `https://${marketHost}/search?keyword=${encodeURIComponent(keyword)}&page=${pageIndex}&sortBy=${encodeURIComponent(sortBy)}`;

      const responsePromise = page.waitForResponse((response) => {
        const url = response.url();
        return (
          url.includes('/api/v4/search/search_items') &&
          url.includes(`keyword=${encodeURIComponent(keyword)}`)
        );
      }, { timeout: 30000 });

      await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });

      const apiResponse = await responsePromise;
      if (apiResponse.status() >= 400) {
        const bodyText = await apiResponse.text();
        throw new Error(`Shopee search API returned ${apiResponse.status()}: ${bodyText.slice(0, 500)}`);
      }

      const json = await apiResponse.json();
      const rows = getRows(json);
      if (!rows.length) {
        break;
      }

      for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
        const normalized = normalizeItem(rows[rowIndex], { keyword, marketHost, pageNumber, offset }, rowIndex, fetchedAt);
        if (!normalized) {
          continue;
        }
        if (excludeShopId && normalized.shop_id === excludeShopId) {
          continue;
        }
        if (seen.has(normalized.competitor_key)) {
          continue;
        }
        seen.add(normalized.competitor_key);
        output.push(normalized);
      }

      if (rows.length < pageSize) {
        break;
      }
    }
  } finally {
    await context.close();
    await browser.close();
  }

  process.stdout.write(JSON.stringify({
    keyword,
    market_host: marketHost,
    max_pages: maxPages,
    page_size: pageSize,
    competitor_count: output.length,
    items: output,
  }));
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(message);
  process.exit(1);
});
