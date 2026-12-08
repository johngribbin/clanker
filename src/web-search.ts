export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchOptions {
  maxResults?: number;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
}

const DEFAULT_MAX_RESULTS = 5;
const TIMEOUT_MS = 15_000;
const MAX_SNIPPET_CHARS = 280;

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, num: string) => String.fromCodePoint(Number(num)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)));
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function clampSnippet(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= MAX_SNIPPET_CHARS) return clean;
  return `${clean.slice(0, MAX_SNIPPET_CHARS - 1).trimEnd()}…`;
}

export function unwrapDuckDuckGoUrl(rawHref: string): string {
  const decoded = decodeHtmlEntities(rawHref).trim();
  const normalized = decoded.startsWith("//") ? `https:${decoded}` : decoded;
  try {
    const parsed = new URL(normalized);
    return parsed.searchParams.get("uddg") ?? parsed.toString();
  } catch {
    return decoded;
  }
}

export function parseDuckDuckGoHtml(html: string, maxResults: number): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const blocks = html.split(/(?=<div[^>]+class="[^"]*result\b[^"]*results_links)/i);

  for (const block of blocks) {
    if (results.length >= maxResults) break;
    const linkMatch =
      block.match(/<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i) ??
      block.match(/<a[^>]*href="([^"]+)"[^>]*class="[^"]*result__a[^"]*"[^>]*>([\s\S]*?)<\/a>/i);
    if (!linkMatch) continue;

    const url = unwrapDuckDuckGoUrl(linkMatch[1]);
    const title = stripTags(linkMatch[2]);
    if (!title || !/^https?:\/\//i.test(url)) continue;

    const snippetMatch = block.match(
      /<(?:a|div)[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div)>/i,
    );
    const snippet = snippetMatch ? clampSnippet(stripTags(snippetMatch[1])) : "";
    results.push({ title, url, snippet });
  }

  return results;
}

export async function searchWeb(
  query: string,
  opts: WebSearchOptions = {},
): Promise<WebSearchResult[]> {
  const trimmed = query.trim();
  if (!trimmed) throw new Error("Search query must not be empty.");

  const maxResults = Math.max(1, Math.min(10, opts.maxResults ?? DEFAULT_MAX_RESULTS));
  const fetchFn = opts.fetchFn ?? fetch;
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;

  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(trimmed)}`;
  const resp = await fetchFn(url, {
    method: "GET",
    headers: {
      Accept: "text/html,application/xhtml+xml",
      "User-Agent": "Mozilla/5.0 (compatible; clanker/0.1)",
    },
    signal,
  });
  if (!resp.ok) {
    throw new Error(`DuckDuckGo search HTTP ${resp.status}`);
  }
  return parseDuckDuckGoHtml(await resp.text(), maxResults);
}

export function formatSearchResults(query: string, results: WebSearchResult[]): string {
  if (results.length === 0) return `No web results found for "${query}".`;
  const lines = [`Web search results for "${query}":`];
  results.forEach((r, idx) => {
    lines.push(`${idx + 1}. ${r.title}`);
    lines.push(`   ${r.url}`);
    if (r.snippet) lines.push(`   ${r.snippet}`);
  });
  return lines.join("\n");
}
