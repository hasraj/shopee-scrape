<?php

declare(strict_types=1);

function getArg(array $argv, string $name, string $default = ''): string
{
    $index = array_search($name, $argv, true);
    if ($index === false || !isset($argv[$index + 1])) {
        return $default;
    }

    return trim((string) $argv[$index + 1]);
}

function normalizeWhitespace(?string $value): string
{
    return trim((string) preg_replace('/\s+/u', ' ', (string) ($value ?? '')));
}

function stripAccents(string $value): string
{
    $converted = @iconv('UTF-8', 'ASCII//TRANSLIT//IGNORE', $value);
    return $converted !== false ? $converted : $value;
}

function cleanToken(string $value): string
{
    return trim((string) preg_replace('/^[^0-9A-Za-z\x{00C0}-\x{00FF}]+|[^0-9A-Za-z\x{00C0}-\x{00FF}%+.-]+$/u', '', $value));
}

function slugify(string $value): string
{
    $value = strtolower(stripAccents($value));
    $value = preg_replace('/[^a-z0-9]+/', '-', $value) ?? '';
    $value = trim($value, '-');
    return preg_replace('/-+/', '-', $value) ?? '';
}

function toNumber($value): ?float
{
    if ($value === null || $value === '') {
        return null;
    }

    $normalized = str_replace(',', '.', (string) $value);
    return is_numeric($normalized) ? (float) $normalized : null;
}

function normalizeShopeePrice($value): ?float
{
    $num = toNumber($value);
    if ($num === null) {
        return null;
    }

    if (abs($num) >= 100000) {
        return round($num / 100000, 2);
    }

    return $num;
}

function getReviewCount(array $raw): ?float
{
    $ratingCount = $raw['item_rating']['rating_count'] ?? null;

    if (is_array($ratingCount)) {
        return (float) array_sum(array_map('floatval', $ratingCount));
    }

    return toNumber(
        $raw['item_rating']['rcount_with_context'] ?? $raw['cmt_count'] ?? $ratingCount
    );
}

function combineSizeTokens(array $tokens): array
{
    $unitTokens = [
        'g', 'kg', 'mg', 'mcg', 'ml', 'l', 'capsula', 'capsulas', 'caps', 'cap',
        'comprimido', 'comprimidos', 'cp', 'sache', 'saches',
    ];

    $combined = [];
    $count = count($tokens);

    for ($index = 0; $index < $count; $index++) {
        $current = $tokens[$index];
        $next = $tokens[$index + 1] ?? '';
        $normalizedNext = strtolower(stripAccents($next));

        if (preg_match('/^\d+(?:[.,]\d+)?$/', $current) === 1 && in_array($normalizedNext, $unitTokens, true)) {
            $combined[] = $current . $next;
            $index++;
            continue;
        }

        $combined[] = $current;
    }

    return $combined;
}

function generateKeyword(string $itemName, int $maxTokens = 4): string
{
    $stopWords = [
        'a', 'as', 'o', 'os', 'de', 'da', 'do', 'das', 'dos', 'e', 'em', 'com', 'para',
        'por', 'sem', 'na', 'no', 'nas', 'nos', 'ou', 'um', 'uma', 'uns', 'umas', 'kit',
        'unidade', 'unidades', 'und', 'un', 'bisnaga',
    ];

    $normalizedName = normalizeWhitespace($itemName);
    if ($normalizedName === '') {
        return '';
    }

    $segments = preg_split('/\s[-|]\s|[|]+|,\s+|\/\s+(?=[A-Za-z\x{00C0}-\x{00FF}])/u', $normalizedName) ?: [$normalizedName];

    foreach ($segments as $segment) {
        $segment = normalizeWhitespace($segment);
        if ($segment === '') {
            continue;
        }

        $tokens = preg_split('/\s+/u', $segment) ?: [];
        $tokens = array_values(array_filter(array_map('cleanToken', $tokens), static fn ($value) => $value !== ''));
        $tokens = combineSizeTokens($tokens);
        $tokens = array_values(array_filter($tokens, static function ($token) use ($stopWords) {
            return !in_array(strtolower(stripAccents($token)), $stopWords, true);
        }));

        if (!empty($tokens)) {
            return implode(' ', array_slice($tokens, 0, $maxTokens));
        }
    }

    $fallback = preg_split('/\s+/u', $normalizedName) ?: [];
    return implode(' ', array_slice($fallback, 0, $maxTokens));
}

function buildSearchApiUrl(string $marketHost, string $keyword, int $pageNumber, int $pageSize, string $sortBy): string
{
    $query = http_build_query([
        'by' => $sortBy,
        'keyword' => $keyword,
        'limit' => $pageSize,
        'newest' => ($pageNumber - 1) * $pageSize,
        'order' => 'desc',
        'page_type' => 'search',
        'scenario' => 'PAGE_GLOBAL_SEARCH',
        'version' => '2',
    ], '', '&', PHP_QUERY_RFC3986);

    return "https://{$marketHost}/api/v4/search/search_items?{$query}";
}

function requestJson(string $url, string $marketHost, string $keyword, string $cookieHeader): array
{
    $ch = curl_init($url);
    curl_setopt_array($ch, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_FOLLOWLOCATION => true,
        CURLOPT_TIMEOUT => 60,
        CURLOPT_HTTPHEADER => [
            'Accept: application/json, text/plain, */*',
            'Accept-Language: en-US,en;q=0.9',
            'Referer: https://' . $marketHost . '/search?keyword=' . rawurlencode($keyword),
            'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
            'X-Api-Source: pc',
            'Sec-Fetch-Dest: empty',
            'Sec-Fetch-Mode: cors',
            'Sec-Fetch-Site: same-origin',
            'Cookie: ' . $cookieHeader,
        ],
    ]);

    $body = curl_exec($ch);
    $status = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
    $error = curl_error($ch);
    curl_close($ch);

    if ($body === false) {
        throw new RuntimeException('Request failed: ' . $error);
    }

    $decoded = json_decode($body, true);
    return [
        'status' => $status,
        'body' => $body,
        'json' => is_array($decoded) ? $decoded : null,
    ];
}

function parsePayloadItems(?array $payload): array
{
    if (is_array($payload['items'] ?? null)) {
        return $payload['items'];
    }

    if (is_array($payload['data']['items'] ?? null)) {
        return $payload['data']['items'];
    }

    if (is_array($payload['response']['items'] ?? null)) {
        return $payload['response']['items'];
    }

    return [];
}

function buildCookieHeaderFromFileContents(string $contents): string
{
    $contents = trim($contents);
    if ($contents === '') {
        return '';
    }

    $decoded = json_decode($contents, true);
    if (!is_array($decoded)) {
        return preg_replace('/^cookie:\s*/i', '', $contents) ?? $contents;
    }

    $rows = array_is_list($decoded)
        ? $decoded
        : (is_array($decoded['cookies'] ?? null) ? $decoded['cookies'] : []);

    if (empty($rows)) {
        return '';
    }

    $pairs = [];
    foreach ($rows as $row) {
        if (!is_array($row)) {
            continue;
        }

        $name = trim((string) ($row['name'] ?? ''));
        if ($name === '') {
            continue;
        }

        $value = (string) ($row['value'] ?? '');
        $pairs[] = $name . '=' . $value;
    }

    return implode('; ', $pairs);
}

$itemName = getArg($argv, '--item-name');
$keywordArg = getArg($argv, '--keyword');
$marketHost = getArg($argv, '--market-host', 'shopee.com.br');
$sortBy = getArg($argv, '--sort-by', 'relevancy');
$outputPath = getArg($argv, '--output', __DIR__ . DIRECTORY_SEPARATOR . 'shopee-results.json');
$cookieHeader = getArg($argv, '--cookie-header');
$cookieFile = getArg($argv, '--cookie-file');
$excludeShopId = getArg($argv, '--exclude-shop-id');
$pageCount = max(1, (int) (getArg($argv, '--pages', '1') ?: 1));
$pageSize = min(60, max(1, (int) (getArg($argv, '--page-size', '60') ?: 60)));

if ($cookieHeader === '' && $cookieFile !== '') {
    if (!is_file($cookieFile)) {
        fwrite(STDERR, "Cookie file not found: {$cookieFile}\n");
        exit(1);
    }
    $cookieHeader = buildCookieHeaderFromFileContents((string) file_get_contents($cookieFile));
}

$keyword = normalizeWhitespace($keywordArg !== '' ? $keywordArg : generateKeyword($itemName));
if ($keyword === '') {
    fwrite(STDERR, "Use --keyword or --item-name\n");
    exit(1);
}

if ($cookieHeader === '') {
    fwrite(STDERR, "Use --cookie-header or --cookie-file\n");
    exit(1);
}

$results = [];
$seen = [];
$fetchedAt = gmdate('c');

for ($pageNumber = 1; $pageNumber <= $pageCount; $pageNumber++) {
    $url = buildSearchApiUrl($marketHost, $keyword, $pageNumber, $pageSize, $sortBy);
    $response = requestJson($url, $marketHost, $keyword, $cookieHeader);

    if ($response['status'] >= 400 || !is_array($response['json'])) {
        fwrite(STDERR, "Shopee request failed on page {$pageNumber}. HTTP {$response['status']}\n");
        fwrite(STDERR, substr($response['body'], 0, 500) . "\n");
        exit(1);
    }

    $items = parsePayloadItems($response['json']);

    foreach ($items as $index => $row) {
        $raw = $row['item_basic'] ?? $row['item'] ?? $row;
        $itemId = toNumber($raw['itemid'] ?? $raw['item_id'] ?? null);
        $shopId = toNumber($raw['shopid'] ?? $raw['shop_id'] ?? null);

        if ($itemId === null || $shopId === null) {
            continue;
        }

        if ($excludeShopId !== '' && (string) (int) $shopId === (string) (int) $excludeShopId) {
            continue;
        }

        $competitorKey = (string) ((int) $shopId) . ':' . (string) ((int) $itemId);
        if (isset($seen[$competitorKey])) {
            continue;
        }
        $seen[$competitorKey] = true;

        $itemTitle = normalizeWhitespace($raw['name'] ?? $raw['item_name'] ?? '');
        $results[] = [
            'keyword' => $keyword,
            'item_name_input' => $itemName !== '' ? $itemName : null,
            'market_host' => $marketHost,
            'page_number' => $pageNumber,
            'search_rank' => (($pageNumber - 1) * $pageSize) + $index + 1,
            'item_id' => (int) $itemId,
            'shop_id' => (int) $shopId,
            'competitor_key' => $competitorKey,
            'item_name' => $itemTitle !== '' ? $itemTitle : null,
            'item_url' => "https://{$marketHost}/product/" . (int) $shopId . '/' . (int) $itemId,
            'item_slug' => $itemTitle !== '' ? slugify($itemTitle) : null,
            'currency_guess' => str_ends_with($marketHost, '.br') ? 'BRL' : null,
            'price_min' => normalizeShopeePrice($raw['price_min'] ?? $raw['price'] ?? null),
            'price_max' => normalizeShopeePrice($raw['price_max'] ?? $raw['price'] ?? null),
            'price_before_discount' => normalizeShopeePrice($raw['price_before_discount'] ?? $raw['price_before_discount_min'] ?? null),
            'historical_sold' => toNumber($raw['historical_sold'] ?? $raw['sold'] ?? $raw['sold_count'] ?? null),
            'stock' => toNumber($raw['stock'] ?? null),
            'rating_star' => toNumber($raw['item_rating']['rating_star'] ?? $raw['rating_star'] ?? null),
            'review_count' => getReviewCount($raw),
            'liked_count' => toNumber($raw['liked_count'] ?? null),
            'shop_location' => $raw['shop_location'] ?? null,
            'brand' => $raw['brand'] ?? null,
            'is_official_shop' => (bool) ($raw['is_official_shop'] ?? false),
            'is_preferred_plus_seller' => (bool) ($raw['is_preferred_plus_seller'] ?? false),
            'is_shopee_verified' => (bool) ($raw['shopee_verified'] ?? false),
            'is_ad' => (bool) (($row['adsid'] ?? null) || ($raw['ads_keyword'] ?? null) || ($raw['is_ad'] ?? false)),
            'image_id' => $raw['image'] ?? null,
            'response_status' => $response['status'],
            'fetched_at' => $fetchedAt,
        ];
    }
}

$outputDir = dirname($outputPath);
if (!is_dir($outputDir)) {
    mkdir($outputDir, 0777, true);
}

file_put_contents(
    $outputPath,
    json_encode($results, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)
);

fwrite(STDOUT, "Saved " . count($results) . " competitor rows to {$outputPath}\n");
