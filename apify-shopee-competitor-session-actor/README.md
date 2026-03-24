# Shopee Competitor Session Actor

This is a starter Apify actor for Shopee competitor searches using Playwright and Crawlee.

What it does:
- accepts a list of source products
- generates a keyword when one is not provided
- opens Shopee search pages in a browser session
- captures the `/api/v4/search/search_items` response or falls back to an in-page fetch
- stores normalized competitor rows in the dataset
- persists session pool state across runs so sessions can survive longer than a single execution

Important limitation:
- this is more automatic than pasting cookies into n8n on every run, but it is not a forever-guaranteed login bypass
- for the first run, you should still provide `bootstrapCookiesJson` or `bootstrapCookieHeader`
- Shopee may still invalidate sessions later, so plan for occasional session refreshes

Recommended setup:
- use Apify residential proxies
- keep `maxConcurrency` low, usually `1` or `2`
- start with `maxPagesPerKeyword = 1`

Example input:

```json
{
  "products": [
    {
      "sourceId": "row-1",
      "itemName": "FamiGel 30g - Lubrificante Intimo com pH Neutro em Bisnaga"
    }
  ],
  "marketHost": "shopee.com.br",
  "sortBy": "relevancy",
  "maxPagesPerKeyword": 1,
  "resultsPerPage": 60,
  "keywordMaxTokens": 4,
  "sessionPoolStoreId": "shopee-br-session-pool"
}
```
