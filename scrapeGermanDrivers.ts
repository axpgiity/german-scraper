import fs from "node:fs/promises";
import path from "node:path";
import puppeteer, { type Browser, type HTTPRequest, type Page } from "puppeteer";

interface DriverCandidate {
  candidateNameOrAlias: string;
  driverTypeOrLicenseClass: string[];
  currentLocationOrRegion: string;
  availabilityStatus: string;
  contactMethods: {
    phones: string[];
    whatsapp: string[];
  };
  description: string;
  sourceUrl: string;
  sourceTitle: string;
  searchQuery: string;
  matchedSignals: string[];
  scrapedAt: string;
}

interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  searchQuery: string;
}

interface CandidateExtraction {
  candidate: DriverCandidate | null;
  reasonSkipped?: string;
}

const SEARCH_QUERIES = [
  "Fahrer sucht Job",
  "Kraftfahrer sucht Stelle",
  "Fahrer sucht Arbeit",
  "Suche Job als Fahrer",
];

const OUTPUT_FILE = path.resolve(process.cwd(), "raw_german_drivers.json");
const MAX_RESULTS_PER_QUERY = 18;
const MAX_CANDIDATE_PAGES = 60;
const MIN_DELAY_MS = 1_500;
const MAX_DELAY_MS = 3_500;
const NAVIGATION_TIMEOUT_MS = 45_000;
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";

const BLOCKED_RESOURCE_TYPES = new Set(["image", "stylesheet", "font", "media"]);

const CANDIDATE_INTENT_PATTERNS = [
  /\bich\s+suche\b/i,
  /\bsuche\s+(?:job|arbeit|stelle|beschäftigung)\b/i,
  /\bfahrer\s+sucht\s+(?:job|arbeit|stelle)\b/i,
  /\bkraftfahrer\s+sucht\s+(?:job|arbeit|stelle)\b/i,
  /\bsuche\s+job\s+als\s+fahrer\b/i,
  /\bsofort\s+verfügbar\b/i,
  /\bab\s+sofort\b/i,
  /\bverfügbar\b/i,
];

const EMPLOYER_JOB_POSTING_PATTERNS = [
  /\bwir\s+suchen\b/i,
  /\bwir\s+stellen\s+ein\b/i,
  /\bstellenangebot\b/i,
  /\bjobangebot\b/i,
  /\bfahrer\s+gesucht\b/i,
  /\bmitarbeiter\s+gesucht\b/i,
  /\bbewerben\s+sie\s+sich\b/i,
  /\bihre\s+aufgaben\b/i,
  /\bwir\s+bieten\b/i,
  /\barbeitgeber\b/i,
  /\bunternehmen\b/i,
];

const LICENSE_PATTERNS = [
  /\bklasse\s*(?:b|be|c1|c1e|c|ce|d1|d1e|d|de|l|t)\b/gi,
  /\bführerschein\s*(?:klasse\s*)?(?:b|be|c1|c1e|c|ce|d1|d1e|d|de|l|t)\b/gi,
  /\bfahrerlaubnis\s*(?:klasse\s*)?(?:b|be|c1|c1e|c|ce|d1|d1e|d|de|l|t)\b/gi,
  /\bgabelstapler(?:schein)?\b/gi,
  /\bstaplerschein\b/gi,
  /\bflurförder(?:zeug|zeuge)\b/gi,
  /\blkw[-\s]?fahrer\b/gi,
  /\bberufskraftfahrer\b/gi,
  /\blieferfahrer\b/gi,
  /\bkurierfahrer\b/gi,
  /\bpaketfahrer\b/gi,
  /\btaxifahrer\b/gi,
  /\bbusfahrer\b/gi,
];

const AVAILABILITY_PATTERNS = [
  /\bab\s+sofort(?:\s+verfügbar)?\b/gi,
  /\bsofort\s+verfügbar\b/gi,
  /\bkurzfristig\s+verfügbar\b/gi,
  /\bab\s+\d{1,2}\.\d{1,2}\.?\d{0,4}\b/gi,
  /\bab\s+(?:januar|februar|märz|maerz|april|mai|juni|juli|august|september|oktober|november|dezember)\b/gi,
  /\bverfügbar\s+ab\s+\d{1,2}\.\d{1,2}\.?\d{0,4}\b/gi,
];

const LOCATION_PATTERNS = [
  /\b(?:in|aus|raum|region|nähe|naehe|umkreis)\s+([A-ZÄÖÜ][A-Za-zÄÖÜäöüß.-]+(?:\s+[A-ZÄÖÜ][A-Za-zÄÖÜäöüß.-]+){0,3})\b/g,
  /\b(?:plz|postleitzahl)\s*[:\-]?\s*(\d{5})\b/gi,
  /\b(\d{5}\s+[A-ZÄÖÜ][A-Za-zÄÖÜäöüß.-]+(?:\s+[A-ZÄÖÜ][A-Za-zÄÖÜäöüß.-]+){0,2})\b/g,
];

const PHONE_REGEX = /(?:\+49|0049|0)[1-9][0-9]{1,4}(?:[.\s/()-]?[0-9]){5,12}/g;
const WHATSAPP_URL_REGEX = /https?:\/\/(?:wa\.me|api\.whatsapp\.com|chat\.whatsapp\.com)\/[^\s"'<>]+/gi;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomDelayMs(): number {
  return Math.floor(Math.random() * (MAX_DELAY_MS - MIN_DELAY_MS + 1)) + MIN_DELAY_MS;
}

function cleanText(value: string | null | undefined): string {
  if (!value) return "";

  return value
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, " ")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function compactDescription(value: string): string {
  const cleaned = cleanText(value)
    .replace(/\b(cookie|datenschutz|impressum|agb|login|registrieren)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

  return cleaned.slice(0, 1_500);
}

function normalizeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return "";
  }
}

function normalizePhone(value: string): string {
  return value.replace(/[^\d+]/g, "").replace(/^0049/, "+49").trim();
}

function unique<T>(items: T[]): T[] {
  return [...new Set(items.filter(Boolean))];
}

function scoreCandidateIntent(text: string): { score: number; signals: string[] } {
  const signals: string[] = [];
  let score = 0;

  for (const pattern of CANDIDATE_INTENT_PATTERNS) {
    const match = text.match(pattern);
    if (match) {
      score += 2;
      signals.push(match[0]);
    }
  }

  for (const pattern of EMPLOYER_JOB_POSTING_PATTERNS) {
    if (pattern.test(text)) {
      score -= 3;
    }
  }

  return { score, signals: unique(signals.map(cleanText)) };
}

function extractLicenseClasses(text: string): string[] {
  const matches: string[] = [];
  for (const pattern of LICENSE_PATTERNS) {
    matches.push(...[...text.matchAll(pattern)].map((match) => cleanText(match[0])));
  }

  return unique(
    matches.map((match) =>
      match
        .replace(/\bklasse\b/i, "Klasse")
        .replace(/\bführerschein\b/i, "Führerschein")
        .replace(/\bfahrerlaubnis\b/i, "Fahrerlaubnis")
    )
  );
}

function extractAvailability(text: string): string {
  const matches = AVAILABILITY_PATTERNS.flatMap((pattern) =>
    [...text.matchAll(pattern)].map((match) => cleanText(match[0]))
  );

  return unique(matches)[0] ?? "";
}

function extractLocation(text: string): string {
  const candidates: string[] = [];

  for (const pattern of LOCATION_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const value = cleanText(match[1]);
      if (value && !/job|arbeit|stelle|fahrer|suche|sofort|verfügbar/i.test(value)) {
        candidates.push(value);
      }
    }
  }

  return unique(candidates)[0] ?? "";
}

function extractPhones(text: string): string[] {
  const phones = [...text.matchAll(PHONE_REGEX)]
    .map((match) => normalizePhone(match[0]))
    .filter((phone) => {
      const digits = phone.replace(/\D/g, "");
      return digits.length >= 8 && digits.length <= 15;
    });

  return unique(phones);
}

function extractWhatsapp(text: string): string[] {
  const urls = [...text.matchAll(WHATSAPP_URL_REGEX)].map((match) => normalizeUrl(match[0]));
  const whatsappPhones = extractPhones(text)
    .filter((phone) => /whatsapp|whats app|wa\.me/i.test(text))
    .map((phone) => `whatsapp:${phone}`);

  return unique([...urls, ...whatsappPhones]);
}

function extractCandidateNameOrAlias(title: string, text: string): string {
  const cleanTitle = cleanText(title)
    .replace(/\b(fahrer|kraftfahrer|lieferfahrer|kurierfahrer)\s+sucht\s+(job|arbeit|stelle)\b/gi, "")
    .replace(/\bsuche\s+job\s+als\s+fahrer\b/gi, "")
    .replace(/[|:;,-]+$/g, "")
    .trim();

  if (cleanTitle && cleanTitle.length <= 80) {
    return cleanTitle;
  }

  const nameMatch = text.match(/\b(?:ich\s+bin|mein\s+name\s+ist|name)\s*[:\-]?\s*([A-ZÄÖÜ][A-Za-zÄÖÜäöüß.-]{2,}(?:\s+[A-ZÄÖÜ][A-Za-zÄÖÜäöüß.-]{2,}){0,2})/);
  return cleanText(nameMatch?.[1]) || "Unknown / public alias";
}

async function configurePage(page: Page): Promise<void> {
  await page.setUserAgent(USER_AGENT);
  await page.setViewport({ width: 1366, height: 768, deviceScaleFactor: 1 });
  await page.setExtraHTTPHeaders({ "Accept-Language": "de-DE,de;q=0.9,en;q=0.7" });
  await page.setRequestInterception(true);

  page.on("request", (request: HTTPRequest) => {
    if (BLOCKED_RESOURCE_TYPES.has(request.resourceType())) {
      void request.abort();
      return;
    }

    void request.continue();
  });
}

async function newPage(browser: Browser): Promise<Page> {
  const page = await browser.newPage();
  await configurePage(page);
  return page;
}

async function isBlocked(page: Page): Promise<boolean> {
  try {
    const bodyText = (await page.evaluate(() => document.body?.innerText ?? "")).toLowerCase();
    return /captcha|verify you are human|zugriff verweigert|access denied|unusual traffic|sicherheitsfrage|ip-bereich vorübergehend gesperrt|ip-bereich.*gesperrt|temporarily blocked/.test(
      bodyText
    );
  } catch {
    return false;
  }
}

function isLikelySearchOrCategoryPage(url: string): boolean {
  try {
    const parsed = new URL(url);
    const normalized = `${parsed.hostname}${parsed.pathname}`.toLowerCase();

    if (/kleinanzeigen\.de\/s-/.test(normalized) && !/kleinanzeigen\.de\/s-anzeige\//.test(normalized)) {
      return true;
    }

    return /\/search|\/suche|\/jobsuche\/suche|\/jobs(?:\/)?$|\/stellenangebote|\/stellenanzeigen|\/jobangebote|\/anzeigen(?:\/)?$|\/k0(?:c\d+)?$/.test(
      parsed.pathname.toLowerCase()
    );
  } catch {
    return true;
  }
}

async function searchDuckDuckGo(page: Page, query: string): Promise<SearchResult[]> {
  const searchUrl = new URL("https://duckduckgo.com/html/");
  searchUrl.searchParams.set("q", `${query} Deutschland Kontakt Telefon WhatsApp -stellenangebot -fahrer gesucht`);

  try {
    await page.goto(searchUrl.toString(), { waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
    if (await isBlocked(page)) {
      console.warn(`DuckDuckGo appears blocked for query "${query}".`);
      return [];
    }

    const results = await page.evaluate(() => {
      const anchors = Array.from(document.querySelectorAll<HTMLAnchorElement>("a.result__a"));
      return anchors.map((anchor) => {
        const container = anchor.closest(".result");
        const snippet = container?.querySelector(".result__snippet")?.textContent ?? "";
        return {
          title: anchor.textContent ?? "",
          url: anchor.href,
          snippet,
        };
      });
    });

    return results
      .map((result) => ({
        title: cleanText(result.title),
        url: normalizeUrl(result.url),
        snippet: cleanText(result.snippet),
        searchQuery: query,
      }))
      .filter((result) => result.url && !/duckduckgo\.com|google\.com\/search|bing\.com\/search/.test(result.url))
      .slice(0, MAX_RESULTS_PER_QUERY);
  } catch (error) {
    console.warn(`Search failed for "${query}": ${(error as Error).message}`);
    return [];
  }
}

async function searchBing(page: Page, query: string): Promise<SearchResult[]> {
  const searchTexts = [
    `"${query}" Deutschland Telefon WhatsApp Kontakt -stellenangebot -"fahrer gesucht" -"wir suchen"`,
    `site:kleinanzeigen.de/s-anzeige "${query}" Fahrer Telefon WhatsApp`,
    `site:markt.de "${query}" Fahrer Telefon WhatsApp`,
    `site:quoka.de "${query}" Fahrer Telefon WhatsApp`,
    `site:facebook.com/groups "${query}" Fahrer WhatsApp Telefon`,
  ];

  try {
    const allResults: SearchResult[] = [];

    for (const searchText of searchTexts) {
      const searchUrl = new URL("https://www.bing.com/search");
      searchUrl.searchParams.set("q", searchText);

      await page.goto(searchUrl.toString(), { waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
      if (await isBlocked(page)) {
        console.warn(`Bing appears blocked for query "${query}".`);
        continue;
      }

      const results = await page.evaluate(() => {
        const anchors = Array.from(document.querySelectorAll<HTMLAnchorElement>("li.b_algo h2 a, h2 a"));
        return anchors.map((anchor) => {
          const container = anchor.closest("li.b_algo") || anchor.closest("li") || anchor.parentElement;
          const snippet =
            container?.querySelector(".b_caption p")?.textContent ||
            container?.querySelector("p")?.textContent ||
            "";
          return {
            title: anchor.textContent ?? "",
            url: anchor.href,
            snippet,
          };
        });
      });

      allResults.push(
        ...results.map((result) => ({
          title: cleanText(result.title),
          url: decodeSearchRedirect(result.url),
          snippet: cleanText(result.snippet),
          searchQuery: query,
        }))
      );

      await sleep(600);
    }

    return allResults
      .filter((result) => result.url && !/bing\.com\/search|microsoft\.com/.test(result.url))
      .filter((result, index, arr) => arr.findIndex((item) => item.url === result.url) === index)
      .slice(0, MAX_RESULTS_PER_QUERY);
  } catch (error) {
    console.warn(`Bing search failed for "${query}": ${(error as Error).message}`);
    return [];
  }
}

function decodeDuckDuckGoRedirect(url: string): string {
  try {
    const parsed = new URL(url);
    const uddg = parsed.searchParams.get("uddg");
    return normalizeUrl(uddg ? decodeURIComponent(uddg) : url);
  } catch {
    return normalizeUrl(url);
  }
}

function decodeBingRedirect(url: string): string {
  try {
    const parsed = new URL(url);
    const encoded = parsed.searchParams.get("u");
    if (!encoded) {
      return normalizeUrl(url);
    }

    const trimmed = encoded.startsWith("a1") ? encoded.slice(2) : encoded;
    const decoded = Buffer.from(trimmed, "base64").toString("utf8");
    return normalizeUrl(decoded || url);
  } catch {
    return normalizeUrl(url);
  }
}

function decodeSearchRedirect(url: string): string {
  const decodedDuck = decodeDuckDuckGoRedirect(url);
  if (!/bing\.com\/ck\/a/i.test(decodedDuck)) {
    return decodedDuck;
  }

  return decodeBingRedirect(decodedDuck);
}

async function extractPageText(page: Page): Promise<{ title: string; text: string }> {
  return page.evaluate(() => {
    const removableSelectors = ["script", "style", "noscript", "svg", "nav", "footer", "header"];
    for (const selector of removableSelectors) {
      document.querySelectorAll(selector).forEach((node) => node.remove());
    }

    const main =
      document.querySelector("main") ||
      document.querySelector("article") ||
      document.querySelector("[role='main']") ||
      document.body;

    return {
      title: document.title || "",
      text: main?.textContent || document.body?.innerText || "",
    };
  });
}

function extractCandidateFromText(
  source: SearchResult,
  pageTitle: string,
  pageText: string,
  finalUrl: string
): CandidateExtraction {
  const combined = cleanText(`${source.title}. ${source.snippet}. ${pageTitle}. ${pageText}`);
  const description = compactDescription(pageText || source.snippet);
  const { score, signals } = scoreCandidateIntent(combined);
  const phones = extractPhones(combined);
  const whatsapp = extractWhatsapp(combined);
  const hasActionableContact = phones.length > 0 || whatsapp.length > 0;

  if (score < 2) {
    return { candidate: null, reasonSkipped: "Missing candidate-seeking-work intent" };
  }

  if (!description && !hasActionableContact) {
    return { candidate: null, reasonSkipped: "No useful description or actionable contact method" };
  }

  if (score < 0 && !hasActionableContact) {
    return { candidate: null, reasonSkipped: "Looks more like an employer job posting than a candidate listing" };
  }

  const candidate: DriverCandidate = {
    candidateNameOrAlias: extractCandidateNameOrAlias(source.title || pageTitle, combined),
    driverTypeOrLicenseClass: extractLicenseClasses(combined),
    currentLocationOrRegion: extractLocation(combined),
    availabilityStatus: extractAvailability(combined),
    contactMethods: {
      phones,
      whatsapp,
    },
    description,
    sourceUrl: finalUrl,
    sourceTitle: cleanText(pageTitle || source.title),
    searchQuery: source.searchQuery,
    matchedSignals: signals,
    scrapedAt: new Date().toISOString(),
  };

  return { candidate };
}

async function scrapeCandidatePage(browser: Browser, result: SearchResult): Promise<CandidateExtraction> {
  const page = await newPage(browser);
  const targetUrl = decodeSearchRedirect(result.url);

  if (isLikelySearchOrCategoryPage(targetUrl)) {
    return { candidate: null, reasonSkipped: "Search/category page, not an individual candidate listing" };
  }

  try {
    await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
    if (await isBlocked(page)) {
      return { candidate: null, reasonSkipped: "Blocked or CAPTCHA page" };
    }

    await sleep(500);
    const { title, text } = await extractPageText(page);
    return extractCandidateFromText(result, title, text, page.url());
  } catch (error) {
    return { candidate: null, reasonSkipped: `Page scrape failed: ${(error as Error).message}` };
  } finally {
    await page.close();
  }
}

function dedupeCandidates(candidates: DriverCandidate[]): DriverCandidate[] {
  const byKey = new Map<string, DriverCandidate>();

  for (const candidate of candidates) {
    const contactKey = [...candidate.contactMethods.phones, ...candidate.contactMethods.whatsapp].join("|");
    const key = contactKey || `${candidate.sourceUrl}|${candidate.candidateNameOrAlias}`.toLowerCase();
    const existing = byKey.get(key);

    if (!existing || candidate.description.length > existing.description.length) {
      byKey.set(key, candidate);
    }
  }

  return [...byKey.values()];
}

async function saveResults(candidates: DriverCandidate[]): Promise<void> {
  await fs.writeFile(OUTPUT_FILE, `${JSON.stringify(candidates, null, 2)}\n`, "utf8");
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  const browser = await puppeteer.launch({
    headless: true,
    args: [
      "--disable-blink-features=AutomationControlled",
      "--no-sandbox",
      "--disable-setuid-sandbox",
    ],
  });

  const allSearchResults: SearchResult[] = [];
  const candidates: DriverCandidate[] = [];

  try {
    const searchPage = await newPage(browser);
    try {
      for (const query of SEARCH_QUERIES) {
        await sleep(randomDelayMs());
        let results = await searchDuckDuckGo(searchPage, query);
        if (results.length === 0) {
          results = await searchBing(searchPage, query);
        }
        allSearchResults.push(...results);
        console.log(`Search "${query}": ${results.length} result URLs`);
      }
    } finally {
      await searchPage.close();
    }

    const uniqueResults = unique(
      allSearchResults.map((result) => ({
        ...result,
        url: decodeSearchRedirect(result.url),
      }))
    ).filter((result, index, arr) => arr.findIndex((item) => item.url === result.url) === index);

    console.log(`Candidate pages queued: ${Math.min(uniqueResults.length, MAX_CANDIDATE_PAGES)}`);

    for (const result of uniqueResults.slice(0, MAX_CANDIDATE_PAGES)) {
      await sleep(randomDelayMs());
      const extraction = await scrapeCandidatePage(browser, result);

      if (extraction.candidate) {
        candidates.push(extraction.candidate);
        console.log(`Kept: ${extraction.candidate.candidateNameOrAlias} | ${extraction.candidate.sourceUrl}`);
      } else {
        console.log(`Skipped: ${result.url} (${extraction.reasonSkipped})`);
      }
    }
  } finally {
    await browser.close();
  }

  const finalCandidates = dedupeCandidates(candidates);
  await saveResults(finalCandidates);

  const durationSeconds = Math.round((Date.now() - startedAt) / 100) / 10;
  console.log("Done.");
  console.log(`Candidates saved: ${finalCandidates.length}`);
  console.log(`Output file: ${OUTPUT_FILE}`);
  console.log(`Runtime: ${durationSeconds}s`);
}

main().catch(async (error) => {
  console.error(`Fatal error: ${(error as Error).message}`);
  process.exitCode = 1;
  await saveResults([]);
});
