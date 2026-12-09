import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import * as cheerio from 'cheerio';
import { request } from './lib/http.mjs';
import { loadJson, saveJson } from './lib/state.mjs';
import { articleSlug, normalizeSpace, vttSpeechText } from './lib/text.mjs';

const MIN_PARAGRAPH = 30;
const MAX_PARAGRAPH = 1600;
const PARAGRAPH_TARGET = 700;
const NOISE =
  /(Hulp bij lezen|Facebook|Whatsapp|LinkedIn|NextDoor|Lees ook|Meer nieuws|Volg AT5|Cookie|Nieuwsbrief|Advertentie|Deel artikel|Download de AT5|nog geen AT5|op de hoogte blijven|Stuur ons jouw nieuws)/i;
const DATE_LINE =
  /^\d{1,2}\s+(januari|februari|maart|april|mei|juni|juli|augustus|september|oktober|november|december)\s+\d{4}/i;

function cleanText(value) {
  return normalizeSpace(value)
    .replace(/^Deel artikel:?/i, '')
    .trim();
}

function acceptable(text) {
  if (!text || text.length < MIN_PARAGRAPH || text.length > MAX_PARAGRAPH) return false;
  if (NOISE.test(text) || DATE_LINE.test(text)) return false;
  if (/\bDoor:\s/i.test(text) && text.length < 220) return false;
  return true;
}

function collect($, selectors) {
  const seen = new Set();
  const paragraphs = [];
  for (const selector of selectors) {
    $(selector).each((_, element) => {
      const text = cleanText($(element).text());
      if (!acceptable(text) || seen.has(text)) return;
      seen.add(text);
      paragraphs.push(text);
    });
  }
  return paragraphs;
}

function extractNos($) {
  const primary = collect($, ['[class*="storyTellItem"] p']);
  return primary.length >= 2 ? primary : collect($, ['main p']);
}

function extractAt5($) {
  const primary = collect($, [
    '[class*="article-block_intro"] p',
    '[class*="article-block_text"] p',
  ]);
  return primary.length ? primary : collect($, ['article p']);
}

function splitParagraphs(text, maxChars = PARAGRAPH_TARGET) {
  const sentences = normalizeSpace(text).match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [];
  const paragraphs = [];
  let current = '';
  for (const raw of sentences) {
    const sentence = normalizeSpace(raw);
    if (!sentence) continue;
    if (current && current.length + sentence.length + 1 > maxChars) {
      paragraphs.push(current);
      current = sentence;
    } else {
      current = current ? `${current} ${sentence}` : sentence;
    }
  }
  if (current) paragraphs.push(current);
  return paragraphs;
}

export function articleCacheFile(cacheDir, item) {
  return path.join(cacheDir, 'articles', `${articleSlug(item.id)}.json`);
}

export function loadCachedArticle(cacheDir, item) {
  const cached = loadJson(articleCacheFile(cacheDir, item), null);
  if (!cached?.bodyHe?.length) return null;
  if (cached.url && item.url && cached.url !== item.url) return null;
  if (cached.sourceHash && item.hash && cached.sourceHash !== item.hash) return null;
  return cached;
}

export async function fetchArticleParagraphs(item, { cacheDir }) {
  if (item.source === 'npo') {
    if (!item.productId) return null;
    const file = path.join(cacheDir, 'subtitles', `${item.productId}.vtt`);
    if (!fs.existsSync(file)) return null;
    const text = vttSpeechText(fs.readFileSync(file, 'utf8'));
    return text ? splitParagraphs(text) : null;
  }

  if (!item.url) return null;
  const response = await request(item.url, { retries: 2, timeout: 25000 });
  const html = await response.text();
  const $ = cheerio.load(html);
  const paragraphs = item.source === 'at5' ? extractAt5($) : extractNos($);
  return paragraphs.length ? paragraphs : null;
}

function isRateLimit(error) {
  return /429|too many requests/i.test(error?.message || '');
}

async function translateWithRetry(translator, text, { log, retries = 3, baseDelayMs = 4000 } = {}) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await translator.translate(text);
    } catch (error) {
      lastError = error;
      if (attempt === retries || isRateLimit(error)) break;
      const wait = baseDelayMs * (attempt + 1);
      log?.('warn', `translation retry in ${wait}ms: ${error.message}`);
      await sleep(wait);
    }
  }
  throw lastError;
}

async function prepareArticle(item, { translator, cacheDir, log }) {
  const paragraphsNl = await fetchArticleParagraphs(item, { cacheDir });
  if (!paragraphsNl?.length) return null;

  const sourceText = paragraphsNl.join('\n\n');
  const translated = await translateWithRetry(translator, sourceText, { log });
  const bodyHe = splitParagraphs(translated);
  if (!bodyHe.length) return null;

  const article = {
    version: 1,
    id: item.id,
    url: item.url || '',
    source: item.source,
    sourceHash: item.hash || null,
    titleNl: item.titleNl || '',
    titleHe: item.titleHe || '',
    bodyNl: paragraphsNl,
    bodyHe,
    translatedAt: new Date().toISOString(),
  };
  saveJson(articleCacheFile(cacheDir, item), article);
  return article;
}

export async function prepareArticles({ items, translator, cacheDir, log, concurrency = 1 }) {
  const articles = new Map();
  const pending = [];
  for (const item of items) {
    const cached = loadCachedArticle(cacheDir, item);
    if (cached) {
      articles.set(item.id, cached);
    } else {
      pending.push(item);
    }
  }

  if (pending.length) {
    log('info', `preparing full articles for ${pending.length} items`);
  }

  const previousDelay = translator.delayMs;
  translator.delayMs = Math.max(previousDelay || 0, 700);

  let index = 0;
  let failures = 0;
  let stopped = false;
  const worker = async () => {
    while (!stopped && index < pending.length) {
      const item = pending[index];
      index += 1;
      try {
        const article = await prepareArticle(item, { translator, cacheDir, log });
        if (article) {
          failures = 0;
          articles.set(item.id, article);
          log('info', `article ready ${item.source} ${item.url || item.productId}`);
        } else {
          failures += 1;
          log('warn', `article unavailable ${item.source} ${item.url || item.productId}`);
        }
      } catch (error) {
        failures += 1;
        log('warn', `article failed ${item.url || item.id}: ${error.message}`);
        if (isRateLimit(error) && failures >= 3) {
          stopped = true;
          log('warn', 'translation providers are rate-limited; stopping article preparation for this run');
        }
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, worker));
  } finally {
    translator.delayMs = previousDelay;
  }
  return articles;
}

export function pruneArticleCache(cacheDir, cutoffMs) {
  const dir = path.join(cacheDir, 'articles');
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    try {
      if (fs.statSync(file).mtimeMs < cutoffMs) fs.rmSync(file, { force: true });
    } catch {
      /* ignore */
    }
  }
}
