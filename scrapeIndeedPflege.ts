import fs from "node:fs/promises";
import path from "node:path";
import puppeteer, { type Browser, type HTTPRequest, type Page } from "puppeteer";

type SourceSite = "Indeed Germany" | "Federal Employment Agency";
type ContactSource = "job_card" | "job_detail" | "company_website" | "not_found";

interface SearchKeyword {
  german: string;
  english: string;
}

interface JobLead {
  sourceSite: SourceSite;
  searchKeyword: string;
  companyName: string;
  jobTitle: string;
  jobCategory: string;
  location: string;
  employmentType: string;
  datePosted: string;
  startDate: string;
  salary: string;
  phone: string;
  email: string;
  contactSource: ContactSource;
  companyWebsite: string;
  sourceUrl: string;
  qualityScore: number;
  qualityNotes: string;
}

type RawJobLead = Partial<JobLead> & {
  sourceSite: SourceSite;
  searchKeyword: string;
  sourceUrl: string;
  cardText?: string;
};

interface PageResult {
  pageNumber: number;
  found: number;
  kept: number;
  leads: JobLead[];
  blocked: boolean;
}

const INDEED_ORIGIN = "https://de.indeed.com";
const ARBEITSAGENTUR_ORIGIN = "https://www.arbeitsagentur.de";
const MAX_INDEED_PAGES_PER_KEYWORD = 2;
const MAX_ARBEITSAGENTUR_PAGES_PER_KEYWORD = 2;
const OUTPUT_JSON = path.resolve(process.cwd(), "german_healthcare_leads.json");
const OUTPUT_CSV = path.resolve(process.cwd(), "german_healthcare_leads.csv");
const OUTPUT_HTML = path.resolve(process.cwd(), "german_healthcare_leads.html");
const FALLBACK_DATE_POSTED = "Within the last 7 days";
const CHECK_WEBSITE = "Check website";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";

const SEARCH_KEYWORDS: SearchKeyword[] = [
  { german: "Pflegefachkraft", english: "Qualified Nurse" },
  { german: "Altenpfleger", english: "Geriatric Nurse" },
  { german: "Gesundheits- und Krankenpfleger", english: "Healthcare and Nursing Professional" },
  { german: "Krankenschwester", english: "Nurse" },
  { german: "Krankenpfleger", english: "Nurse" },
  { german: "Pflegefachmann", english: "Qualified Male Nurse" },
  { german: "Pflegefachfrau", english: "Qualified Female Nurse" },
];

const BLOCK_TEXT_PATTERNS = [
  "verify you are human",
  "captcha",
  "unusual traffic",
  "security check",
  "additional verification",
  "are you a human",
  "blocked",
  "sicherheitsfrage",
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

function randomDelayMs(minMs = 1_500, maxMs = 3_500): number {
  return Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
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
      /\b(Anzeige|EmployerAktiv|Arbeitgeber aktiv|Dringend gesucht|Neu|Mehr Informationen|Kennzeichnungen)\b/gi,
      " "
    )
    .replace(/\s+/g, " ")
    .trim();
}

function translateToEnglish(value: string | null | undefined): string {
  const cleaned = cleanText(value);
  if (!cleaned) {
    return "";
  }

  return cleaned
    .replace(/\bHeute veröffentlicht\b/gi, "Published today")
    .replace(/\bGestern veröffentlicht\b/gi, "Published yesterday")
    .replace(/\bVor (\d+) Tagen veröffentlicht\b/gi, "Published $1 days ago")
    .replace(/\bVor einem Tag veröffentlicht\b/gi, "Published 1 day ago")
    .replace(/\bInnerhalb der letzten 7 Tage\b/gi, FALLBACK_DATE_POSTED)
    .replace(/\bDeutschland\b/gi, "Germany")
    .replace(/\bVerschiedene Arbeitsorte\b/gi, "Multiple work locations")
    .replace(/\bab sofort\b/gi, "immediately")
    .replace(/\bVollzeit\b/gi, "Full-time")
    .replace(/\bTeilzeit\b/gi, "Part-time")
    .replace(/\bUnbefristet\b/gi, "Permanent")
    .replace(/\bBefristet\b/gi, "Fixed-term")
    .replace(/\bSchicht\/Nacht\/Wochenende\b/gi, "Shift/night/weekend")
    .replace(/\bPflegefachkraft\b/gi, "Qualified nurse")
    .replace(/\bPflegefachkräfte\b/gi, "Qualified nurses")
    .replace(/\bPflegefachmann\/-frau\b/gi, "Qualified nurse")
    .replace(/\bPflegefachmann\b/gi, "Qualified male nurse")
    .replace(/\bPflegefachfrau\b/gi, "Qualified female nurse")
    .replace(/\bAltenpfleger\/in\b/gi, "Geriatric nurse")
    .replace(/\bAltenpflegehelfer\/in\b/gi, "Geriatric care assistant")
    .replace(/\bAltenpfleger\b/gi, "Geriatric nurse")
    .replace(/\bGesundheits- und Krankenpfleger\/in\b/gi, "Healthcare and nursing professional")
    .replace(/\bGesundheits- und Krankenpfleger\b/gi, "Healthcare and nursing professional")
    .replace(/\bKrankenschwester\b/gi, "Nurse")
    .replace(/\bKrankenpfleger\b/gi, "Nurse")
    .replace(/\bWohnbereichsleitung\b/gi, "Residential care unit manager")
    .replace(/\bStationsleitung\b/gi, "Ward manager")
    .replace(/\bZentrale Notaufnahme\b/gi, "Emergency department")
    .replace(/\bAkutgeriatrie\b/gi, "Acute geriatrics")
    .replace(/\bm\/w\/d\b/gi, "m/f/d")
    .replace(/\bw\/m\/d\b/gi, "f/m/d")
    .replace(/\bwm,w,d\b/gi, "m/f/d")
    .replace(/\bHealthcare and nursing professional\/in\b/gi, "Healthcare and nursing professional")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeDatePosted(value: string | null | undefined): string {
  const translated = translateToEnglish(value);
  return translated || FALLBACK_DATE_POSTED;
}

function extractFirstEmail(text: string | undefined): string {
  const match = text?.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
  return match?.[0] ?? CHECK_WEBSITE;
}

function extractFirstPhone(text: string | undefined): string {
  if (!text) {
    return CHECK_WEBSITE;
  }

  const phoneRegex = /(?:\+49|0)[1-9][0-9]{1,4}(?:[.\s/-]?[0-9]){5,12}/g;
  const lines = text.split(/\r?\n/);

  for (const line of lines) {
    if (!/telefon|tel\.?|mobil|phone|kontakt/.test(line.toLowerCase())) {
      continue;
    }

    for (const match of line.matchAll(phoneRegex)) {
      const candidate = match[0].replace(/\s+/g, " ").trim();
      const digits = candidate.replace(/\D/g, "");
      if (digits.length >= 8 && digits.length <= 15) {
        return candidate;
      }
    }
  }

  for (const match of text.matchAll(phoneRegex)) {
    const candidate = match[0].replace(/\s+/g, " ").trim();
    const digits = candidate.replace(/\D/g, "");
    if (candidate.startsWith("+49") && digits.length >= 10 && digits.length <= 15) {
      return candidate;
    }
  }

  return CHECK_WEBSITE;
}

function buildIndeedUrl(keyword: SearchKeyword, pageIndex: number): string {
  const url = new URL(`${INDEED_ORIGIN}/jobs`);
  url.searchParams.set("q", keyword.german);
  url.searchParams.set("fromage", "7");
  if (pageIndex > 0) {
    url.searchParams.set("start", String(pageIndex * 10));
  }
  return url.toString();
}

function buildArbeitsagenturUrl(keyword: SearchKeyword, pageIndex: number): string {
  const url = new URL(`${ARBEITSAGENTUR_ORIGIN}/jobsuche/suche`);
  url.searchParams.set("angebotsart", "1");
  url.searchParams.set("was", keyword.german);
  url.searchParams.set("veroeffentlichtseit", "7");
  if (pageIndex > 0) {
    url.searchParams.set("seite", String(pageIndex + 1));
  }
  return url.toString();
}

function dedupeKey(lead: JobLead): string {
  try {
    const url = new URL(lead.sourceUrl);
    const jk = url.searchParams.get("jk");
    if (jk) {
      return `indeed:${jk}`;
    }
    const detailId = url.pathname.match(/jobdetail\/([^/?#]+)/)?.[1];
    if (detailId) {
      return `arbeitsagentur:${detailId}`;
    }
  } catch {
    // Fall through to content key.
  }

  return `${lead.sourceSite}|${lead.companyName}|${lead.jobTitle}|${lead.location}`.toLowerCase();
}

function dedupeLeads(leads: JobLead[]): JobLead[] {
  const byKey = new Map<string, JobLead>();

  for (const lead of leads) {
    const key = dedupeKey(lead);
    const existing = byKey.get(key);
    if (!existing || lead.qualityScore > existing.qualityScore) {
      byKey.set(key, lead);
    }
  }

  return [...byKey.values()].sort((a, b) => b.qualityScore - a.qualityScore);
}

function scoreLead(lead: Omit<JobLead, "qualityScore" | "qualityNotes">): Pick<JobLead, "qualityScore" | "qualityNotes"> {
  let score = 0;
  const notes: string[] = [];

  if (lead.companyName) score += 20;
  if (lead.jobTitle) score += 20;
  if (lead.location && lead.location !== "Germany") score += 15;
  if (lead.datePosted) score += 10;
  if (lead.employmentType) score += 10;
  if (lead.salary) score += 5;
  if (lead.companyWebsite) score += 10;
  if (lead.email !== CHECK_WEBSITE) score += 5;
  if (lead.phone !== CHECK_WEBSITE) score += 5;

  if (!lead.companyWebsite) notes.push("No company website found");
  if (lead.email === CHECK_WEBSITE && lead.phone === CHECK_WEBSITE) notes.push("Contact details require website check");
  if (lead.sourceSite === "Federal Employment Agency") notes.push("Government job board source");
  if (lead.sourceSite === "Indeed Germany") notes.push("Indeed source may block pagination");

  return {
    qualityScore: score,
    qualityNotes: notes.join("; "),
  };
}

function cleanCompanyWebsite(value: string | null | undefined): string {
  const website = cleanText(value);
  if (!website) {
    return "";
  }

  try {
    const url = new URL(website);
    if (url.hostname.endsWith("arbeitsagentur.de")) {
      return "";
    }
  } catch {
    return "";
  }

  return website;
}

function cleanLead(raw: RawJobLead): JobLead | null {
  const companyName = cleanText(raw.companyName);
  const sourceUrl = cleanText(raw.sourceUrl);
  if (!companyName || !sourceUrl) {
    return null;
  }

  const cardText = raw.cardText ?? "";
  const base = {
    sourceSite: raw.sourceSite,
    searchKeyword: translateToEnglish(raw.searchKeyword),
    companyName,
    jobTitle: translateToEnglish(raw.jobTitle),
    jobCategory: translateToEnglish(raw.jobCategory || raw.searchKeyword),
    location: translateToEnglish(raw.location) || "Germany",
    employmentType: translateToEnglish(raw.employmentType),
    datePosted: normalizeDatePosted(raw.datePosted),
    startDate: translateToEnglish(raw.startDate),
    salary: translateToEnglish(raw.salary),
    phone: extractFirstPhone(`${raw.phone ?? ""}\n${cardText}`),
    email: cleanText(raw.email) || extractFirstEmail(cardText),
    contactSource: raw.contactSource ?? "not_found",
    companyWebsite: cleanCompanyWebsite(raw.companyWebsite),
    sourceUrl,
  } satisfies Omit<JobLead, "qualityScore" | "qualityNotes">;

  return {
    ...base,
    ...scoreLead(base),
  };
}

async function configurePage(page: Page): Promise<void> {
  await page.setUserAgent(USER_AGENT);
  await page.setExtraHTTPHeaders({ "Accept-Language": "en-US,en;q=0.9,de;q=0.7" });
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

async function openConfiguredPage(browser: Browser): Promise<Page> {
  const page = await browser.newPage();
  await configurePage(page);
  return page;
}

async function isBlockedOrCaptcha(page: Page): Promise<boolean> {
  try {
    const pageText = (await page.evaluate(() => document.body?.innerText ?? "")).toLowerCase();
    return BLOCK_TEXT_PATTERNS.some((pattern) => pageText.includes(pattern));
  } catch {
    return false;
  }
}

async function hasNoResults(page: Page): Promise<boolean> {
  try {
    const pageText = (await page.evaluate(() => document.body?.innerText ?? "")).toLowerCase();
    return NO_RESULTS_PATTERNS.some((pattern) => pageText.includes(pattern));
  } catch {
    return false;
  }
}

async function extractIndeedRawLeads(page: Page, keyword: SearchKeyword): Promise<RawJobLead[]> {
  const extracted = await page.evaluate(`(() => {
    const cards = Array.from(document.querySelectorAll("div.job_seen_beacon, .jobsearch-ResultsList [data-jk], a.tapItem"));
    const origin = "https://de.indeed.com";
    const textFrom = (root, selectors) => {
      for (const selector of selectors) {
        const element = root.querySelector(selector);
        const text = element && element.textContent ? element.textContent.trim() : "";
        if (text) return text;
      }
      return "";
    };
    const attrFrom = (root, selectors, attr) => {
      for (const selector of selectors) {
        const element = root.querySelector(selector);
        const text = element ? element.getAttribute(attr) || "" : "";
        if (text.trim()) return text.trim();
      }
      return "";
    };
    const hrefFrom = (root) => {
      const link = root.matches("a")
        ? root
        : root.querySelector("h3 a[href], h2 a[href], a[href*='/viewjob'], a[href*='/rc/clk']");
      const href = link ? link.getAttribute("href") || "" : "";
      try { return href ? new URL(href, origin).toString() : ""; } catch { return ""; }
    };
    const contactFrom = (text) => ({
      phone: (text.match(/(?:\\+49|0)[1-9][0-9]{1,4}[.\\s/-]?[0-9]{3,10}/) || [""])[0],
      email: (text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}/) || [""])[0],
    });

    return cards.map((card) => {
      const cardText = card.textContent || "";
      const contact = contactFrom(cardText);
      return {
        sourceSite: "Indeed Germany",
        companyName: textFrom(card, ["[data-testid='company-name']", ".companyName"]),
        jobTitle:
          attrFrom(card, ["span[id^='jobTitle-']", ".jcs-JobTitle span", ".jcs-JobTitle"], "title") ||
          textFrom(card, [".jcs-JobTitle span", ".jcs-JobTitle", "h3.jobTitle a", "h3 a", "h3", "h2.jobTitle a", "h2 a", "h2"]),
        location: textFrom(card, ["[data-testid='text-location']", ".companyLocation"]),
        datePosted: textFrom(card, ["[data-testid='myJobsStateDate']", "[data-testid='text-date']", ".date", ".result-footer span"]),
        phone: contact.phone,
        email: contact.email,
        contactSource: contact.phone || contact.email ? "job_card" : "not_found",
        sourceUrl: hrefFrom(card),
        cardText,
      };
    });
  })()`);

  return (extracted as RawJobLead[]).map((lead) => ({
    ...lead,
    searchKeyword: keyword.german,
  }));
}

function valueAfterLabel(text: string, label: string): string {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = text.match(new RegExp(`${escaped}:?\\s*([^\\n]+)`, "i"));
  return match?.[1]?.trim() ?? "";
}

async function extractArbeitsagenturRawLeads(page: Page, keyword: SearchKeyword): Promise<RawJobLead[]> {
  const extracted = await page.evaluate(`(() => {
    const origin = "https://www.arbeitsagentur.de";
    const items = Array.from(document.querySelectorAll("li.listeneintrag"));
    const getLine = (text, label) => {
      const pattern = new RegExp(label + ":\\\\s*([^\\\\n]+)", "i");
      return (text.match(pattern) || ["", ""])[1].trim();
    };
    const contactFrom = (text) => ({
      phone: (text.match(/(?:\\+49|0)[1-9][0-9]{1,4}[.\\s/-]?[0-9]{3,10}/) || [""])[0],
      email: (text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}/) || [""])[0],
    });

    return items.map((item) => {
      const text = (item.innerText || item.textContent || "").trim();
      const link = item.querySelector("a[href*='/jobsuche/jobdetail/']");
      const href = link ? link.getAttribute("href") || "" : "";
      const firstLine = text.split("\\n").find((line) => /Ergebnis:/.test(line)) || "";
      const title = firstLine.replace(/^\\d+\\.\\s*Ergebnis:\\s*/i, "").trim() || (link ? link.textContent.trim() : "");
      const contact = contactFrom(text);
      return {
        sourceSite: "Federal Employment Agency",
        companyName: getLine(text, "Arbeitgeber"),
        jobTitle: title,
        location: getLine(text, "Arbeitsort"),
        employmentType: getLine(text, "Anstellungsart"),
        datePosted: getLine(text, "Veröffentlichungsdatum"),
        phone: contact.phone,
        email: contact.email,
        contactSource: contact.phone || contact.email ? "job_card" : "not_found",
        sourceUrl: href ? new URL(href, origin).toString() : "",
        cardText: text,
      };
    });
  })()`);

  return (extracted as RawJobLead[]).map((lead) => ({
    ...lead,
    searchKeyword: keyword.german,
  }));
}

async function enrichArbeitsagenturLead(browser: Browser, lead: RawJobLead): Promise<RawJobLead> {
  const page = await openConfiguredPage(browser);
  try {
    await page.goto(lead.sourceUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
    await sleep(800);
    const detail = await page.evaluate(`(() => {
      const text = document.body.innerText || "";
      const linkByText = (needle) => {
        const link = Array.from(document.querySelectorAll("a[href]")).find((a) => (a.textContent || "").trim().toLowerCase().includes(needle));
        return link ? link.href : "";
      };
      const after = (label) => {
        const match = text.match(new RegExp(label + "\\\\s*\\\\n([^\\\\n]+)", "i"));
        return match ? match[1].trim() : "";
      };
      const email = (text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}/) || [""])[0];
      const phone = (text.match(/(?:\\+49|0)[1-9][0-9]{1,4}[.\\s/-]?[0-9]{3,10}/) || [""])[0];
      return {
        jobCategory: after("Berufsbezeichnung"),
        startDate: after("Beginn"),
        companyWebsite: linkByText("homepage"),
        phone,
        email,
        text,
      };
    })()`);

    const detailData = detail as Partial<RawJobLead> & { text?: string };
    return {
      ...lead,
      jobCategory: detailData.jobCategory || lead.jobCategory,
      startDate: detailData.startDate || lead.startDate,
      companyWebsite: detailData.companyWebsite || lead.companyWebsite,
      phone: detailData.phone || lead.phone,
      email: detailData.email || lead.email,
      contactSource:
        detailData.phone || detailData.email
          ? "job_detail"
          : lead.contactSource ?? "not_found",
      cardText: `${lead.cardText ?? ""}\n${detailData.text ?? ""}`,
    };
  } catch (error) {
    console.warn(`Arbeitsagentur detail enrich failed: ${lead.sourceUrl} (${(error as Error).message})`);
    return lead;
  } finally {
    await page.close();
  }
}

async function scrapeListingPage(
  page: Page,
  url: string,
  pageNumber: number,
  extractor: () => Promise<RawJobLead[]>,
  sourceName: SourceSite
): Promise<PageResult> {
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });
  } catch (error) {
    console.warn(`${sourceName} page ${pageNumber}: navigation failed: ${(error as Error).message}`);
    return { pageNumber, found: 0, kept: 0, leads: [], blocked: false };
  }

  if (await isBlockedOrCaptcha(page)) {
    console.warn(`${sourceName} page ${pageNumber}: block/security page detected. Stopping this source cleanly.`);
    return { pageNumber, found: 0, kept: 0, leads: [], blocked: true };
  }

  if (await hasNoResults(page)) {
    console.warn(`${sourceName} page ${pageNumber}: no-results message detected.`);
    return { pageNumber, found: 0, kept: 0, leads: [], blocked: true };
  }

  let rawLeads: RawJobLead[] = [];
  try {
    rawLeads = await extractor();
  } catch (error) {
    console.warn(`${sourceName} page ${pageNumber}: extraction failed: ${(error as Error).message}`);
  }

  if (rawLeads.length === 0) {
    console.warn(`${sourceName} page ${pageNumber}: selectors returned zero job cards.`);
  }

  const leads = rawLeads.map(cleanLead).filter((lead): lead is JobLead => lead !== null);
  return { pageNumber, found: rawLeads.length, kept: leads.length, leads, blocked: false };
}

async function scrapeIndeed(browser: Browser): Promise<JobLead[]> {
  const page = await openConfiguredPage(browser);
  const allLeads: JobLead[] = [];

  try {
    for (const keyword of SEARCH_KEYWORDS) {
      for (let pageIndex = 0; pageIndex < MAX_INDEED_PAGES_PER_KEYWORD; pageIndex += 1) {
        if (pageIndex > 0) await sleep(randomDelayMs());
        const result = await scrapeListingPage(
          page,
          buildIndeedUrl(keyword, pageIndex),
          pageIndex + 1,
          () => extractIndeedRawLeads(page, keyword),
          "Indeed Germany"
        );
        allLeads.push(...result.leads);
        console.log(
          `Indeed | ${keyword.english} | page ${result.pageNumber}: found ${result.found}, kept ${result.kept}, running total ${dedupeLeads(allLeads).length}`
        );
        if (result.blocked) break;
      }
    }
  } finally {
    await page.close();
  }

  return allLeads;
}

async function scrapeArbeitsagentur(browser: Browser): Promise<JobLead[]> {
  const page = await openConfiguredPage(browser);
  const allLeads: JobLead[] = [];

  try {
    for (const keyword of SEARCH_KEYWORDS) {
      for (let pageIndex = 0; pageIndex < MAX_ARBEITSAGENTUR_PAGES_PER_KEYWORD; pageIndex += 1) {
        if (pageIndex > 0) await sleep(randomDelayMs());
        const rawResult = await scrapeListingPage(
          page,
          buildArbeitsagenturUrl(keyword, pageIndex),
          pageIndex + 1,
          () => extractArbeitsagenturRawLeads(page, keyword),
          "Federal Employment Agency"
        );

        const enriched: JobLead[] = [];
        for (const lead of rawResult.leads.slice(0, 8)) {
          const raw: RawJobLead = {
            ...lead,
            sourceSite: "Federal Employment Agency",
            searchKeyword: keyword.german,
          };
          await sleep(randomDelayMs(600, 1_200));
          const enrichedRaw = await enrichArbeitsagenturLead(browser, raw);
          const cleaned = cleanLead(enrichedRaw);
          if (cleaned) enriched.push(cleaned);
        }

        allLeads.push(...enriched, ...rawResult.leads.slice(8));
        console.log(
          `Arbeitsagentur | ${keyword.english} | page ${rawResult.pageNumber}: found ${rawResult.found}, kept ${rawResult.kept}, enriched ${enriched.length}, running total ${dedupeLeads(allLeads).length}`
        );
        if (rawResult.blocked) break;
      }
    }
  } finally {
    await page.close();
  }

  return allLeads;
}

function csvEscape(value: string | number): string {
  const text = String(value ?? "");
  return /[",\r\n;]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function htmlEscape(value: string | number): string {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => {
    const entities: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return entities[ch] ?? ch;
  });
}

async function saveOutputs(leads: JobLead[]): Promise<void> {
  await fs.writeFile(OUTPUT_JSON, `${JSON.stringify(leads, null, 2)}\n`, "utf8");

  const headers: (keyof JobLead)[] = [
    "qualityScore",
    "sourceSite",
    "searchKeyword",
    "companyName",
    "jobTitle",
    "jobCategory",
    "location",
    "employmentType",
    "datePosted",
    "startDate",
    "salary",
    "phone",
    "email",
    "contactSource",
    "companyWebsite",
    "sourceUrl",
    "qualityNotes",
  ];

  const csv = [
    headers.map(csvEscape).join(","),
    ...leads.map((lead) => headers.map((header) => csvEscape(lead[header])).join(",")),
  ].join("\r\n");
  await fs.writeFile(OUTPUT_CSV, `\uFEFF${csv}\r\n`, "utf8");

  const rows = leads
    .map(
      (lead) =>
        `<tr>${headers
          .map((header) => {
            const value = lead[header];
            if (header === "sourceUrl" || header === "companyWebsite") {
              return `<td><a href="${htmlEscape(value)}">${htmlEscape(value)}</a></td>`;
            }
            return `<td>${htmlEscape(value)}</td>`;
          })
          .join("")}</tr>`
    )
    .join("\n");
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>German Healthcare Staffing Leads</title>
<style>
body{font-family:Arial,sans-serif;margin:24px;color:#1f2937;background:#fff}
h1{font-size:22px;margin:0 0 6px}.meta{color:#6b7280;margin-bottom:18px}
table{border-collapse:collapse;width:100%;font-size:13px}th,td{border:1px solid #d1d5db;padding:8px;text-align:left;vertical-align:top}
th{background:#f3f4f6;font-weight:700;position:sticky;top:0}tr:nth-child(even){background:#fafafa}
a{color:#0b57d0;word-break:break-all}
</style>
</head>
<body>
<h1>German Healthcare Staffing Leads</h1>
<div class="meta">${leads.length} high-quality public job leads. Values are normalized to English where practical; company and place names remain proper nouns.</div>
<table>
<thead><tr>${headers.map((header) => `<th>${htmlEscape(header)}</th>`).join("")}</tr></thead>
<tbody>${rows}</tbody>
</table>
</body>
</html>`;
  await fs.writeFile(OUTPUT_HTML, html, "utf8");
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

  try {
    const indeedLeads = await scrapeIndeed(browser);
    const arbeitsagenturLeads = await scrapeArbeitsagentur(browser);
    const finalLeads = dedupeLeads([...indeedLeads, ...arbeitsagenturLeads]).filter(
      (lead) => lead.qualityScore >= 55
    );
    await saveOutputs(finalLeads);

    const durationSeconds = Math.round((Date.now() - startedAt) / 100) / 10;
    console.log("Done.");
    console.log(`Total leads saved: ${finalLeads.length}`);
    console.log(`Output JSON: ${OUTPUT_JSON}`);
    console.log(`Output CSV: ${OUTPUT_CSV}`);
    console.log(`Output HTML: ${OUTPUT_HTML}`);
    console.log(`Runtime: ${durationSeconds}s`);
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(`Fatal startup error: ${(error as Error).message}`);
  process.exitCode = 1;
});
