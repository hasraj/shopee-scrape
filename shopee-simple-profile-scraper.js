#!/usr/bin/env node

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { chromium } from 'playwright';
import * as XLSX from 'xlsx';

const OUTPUT_COLUMNS = [
  'input_index',
  'keyword',
  'item_name_input',
  'market_host',
  'page_number',
  'search_rank',
  'item_id',
  'shop_id',
  'competitor_key',
  'item_name',
  'item_url',
  'item_slug',
  'currency_guess',
  'price_min',
  'price_max',
  'price_before_discount',
  'historical_sold',
  'stock',
  'rating_star',
  'review_count',
  'liked_count',
  'shop_location',
  'brand',
  'is_official_shop',
  'is_preferred_plus_seller',
  'is_shopee_verified',
  'is_ad',
  'image_id',
  'response_status',
  'captured_via',
  'fetched_at',
];

const STOP_WORDS = new Set([
  'a', 'as', 'o', 'os', 'de', 'da', 'do', 'das', 'dos', 'e', 'em', 'com', 'para',
  'por', 'sem', 'na', 'no', 'nas', 'nos', 'ou', 'um', 'uma', 'uns', 'umas', 'kit',
  'unidade', 'unidades', 'und', 'un', 'bisnaga',
]);

const UNIT_TOKENS = new Set([
  'g', 'kg', 'mg', 'mcg', 'ml', 'l', 'capsula', 'capsulas', 'caps', 'cap',
  'comprimido', 'comprimidos', 'cp', 'sache', 'saches',
]);

const KEYWORD_FIELD_NAMES = ['keyword', 'search_keyword', 'search term', 'search_term'];
const ITEM_NAME_FIELD_NAMES = ['item_name', 'name', 'title', 'product_title', 'product_name'];

function getArg(name, fallback = '') {
  const index = process.argv.indexOf(name);
  if (index === -1 || index === process.argv.length - 1) {
    return fallback;
  }

  return String(process.argv[index + 1] || '').trim();
}

function hasFlag(name) {
  return process.argv.includes(name);
}

function normalizeWhitespace(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function stripAccents(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '');
}

function cleanToken(value) {
  return String(value ?? '')
    .replace(/^[^0-9A-Za-z\u00C0-\u00FF]+|[^0-9A-Za-z\u00C0-\u00FF%+.-]+$/g, '')
    .trim();
}

function slugify(value) {
  return stripAccents(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-+/g, '-');
}

function toNumber(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }

  const normalized = String(value).replace(/,/g, '.');
  const num = Number(normalized);
  return Number.isFinite(num) ? num : null;
}

function normalizeShopeePrice(value) {
  const num = toNumber(value);
  if (num === null) {
    return null;
  }

  if (Math.abs(num) >= 100000) {
    return Number((num / 100000).toFixed(2));
  }

  return num;
}

function getReviewCount(raw) {
  const ratingCount = raw?.item_rating?.rating_count;

  if (Array.isArray(ratingCount)) {
    return ratingCount.reduce((sum, value) => sum + Number(value || 0), 0);
  }

  return toNumber(raw?.item_rating?.rcount_with_context ?? raw?.cmt_count ?? ratingCount);
}

function combineSizeTokens(tokens) {
  const combined = [];

  for (let index = 0; index < tokens.length; index += 1) {
    const current = tokens[index];
    const next = tokens[index + 1];

    if (/^\d+(?:[.,]\d+)?$/.test(current) && UNIT_TOKENS.has(stripAccents(next).toLowerCase())) {
      combined.push(`${current}${next}`);
      index += 1;
      continue;
    }

    combined.push(current);
  }

  return combined;
}

function generateKeyword(itemName, maxTokens = 4) {
  const normalizedName = normalizeWhitespace(itemName);
  if (!normalizedName) {
    return '';
  }

  const segments = normalizedName
    .split(/\s[-|]\s|[|]+|,\s+|\/\s+(?=[A-Za-z\u00C0-\u00FF])/)
    .map((segment) => normalizeWhitespace(segment))
    .filter(Boolean);

  for (const segment of (segments.length ? segments : [normalizedName])) {
    const tokens = combineSizeTokens(
      segment
        .split(/\s+/)
        .map(cleanToken)
        .filter(Boolean),
    )
      .filter((token) => !STOP_WORDS.has(stripAccents(token).toLowerCase()))
      .slice(0, maxTokens);

    if (tokens.length > 0) {
      return tokens.join(' ');
    }
  }

  return normalizedName.split(/\s+/).slice(0, maxTokens).join(' ');
}

function buildSearchApiUrl({ marketHost, keyword, pageNumber, pageSize, sortBy }) {
  const params = new URLSearchParams({
    by: sortBy,
    keyword,
    limit: String(pageSize),
    newest: String((pageNumber - 1) * pageSize),
    order: 'desc',
    page_type: 'search',
    scenario: 'PAGE_GLOBAL_SEARCH',
    version: '2',
  });

  return `https://${marketHost}/api/v4/search/search_items?${params.toString()}`;
}

function buildSearchPageUrl({ marketHost, keyword, pageNumber, sortBy }) {
  return `https://${marketHost}/search?keyword=${encodeURIComponent(keyword)}&page=${pageNumber - 1}&sortBy=${encodeURIComponent(sortBy)}`;
}

async function waitForEnter(message) {
  const rl = readline.createInterface({ input, output });
  try {
    await rl.question(`${message}\n`);
  } finally {
    rl.close();
  }
}

async function fetchSearchPayload(page, apiUrl) {
  return page.evaluate(async (targetUrl) => {
    const response = await fetch(targetUrl, {
      credentials: 'include',
      headers: {
        accept: 'application/json, text/plain, */*',
      },
    });

    return {
      status: response.status,
      url: response.url,
      bodyText: await response.text(),
    };
  }, apiUrl);
}

function parsePayload(payload) {
  if (Array.isArray(payload?.items)) {
    return payload.items;
  }

  if (Array.isArray(payload?.data?.items)) {
    return payload.data.items;
  }

  if (Array.isArray(payload?.response?.items)) {
    return payload.response.items;
  }

  return [];
}

function getShopeePayloadError(payload) {
  if (!payload || typeof payload !== 'object') {
    return '';
  }

  if (payload.error) {
    return String(payload.error);
  }

  if (payload.errcode) {
    return String(payload.errcode);
  }

  if (payload.message && !Array.isArray(payload.items) && !Array.isArray(payload?.data?.items)) {
    return String(payload.message);
  }

  return '';
}

function directoryHasFiles(dirPath) {
  if (!fs.existsSync(dirPath)) {
    return false;
  }

  try {
    return fs.readdirSync(dirPath).length > 0;
  } catch {
    return false;
  }
}

function copyDirectory(sourceDir, targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  fs.cpSync(sourceDir, targetDir, {
    recursive: true,
    force: true,
    filter: (sourcePath) => {
      const base = path.basename(sourcePath);
      return !/^Singleton|^lockfile$|^LOCK$|^Cookies-journal$|^QuotaManager-journal$/i.test(base);
    },
  });
}

function seedDedicatedChromeProfile({ userDataDir, profileDirectory, seedProfileDir, refreshProfile }) {
  if (!seedProfileDir) {
    return;
  }

  if (!fs.existsSync(seedProfileDir)) {
    throw new Error(`Seed profile directory not found: ${seedProfileDir}`);
  }

  const targetProfileDirectory = profileDirectory || 'Default';
  const targetProfileDir = path.join(userDataDir, targetProfileDirectory);

  if (refreshProfile && fs.existsSync(targetProfileDir)) {
    fs.rmSync(targetProfileDir, { recursive: true, force: true });
  }

  if (!directoryHasFiles(targetProfileDir)) {
    console.log(`Seeding dedicated Chrome profile from ${seedProfileDir} to ${targetProfileDir}`);
    copyDirectory(seedProfileDir, targetProfileDir);
  } else {
    console.log(`Dedicated Chrome profile already exists at ${targetProfileDir}`);
  }

  const sourceRootDir = path.dirname(seedProfileDir);
  for (const fileName of ['Local State', 'First Run']) {
    const sourceFile = path.join(sourceRootDir, fileName);
    const targetFile = path.join(userDataDir, fileName);
    if (fs.existsSync(sourceFile) && (!fs.existsSync(targetFile) || refreshProfile)) {
      fs.copyFileSync(sourceFile, targetFile);
    }
  }
}

function detectDelimiter(line) {
  const commaCount = (line.match(/,/g) || []).length;
  const semicolonCount = (line.match(/;/g) || []).length;
  return semicolonCount > commaCount ? ';' : ',';
}

function parseDelimitedLine(line, delimiter) {
  const cells = [];
  let current = '';
  let inQuotes = false;

  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    const next = line[index + 1];

    if (char === '"') {
      if (inQuotes && next === '"') {
        current += '"';
        index += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }

    if (char === delimiter && !inQuotes) {
      cells.push(current);
      current = '';
      continue;
    }

    current += char;
  }

  cells.push(current);
  return cells.map((cell) => cell.replace(/\r/g, '').trim());
}

function parseCsvText(text) {
  const normalized = String(text ?? '').replace(/^\uFEFF/, '');
  const lines = normalized.split(/\n/).map((line) => line.replace(/\r$/, ''));
  const nonEmptyLines = lines.filter((line) => line.trim() !== '');
  if (!nonEmptyLines.length) {
    return [];
  }

  const delimiter = detectDelimiter(nonEmptyLines[0]);
  const headers = parseDelimitedLine(nonEmptyLines[0], delimiter).map((header, index) => normalizeWhitespace(header) || `column_${index + 1}`);
  const rows = [];

  for (const line of nonEmptyLines.slice(1)) {
    const values = parseDelimitedLine(line, delimiter);
    const row = {};
    for (let index = 0; index < headers.length; index += 1) {
      row[headers[index]] = values[index] ?? '';
    }
    rows.push(row);
  }

  return rows;
}

function getCaseInsensitiveValue(record, fieldName) {
  const wanted = normalizeWhitespace(fieldName).toLowerCase();
  if (!wanted) {
    return '';
  }

  for (const [key, value] of Object.entries(record || {})) {
    if (normalizeWhitespace(key).toLowerCase() === wanted) {
      return value;
    }
  }

  return '';
}

function getFirstRecordValue(record, fieldNames) {
  for (const fieldName of fieldNames) {
    const value = getCaseInsensitiveValue(record, fieldName);
    if (normalizeWhitespace(value)) {
      return value;
    }
  }

  return '';
}

function parseInputFile(inputFile) {
  const extension = path.extname(inputFile).toLowerCase();

  if (extension === '.xlsx' || extension === '.xls') {
    const workbook = XLSX.readFile(inputFile);
    const firstSheetName = workbook.SheetNames[0];
    if (!firstSheetName) {
      return [];
    }
    const worksheet = workbook.Sheets[firstSheetName];
    return XLSX.utils.sheet_to_json(worksheet, {
      defval: '',
      raw: false,
    });
  }

  const contents = fs.readFileSync(inputFile, 'utf8');

  if (extension === '.json') {
    const parsed = JSON.parse(contents);
    if (!Array.isArray(parsed)) {
      throw new Error('JSON input file must contain an array');
    }
    return parsed;
  }

  if (extension === '.csv') {
    return parseCsvText(contents);
  }

  return contents
    .split(/\r?\n/)
    .map((line) => normalizeWhitespace(line))
    .filter(Boolean);
}

function normalizeInputRecord(record, index, inputColumn, inputMode) {
  const inputIndex = index + 1;

  if (typeof record === 'string') {
    const value = normalizeWhitespace(record);
    if (!value) {
      return null;
    }

    if (inputMode === 'keyword') {
      return { inputIndex, keyword: value, itemName: null };
    }

    return { inputIndex, keyword: generateKeyword(value), itemName: value };
  }

  if (!record || typeof record !== 'object') {
    return null;
  }

  const keywordFieldCandidates = inputMode === 'keyword'
    ? [inputColumn, ...KEYWORD_FIELD_NAMES]
    : KEYWORD_FIELD_NAMES;
  const itemFieldCandidates = inputMode === 'item-name'
    ? [inputColumn, ...ITEM_NAME_FIELD_NAMES]
    : [inputColumn, ...ITEM_NAME_FIELD_NAMES];

  const explicitKeyword = normalizeWhitespace(getFirstRecordValue(record, keywordFieldCandidates));
  const explicitItemName = normalizeWhitespace(getFirstRecordValue(record, itemFieldCandidates));

  if (inputMode === 'keyword') {
    return explicitKeyword ? { inputIndex, keyword: explicitKeyword, itemName: null } : null;
  }

  if (inputMode === 'item-name') {
    return explicitItemName ? { inputIndex, keyword: generateKeyword(explicitItemName), itemName: explicitItemName } : null;
  }

  if (explicitKeyword) {
    return {
      inputIndex,
      keyword: explicitKeyword,
      itemName: explicitItemName || null,
    };
  }

  if (explicitItemName) {
    return {
      inputIndex,
      keyword: generateKeyword(explicitItemName),
      itemName: explicitItemName,
    };
  }

  return null;
}

function buildSearchJobs({ itemName, keywordArg, inputFile, inputColumn, inputMode, inputRecords = null }) {
  if (!inputFile && !inputRecords) {
    const keyword = normalizeWhitespace(keywordArg || generateKeyword(itemName));
    if (!keyword) {
      throw new Error('Use --keyword, --item-name, or --input-file');
    }
    return [{
      inputIndex: 1,
      keyword,
      itemName: normalizeWhitespace(itemName) || null,
    }];
  }

  const rawRecords = inputRecords ?? parseInputFile(inputFile);
  const jobs = rawRecords
    .map((record, index) => normalizeInputRecord(record, index, inputColumn, inputMode))
    .filter(Boolean);

  if (!jobs.length) {
    if (inputFile) {
      throw new Error(`No usable products found in ${inputFile}`);
    }
    throw new Error('No usable products found in Google Sheets input');
  }

  return jobs;
}

function csvEscape(value) {
  if (value === null || value === undefined) {
    return '';
  }

  const str = String(value);
  if (/[",\n\r;]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }

  return str;
}

function writeCsv(filePath, rows, columns) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const lines = [columns.map(csvEscape).join(',')];

  for (const row of rows) {
    lines.push(columns.map((column) => csvEscape(row[column] ?? '')).join(','));
  }

  fs.writeFileSync(filePath, `${lines.join('\n')}\n`);
}

function writeXlsx(filePath, rows, columns, sheetName = 'Results') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const worksheet = XLSX.utils.json_to_sheet(rows, {
    header: columns,
  });
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, sheetName);
  XLSX.writeFile(workbook, filePath);
}

function base64UrlEncode(value) {
  return Buffer.from(value).toString('base64url');
}

function parseGoogleSheetUrl(url) {
  const value = normalizeWhitespace(url);
  if (!value) {
    return { spreadsheetId: '', gid: '' };
  }

  try {
    const parsed = new URL(value);
    const match = parsed.pathname.match(/\/spreadsheets\/d\/([^/]+)/);
    return {
      spreadsheetId: match?.[1] || '',
      gid: parsed.searchParams.get('gid') || parsed.hash.replace(/^#gid=/, ''),
    };
  } catch {
    return { spreadsheetId: '', gid: '' };
  }
}

function loadGoogleServiceAccount(serviceAccountPath) {
  const serviceAccount = JSON.parse(fs.readFileSync(serviceAccountPath, 'utf8'));
  if (!serviceAccount.client_email || !serviceAccount.private_key || !serviceAccount.token_uri) {
    throw new Error(`Invalid service account JSON: ${serviceAccountPath}`);
  }
  return serviceAccount;
}

async function getGoogleAccessToken(serviceAccount) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const claimSet = {
    iss: serviceAccount.client_email,
    scope: 'https://www.googleapis.com/auth/spreadsheets',
    aud: serviceAccount.token_uri,
    exp: now + 3600,
    iat: now,
  };

  const unsignedToken = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(claimSet))}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(unsignedToken), serviceAccount.private_key).toString('base64url');
  const assertion = `${unsignedToken}.${signature}`;

  const response = await fetch(serviceAccount.token_uri, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }).toString(),
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.access_token) {
    throw new Error(`Google OAuth failed: ${response.status} ${JSON.stringify(payload)}`);
  }

  return payload.access_token;
}

async function googleApiRequest({
  serviceAccount,
  method = 'GET',
  url,
  body = null,
}) {
  const accessToken = await getGoogleAccessToken(serviceAccount);
  const response = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${accessToken}`,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`Google Sheets API failed: ${response.status} ${JSON.stringify(payload)}`);
  }

  return payload;
}

async function resolveGoogleSheetName({
  serviceAccount,
  spreadsheetId,
  sheetName = '',
  gid = '',
}) {
  if (sheetName) {
    return sheetName;
  }

  if (!spreadsheetId || !gid) {
    throw new Error('Need a Google Sheet name or gid');
  }

  const metadataUrl = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}?fields=sheets(properties(sheetId,title))`;
  const metadata = await googleApiRequest({
    serviceAccount,
    url: metadataUrl,
  });

  const wantedId = Number(gid);
  const match = (metadata.sheets || []).find((sheet) => Number(sheet?.properties?.sheetId) === wantedId);
  if (!match?.properties?.title) {
    throw new Error(`Could not find sheet title for gid ${gid}`);
  }

  return match.properties.title;
}

function valuesToRecords(values) {
  if (!Array.isArray(values) || values.length === 0) {
    return [];
  }

  const headers = values[0].map((header, index) => normalizeWhitespace(header) || `column_${index + 1}`);
  return values.slice(1).map((rowValues) => {
    const record = {};
    for (let index = 0; index < headers.length; index += 1) {
      record[headers[index]] = rowValues[index] ?? '';
    }
    return record;
  });
}

async function readRowsFromGoogleSheets({
  serviceAccount,
  spreadsheetId,
  sheetName,
}) {
  const range = sheetName;
  const valuesUrl = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}?majorDimension=ROWS`;
  const payload = await googleApiRequest({
    serviceAccount,
    url: valuesUrl,
  });

  return valuesToRecords(payload.values || []);
}

function rowsToValues(rows, columns) {
  return rows.map((row) => columns.map((column) => {
    const value = row[column];
    if (value === null || value === undefined) {
      return '';
    }
    return value;
  }));
}

function getGoogleSheetClearRange(sheetRange) {
  const normalized = normalizeWhitespace(sheetRange);
  if (!normalized) {
    return '';
  }

  const bangIndex = normalized.indexOf('!');
  return bangIndex >= 0 ? normalized.slice(0, bangIndex) : normalized;
}

async function clearGoogleSheetValues({
  serviceAccount,
  spreadsheetId,
  sheetRange,
}) {
  const clearRange = getGoogleSheetClearRange(sheetRange);
  if (!clearRange) {
    return null;
  }

  const endpoint = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(clearRange)}:clear`;
  return googleApiRequest({
    serviceAccount,
    method: 'POST',
    url: endpoint,
    body: {},
  });
}

async function appendRowsToGoogleSheets({
  serviceAccount,
  spreadsheetId,
  sheetRange,
  rows,
  columns,
  appendHeader,
}) {
  const values = [
    ...(appendHeader ? [columns] : []),
    ...rowsToValues(rows, columns),
  ];

  if (!values.length) {
    return null;
  }

  const endpoint = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(sheetRange)}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`;
  return googleApiRequest({
    serviceAccount,
    method: 'POST',
    url: endpoint,
    body: {
      majorDimension: 'ROWS',
      values,
    },
  });
}

async function scrapeJob({
  page,
  job,
  marketHost,
  sortBy,
  pageCount,
  pageSize,
}) {
  const outputRows = [];
  const seen = new Set();

  for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
    const searchPageUrl = buildSearchPageUrl({ marketHost, keyword: job.keyword, pageNumber, sortBy });
    const searchApiUrl = buildSearchApiUrl({ marketHost, keyword: job.keyword, pageNumber, pageSize, sortBy });

    const responsePromise = page
      .waitForResponse(
        (response) => response.request().method() === 'GET' && response.url().includes('/api/v4/search/search_items'),
        { timeout: 25000 },
      )
      .catch(() => null);

    await page.goto(searchPageUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(1500);

    let payload = null;
    let responseStatus = null;
    let capturedVia = null;

    const response = await responsePromise;
    if (response) {
      responseStatus = response.status();
      payload = await response.json().catch(() => null);
      if (payload) {
        capturedVia = 'page_response';
      }
    }

    if (!payload) {
      const fallback = await fetchSearchPayload(page, searchApiUrl);
      responseStatus = fallback.status;
      payload = JSON.parse(fallback.bodyText);
      capturedVia = 'page_fetch';
    }

    const payloadError = getShopeePayloadError(payload);
    if ((responseStatus && responseStatus >= 400) || payloadError) {
      throw new Error(`Shopee returned a blocked/error response for "${job.keyword}" (status ${responseStatus ?? 'unknown'}${payloadError ? `, error ${payloadError}` : ''})`);
    }

    const items = parsePayload(payload);
    if (!items.length) {
      if (page.url().includes('/verify/captcha')) {
        throw new Error(`Shopee captcha page is active for "${job.keyword}". Solve the captcha in the browser, then run again without --no-prompt.`);
      }
      throw new Error(`Shopee returned no items for "${job.keyword}" (status ${responseStatus ?? 'unknown'}).`);
    }

    for (let index = 0; index < items.length; index += 1) {
      const row = items[index] || {};
      const raw = row.item_basic || row.item || row;
      const itemId = toNumber(raw?.itemid ?? raw?.item_id);
      const shopId = toNumber(raw?.shopid ?? raw?.shop_id);

      if (!itemId || !shopId) {
        continue;
      }

      const competitorKey = `${shopId}:${itemId}`;
      if (seen.has(competitorKey)) {
        continue;
      }
      seen.add(competitorKey);

      const itemTitle = normalizeWhitespace(raw?.name ?? raw?.item_name);
      outputRows.push({
        input_index: job.inputIndex,
        keyword: job.keyword,
        item_name_input: job.itemName || null,
        market_host: marketHost,
        page_number: pageNumber,
        search_rank: (pageNumber - 1) * pageSize + index + 1,
        item_id: itemId,
        shop_id: shopId,
        competitor_key: competitorKey,
        item_name: itemTitle || null,
        item_url: `https://${marketHost}/product/${shopId}/${itemId}`,
        item_slug: slugify(itemTitle) || null,
        currency_guess: marketHost.endsWith('.br') ? 'BRL' : null,
        price_min: normalizeShopeePrice(raw?.price_min ?? raw?.price),
        price_max: normalizeShopeePrice(raw?.price_max ?? raw?.price),
        price_before_discount: normalizeShopeePrice(raw?.price_before_discount ?? raw?.price_before_discount_min),
        historical_sold: toNumber(raw?.historical_sold ?? raw?.sold ?? raw?.sold_count),
        stock: toNumber(raw?.stock),
        rating_star: toNumber(raw?.item_rating?.rating_star ?? raw?.rating_star),
        review_count: getReviewCount(raw),
        liked_count: toNumber(raw?.liked_count),
        shop_location: raw?.shop_location ?? null,
        brand: raw?.brand ?? null,
        is_official_shop: Boolean(raw?.is_official_shop),
        is_preferred_plus_seller: Boolean(raw?.is_preferred_plus_seller),
        is_shopee_verified: Boolean(raw?.shopee_verified),
        is_ad: Boolean(row?.adsid || raw?.ads_keyword || raw?.is_ad),
        image_id: raw?.image ?? null,
        response_status: responseStatus,
        captured_via: capturedVia,
        fetched_at: new Date().toISOString(),
      });
    }

    if (items.length < pageSize) {
      break;
    }
  }

  return outputRows;
}

async function main() {
  const itemName = getArg('--item-name');
  const keywordArg = getArg('--keyword');
  const inputFile = getArg('--input-file');
  const inputColumn = getArg('--input-column', 'item_name');
  const inputMode = getArg('--input-mode', 'auto').toLowerCase();
  const connectUrl = getArg('--connect-url');
  const marketHost = getArg('--market-host', 'shopee.com.br');
  const sortBy = getArg('--sort-by', 'relevancy');
  const browserName = getArg('--browser', 'chrome');
  const userDataDir = getArg('--user-data-dir', path.join(process.cwd(), 'shopee-profile'));
  const seedProfileDir = getArg('--seed-profile-dir');
  const refreshProfile = hasFlag('--refresh-profile');
  const profileDirectory = getArg('--profile-directory', seedProfileDir ? 'Default' : '');
  const outputPath = getArg('--output', path.join(process.cwd(), 'shopee-results.json'));
  const csvOutputPath = getArg('--csv-output');
  const xlsxOutputPath = getArg('--xlsx-output');
  const xlsxSheetName = getArg('--xlsx-sheet-name', 'Results');
  const pageCount = Math.max(1, Number(getArg('--pages', '1')) || 1);
  const pageSize = Math.max(1, Math.min(Number(getArg('--page-size', '60')) || 60, 60));
  const googleServiceAccountPath = getArg('--google-service-account');
  const googleInputSheetUrl = getArg('--google-input-sheet-url');
  const googleOutputSheetUrl = getArg('--google-output-sheet-url');
  const parsedGoogleInputSheet = parseGoogleSheetUrl(googleInputSheetUrl);
  const parsedGoogleOutputSheet = parseGoogleSheetUrl(googleOutputSheetUrl);
  const googleInputSheetId = getArg('--google-input-sheet-id', parsedGoogleInputSheet.spreadsheetId || '');
  const googleInputSheetGid = getArg('--google-input-sheet-gid', parsedGoogleInputSheet.gid || '');
  const googleInputSheetName = getArg('--google-input-sheet-name');
  const googleOutputSheetId = getArg('--google-sheet-id', getArg('--google-output-sheet-id', parsedGoogleOutputSheet.spreadsheetId || parsedGoogleInputSheet.spreadsheetId || ''));
  const googleOutputSheetGid = getArg('--google-output-sheet-gid', parsedGoogleOutputSheet.gid || '');
  const googleOutputSheetName = getArg('--google-sheet-name', getArg('--google-output-sheet-name', ''));
  let googleOutputSheetRange = getArg('--google-sheet-range');
  const googleAppendHeader = hasFlag('--google-append-header');
  const googleClearOutput = hasFlag('--google-clear-output');

  if (!['auto', 'keyword', 'item-name'].includes(inputMode)) {
    throw new Error('Use --input-mode auto, keyword, or item-name');
  }

  const wantsGoogleInput = Boolean(googleInputSheetId || googleInputSheetName || googleInputSheetGid);
  if (inputFile && wantsGoogleInput) {
    throw new Error('Use either --input-file or Google Sheets input arguments, not both');
  }

  const wantsGoogleOutput = Boolean(googleOutputSheetId || googleOutputSheetName || googleOutputSheetGid || googleOutputSheetRange);
  let googleServiceAccount = null;
  if ((wantsGoogleInput || wantsGoogleOutput) && !googleServiceAccountPath) {
    throw new Error('Use --google-service-account when reading from or writing to Google Sheets');
  }
  if (googleServiceAccountPath) {
    googleServiceAccount = loadGoogleServiceAccount(googleServiceAccountPath);
  }

  let resolvedGoogleInputSheetName = '';
  let inputRecords = null;
  if (wantsGoogleInput) {
    if (!googleInputSheetId) {
      throw new Error('Use --google-input-sheet-url or --google-input-sheet-id for Google Sheets input');
    }
    resolvedGoogleInputSheetName = await resolveGoogleSheetName({
      serviceAccount: googleServiceAccount,
      spreadsheetId: googleInputSheetId,
      sheetName: googleInputSheetName,
      gid: googleInputSheetGid,
    });
    inputRecords = await readRowsFromGoogleSheets({
      serviceAccount: googleServiceAccount,
      spreadsheetId: googleInputSheetId,
      sheetName: resolvedGoogleInputSheetName,
    });
  }

  if (!googleOutputSheetRange && wantsGoogleOutput) {
    if (!googleOutputSheetId) {
      throw new Error('Use --google-output-sheet-url or --google-sheet-id for Google Sheets output');
    }
    const resolvedGoogleOutputSheetName = await resolveGoogleSheetName({
      serviceAccount: googleServiceAccount,
      spreadsheetId: googleOutputSheetId,
      sheetName: googleOutputSheetName,
      gid: googleOutputSheetGid,
    });
    googleOutputSheetRange = `${resolvedGoogleOutputSheetName}!A1`;
  }

  const jobs = buildSearchJobs({
    itemName,
    keywordArg,
    inputFile,
    inputColumn,
    inputMode,
    inputRecords,
  });

  const homeUrl = `https://${marketHost}/`;
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  let browser = null;
  let context = null;

  if (connectUrl) {
    browser = await chromium.connectOverCDP(connectUrl);
    context = browser.contexts().at(0) || await browser.newContext({ locale: 'en-US' });
  } else {
    fs.mkdirSync(userDataDir, { recursive: true });
    seedDedicatedChromeProfile({ userDataDir, profileDirectory, seedProfileDir, refreshProfile });

    const launchOptions = {
      headless: hasFlag('--headless'),
    };

    if (browserName === 'chrome') {
      launchOptions.channel = 'chrome';
    }

    launchOptions.args = [
      '--disable-blink-features=AutomationControlled',
      '--no-first-run',
      '--no-default-browser-check',
      '--start-maximized',
      ...(launchOptions.args || []),
    ];

    if (profileDirectory) {
      launchOptions.args.push(`--profile-directory=${profileDirectory}`);
    }

    context = await chromium.launchPersistentContext(userDataDir, {
      ...launchOptions,
      chromiumSandbox: true,
      ignoreDefaultArgs: ['--enable-automation'],
      viewport: null,
      locale: 'en-US',
    });
  }

  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
    Object.defineProperty(navigator, 'platform', { get: () => 'Win32' });
  });

  await new Promise((resolve) => setTimeout(resolve, 1200));
  let page = context.pages().find((entry) => entry.url().includes(marketHost)) || context.pages().at(-1) || null;
  if (!page) {
    page = await context.newPage();
  }
  await page.bringToFront();

  console.log(`Products to search: ${jobs.length}`);
  if (connectUrl) {
    console.log(`Connected browser: ${connectUrl}`);
  } else {
    console.log(`Profile: ${userDataDir}`);
  }
  if (!connectUrl && profileDirectory) {
    console.log(`Chrome profile directory: ${profileDirectory}`);
  }
  console.log(`JSON output: ${outputPath}`);
  if (csvOutputPath) {
    console.log(`CSV output: ${csvOutputPath}`);
  }
  if (xlsxOutputPath) {
    console.log(`Excel output: ${xlsxOutputPath}`);
  }
  if (resolvedGoogleInputSheetName) {
    console.log(`Google Sheets input: ${resolvedGoogleInputSheetName}`);
  }
  if (googleServiceAccountPath && googleOutputSheetId && googleOutputSheetRange) {
    console.log(`Google Sheets append: ${googleOutputSheetRange}`);
    if (googleClearOutput) {
      console.log('Google Sheets output will be cleared before append');
    }
  }

  console.log(`Initial page URL: ${page.url() || 'about:blank'}`);
  await page.goto(homeUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });

  if (!hasFlag('--no-prompt')) {
    await waitForEnter('Log in to Shopee in the opened browser if needed, solve any captcha, then press Enter here to continue.');
  }

  const outputRows = [];
  const failedJobs = [];

  for (const job of jobs) {
    console.log(`Searching ${job.inputIndex}/${jobs.length}: ${job.keyword}${job.itemName ? ` (${job.itemName})` : ''}`);
    try {
      const rows = await scrapeJob({
        page,
        job,
        marketHost,
        sortBy,
        pageCount,
        pageSize,
      });
      outputRows.push(...rows);
      console.log(`Captured ${rows.length} rows for ${job.keyword}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failedJobs.push({
        input_index: job.inputIndex,
        keyword: job.keyword,
        item_name_input: job.itemName || null,
        error: message,
      });
      console.error(`Failed ${job.keyword}: ${message}`);
    }
  }

  fs.writeFileSync(outputPath, JSON.stringify(outputRows, null, 2));
  console.log(`Saved ${outputRows.length} competitor rows to ${outputPath}`);

  if (csvOutputPath) {
    writeCsv(csvOutputPath, outputRows, OUTPUT_COLUMNS);
    console.log(`Saved CSV to ${csvOutputPath}`);
  }

  if (xlsxOutputPath) {
    writeXlsx(xlsxOutputPath, outputRows, OUTPUT_COLUMNS, xlsxSheetName);
    console.log(`Saved Excel to ${xlsxOutputPath}`);
  }

  if (wantsGoogleOutput) {
    if (!googleServiceAccount || !googleOutputSheetId || !googleOutputSheetRange) {
      throw new Error('Use --google-service-account and Google Sheets output arguments together');
    }
    if (googleClearOutput) {
      await clearGoogleSheetValues({
        serviceAccount: googleServiceAccount,
        spreadsheetId: googleOutputSheetId,
        sheetRange: googleOutputSheetRange,
      });
      console.log(`Cleared Google Sheets output range ${getGoogleSheetClearRange(googleOutputSheetRange)}`);
    }
    const appendResult = await appendRowsToGoogleSheets({
      serviceAccount: googleServiceAccount,
      spreadsheetId: googleOutputSheetId,
      sheetRange: googleOutputSheetRange,
      rows: outputRows,
      columns: OUTPUT_COLUMNS,
      appendHeader: googleAppendHeader,
    });
    const updatedRange = appendResult?.updates?.updatedRange || googleOutputSheetRange;
    console.log(`Appended ${outputRows.length} rows to Google Sheets at ${updatedRange}`);
  }

  if (failedJobs.length) {
    const failedJobsPath = outputPath.replace(/(\.[^.]+)?$/, '.failed.json');
    fs.writeFileSync(failedJobsPath, JSON.stringify(failedJobs, null, 2));
    console.log(`Saved ${failedJobs.length} failed jobs to ${failedJobsPath}`);
  }

  console.log('You can keep using the same browser/profile for later runs.');

  if (connectUrl) {
    if (hasFlag('--close')) {
      await browser?.close();
    }
  } else if (hasFlag('--close')) {
    await context.close();
  }
}

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});
