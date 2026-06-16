import fs from "node:fs/promises";
import path from "node:path";
import puppeteer, { type HTTPRequest, type Page } from "puppeteer";

interface JobLead {
  companyName: string;
  jobTitle: string;
  location: string;
  datePosted: string;
  sourceUrl: string;
}

type RawJobLead = Partial<JobLead>;

type PageResult = {
  pageNumber: number;
  found: number;
  kept: number;
  leads: JobLead[];
  blocked: boolean;
};

const BASE_URL = "https://de.indeed.com/jobs?q=Pflegefachkraft&fromage=7";
const INDEED_ORIGIN = "https://de.indeed.com";
const MAX_PAGES = 5;
const FALLBACK_DATE_POSTED = "Innerhalb der letzten 7 Tage";
const OUTPUT_FILE = path.resolve(process.cwd(), "german_healthcare_leads.json");
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";

const BLOCK_TEXT_PATTERNS = [
  "verify you are human",
  "captcha",
  "unusual traffic",
  "security check",
  "additional verification",
  "are you a human",
  "blocked",
];

const NO_RESULTS_PATTERNS = [
  "keine jobs gefunden",
  "keine stellen gefunden",
  "did not match any jobs",
  "no results",
];

const BLOCKED_RESOURCE_TYPES = new Set(["image", "stylesheet", "font", "media"]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomDelayMs(minMs = 2_000, maxMs = 4_000): number {
  return Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
}

function buildPageUrl(pageIndex: number): string {
  const url = new URL(BASE_URL);

  // Indeed paginates search results with start=0,10,20... for page 1,2,3...
  const offset = pageIndex * 10;
  if (offset > 0) {
    url.searchParams.set("start", String(offset));
  }

  return url.toString();
}

function cleanText(value: string | null | undefined): string {
  if (!value) {
    return "";
  }

  return value
    .replace(/<[^>]*>/g, " ")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\b\d(?:[.,]\d)?\s*(?:von\s*)?5\b/gi, " ")
    .replace(/\b[0-5][.,][0-9]\b/g, " ")
    .replace(
      /\b(Anzeige|EmployerAktiv|Arbeitgeber aktiv|Dringend gesucht|Neu|Mehr Informationen)\b/gi,
      " "
    )
    .replace(/\s+/g, " ")
    .trim();
}

function cleanDatePosted(value: string | null | undefined): string {
  const cleaned = cleanText(value);
  if (cleaned) {
    return cleaned;
  }

  // Indeed often shows a compact "Neu" badge instead of a full relative date.
  // Keep that only for datePosted; it is stripped from normal text fields.
  return value?.trim().toLowerCase() === "neu" ? "Neu" : FALLBACK_DATE_POSTED;
}

function cleanLead(raw: RawJobLead): JobLead | null {
  const companyName = cleanText(raw.companyName);
  const jobTitle = cleanText(raw.jobTitle);
  const location = cleanText(raw.location);
  const datePosted = cleanDatePosted(raw.datePosted);
  const sourceUrl = cleanText(raw.sourceUrl);

  if (!companyName || !sourceUrl) {
    return null;
  }

  return {
    companyName,
    jobTitle,
    location,
    datePosted,
    sourceUrl,
  };
}

function dedupeBySourceUrl(leads: JobLead[]): JobLead[] {
  const seen = new Set<string>();
  const deduped: JobLead[] = [];

  for (const lead of leads) {
    if (seen.has(lead.sourceUrl)) {
      continue;
    }

    seen.add(lead.sourceUrl);
    deduped.push(lead);
  }

  return deduped;
}

async function configurePage(page: Page): Promise<void> {
  await page.setUserAgent(USER_AGENT);
  await page.setViewport({ width: 1366, height: 768, deviceScaleFactor: 1 });
  await page.setRequestInterception(true);

  page.on("request", (request: HTTPRequest) => {
    if (BLOCKED_RESOURCE_TYPES.has(request.resourceType())) {
      void request.abort();
      return;
    }

    void request.continue();
  });
}

async function isBlockedOrCaptcha(page: Page): Promise<boolean> {
  try {
    const currentUrl = page.url().toLowerCase();
    const pageText = (await page.evaluate(() => document.body?.innerText ?? "")).toLowerCase();

    const redirectedAwayFromIndeedJobs =
      !currentUrl.startsWith("https://de.indeed.com/jobs") &&
      !currentUrl.includes("de.indeed.com/viewjob") &&
      !currentUrl.includes("de.indeed.com/rc/clk");

    return redirectedAwayFromIndeedJobs || BLOCK_TEXT_PATTERNS.some((pattern) => pageText.includes(pattern));
  } catch (error) {
    console.warn(`Could not check block/CAPTCHA state: ${(error as Error).message}`);
    return false;
  }
}

async function hasNoResults(page: Page): Promise<boolean> {
  try {
    const pageText = (await page.evaluate(() => document.body?.innerText ?? "")).toLowerCase();
    return NO_RESULTS_PATTERNS.some((pattern) => pageText.includes(pattern));
  } catch (error) {
    console.warn(`Could not check no-results state: ${(error as Error).message}`);
    return false;
  }
}

async function extractRawLeads(page: Page): Promise<RawJobLead[]> {
  // These selectors are based on Indeed's current German search cards. They are grouped
  // here so a future maintainer can update them in one place if Indeed changes markup.
  // The extraction runs as a plain browser-side string because some TypeScript runners
  // add Node-only helpers to evaluated functions, which break inside Chromium pages.
  const extracted = await page.evaluate(`(() => {
    const cards = Array.from(document.querySelectorAll("div.job_seen_beacon, .jobsearch-ResultsList [data-jk], a.tapItem"));
    const origin = "https://de.indeed.com";

    const textFrom = (root, selectors) => {
      for (const selector of selectors) {
        const element = root.querySelector(selector);
        const text = element && element.textContent ? element.textContent.trim() : "";
        if (text) {
          return text;
        }
      }

      return "";
    };

    const attrFrom = (root, selectors, attr) => {
      for (const selector of selectors) {
        const element = root.querySelector(selector);
        const text = element ? element.getAttribute(attr) || "" : "";
        if (text.trim()) {
          return text.trim();
        }
      }

      return "";
    };

    const dateFromText = (root) => {
      const dateLikeElements = Array.from(root.querySelectorAll("*"))
        .map((element) => (element.textContent || "").trim())
        .filter((text) => text.length > 0 && text.length <= 80);
      const exactBadge = dateLikeElements.find((text) => /^(?:Gerade eben|Heute|Neu)$/i.test(text));
      if (exactBadge) {
        return exactBadge;
      }

      const spacedText = dateLikeElements.join(" ");
      const match = spacedText.match(/\\b(?:vor\\s+\\d+\\s+(?:Stunde|Stunden|Tag|Tagen)|\\d+\\s+(?:Stunde|Stunden|Tag|Tagen)\\s+alt)\\b/i);
      return match ? match[0] : "";
    };

    const hrefFrom = (root) => {
      const link = root.matches("a")
        ? root
        : root.querySelector("h2 a[href], a[href*='/viewjob'], a[href*='/rc/clk']");
      const href = link ? link.getAttribute("href") || "" : "";

      if (!href) {
        return "";
      }

      try {
        return new URL(href, origin).toString();
      } catch {
        return "";
      }
    };

    return cards.map((card) => {
      const jobTitle =
        attrFrom(card, ["span[id^='jobTitle-']", ".jcs-JobTitle span", ".jcs-JobTitle"], "title") ||
        textFrom(card, [
          ".jcs-JobTitle span",
          ".jcs-JobTitle",
          "h3.jobTitle a",
          "h3 a",
          "h3.jobTitle",
          "h3",
          "h2.jobTitle a",
          "h2 a",
          "h2.jobTitle",
          "h2",
        ]);
      const datePosted =
        textFrom(card, [
          "[data-testid='myJobsStateDate']",
          "[data-testid='text-date']",
          "[data-testid='date']",
          ".date",
          ".jobsearch-SerpJobCard-date",
          ".result-footer span",
        ]) || dateFromText(card);

      return {
      companyName: textFrom(card, ["[data-testid='company-name']", ".companyName"]),
      jobTitle,
      location: textFrom(card, ["[data-testid='text-location']", ".companyLocation"]),
      datePosted,
      sourceUrl: hrefFrom(card),
      };
    });
  })()`);

  return extracted as RawJobLead[];
}
async function scrapePage(page: Page, pageIndex: number): Promise<PageResult> {
  const pageNumber = pageIndex + 1;
  const url = buildPageUrl(pageIndex);

  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });
  } catch (error) {
    console.warn(`Page ${pageNumber}: navigation failed: ${(error as Error).message}`);
    return { pageNumber, found: 0, kept: 0, leads: [], blocked: false };
  }

  if (await isBlockedOrCaptcha(page)) {
    console.warn(
      `Page ${pageNumber}: Indeed showed a CAPTCHA/block page. Stopping cleanly; re-run later.`
    );
    return { pageNumber, found: 0, kept: 0, leads: [], blocked: true };
  }

  if (await hasNoResults(page)) {
    console.warn(`Page ${pageNumber}: no results message detected. Stopping pagination.`);
    return { pageNumber, found: 0, kept: 0, leads: [], blocked: true };
  }

  let rawLeads: RawJobLead[] = [];
  try {
    rawLeads = await extractRawLeads(page);
  } catch (error) {
    console.warn(`Page ${pageNumber}: extraction failed: ${(error as Error).message}`);
    return { pageNumber, found: 0, kept: 0, leads: [], blocked: false };
  }

  if (rawLeads.length === 0) {
    console.warn(`Page ${pageNumber}: warning - selectors returned zero job cards.`);
  }

  const cleanedLeads = rawLeads.map(cleanLead).filter((lead): lead is JobLead => lead !== null);

  return {
    pageNumber,
    found: rawLeads.length,
    kept: cleanedLeads.length,
    leads: cleanedLeads,
    blocked: false,
  };
}

async function saveLeads(leads: JobLead[]): Promise<void> {
  await fs.writeFile(OUTPUT_FILE, `${JSON.stringify(leads, null, 2)}\n`, "utf8");
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  const allLeads: JobLead[] = [];

  const browser = await puppeteer.launch({
    headless: true,
    args: [
      "--disable-blink-features=AutomationControlled",
      "--no-sandbox",
      "--disable-setuid-sandbox",
    ],
  });

  try {
    const page = await browser.newPage();
    await configurePage(page);

    for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex += 1) {
      if (pageIndex > 0) {
        const delayMs = randomDelayMs();
        console.log(`Waiting ${Math.round(delayMs / 100) / 10}s before next page...`);
        await sleep(delayMs);
      }

      const result = await scrapePage(page, pageIndex);
      allLeads.push(...result.leads);
      const runningTotal = dedupeBySourceUrl(allLeads).length;

      console.log(
        `Page ${result.pageNumber}: found ${result.found}, kept ${result.kept}, running total ${runningTotal}`
      );

      if (result.blocked) {
        break;
      }
    }
  } finally {
    await browser.close();
  }

  const finalLeads = dedupeBySourceUrl(allLeads);
  await saveLeads(finalLeads);

  const durationSeconds = Math.round((Date.now() - startedAt) / 100) / 10;
  console.log("Done.");
  console.log(`Total leads saved: ${finalLeads.length}`);
  console.log(`Output file: ${OUTPUT_FILE}`);
  console.log(`Runtime: ${durationSeconds}s`);
}

main().catch(async (error) => {
  console.error(`Fatal startup error: ${(error as Error).message}`);
  process.exitCode = 1;
});
