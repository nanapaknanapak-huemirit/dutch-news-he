import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { loadJson, saveJson } from './lib/state.mjs';
import { normalizeSpace, sha256, splitForTranslation } from './lib/text.mjs';

const execFileAsync = promisify(execFile);
const GOOGLE_ENDPOINT = 'https://translate.googleapis.com/translate_a/single';
const MYMEMORY_ENDPOINT = 'https://api.mymemory.translated.net/get';
const BING_TRANSLATOR_PAGE = 'https://www.bing.com/translator';
const BING_TRANSLATE_ENDPOINT = 'https://www.bing.com/ttranslatev3';
const BING_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
const BING_SESSION_TTL_MS = 45 * 60 * 1000;
const MYMEMORY_QUOTA_BACKOFF_MS = 30 * 60 * 1000;

export class Translator {
  constructor(options = {}) {
    this.cacheFile = options.cacheFile;
    this.delayMs = options.delayMs ?? 350;
    this.maxChars = options.maxChars ?? 1600;
    this.cache = loadJson(this.cacheFile, () => ({ version: 1, entries: {} }));
    if (!this.cache.entries) this.cache.entries = {};
    this.stats = { hits: 0, calls: 0, fallbacks: 0, errors: 0 };
    this.dirty = false;
    this.pending = 0;
    this.bingSession = null;
    this.bingSessionAt = 0;
    this.bingCookieJar = path.join(os.tmpdir(), `dutch-news-he-bing-${process.pid}.cookies`);
    this.myMemoryBlockedUntil = 0;
    this.googleBlockedUntil = 0;
  }

  async translate(value) {
    const text = normalizeSpace(value);
    if (!text) return '';
    const chunks = splitForTranslation(text, this.maxChars);
    const translated = [];
    for (const chunk of chunks) translated.push(await this.translateChunk(chunk));
    return normalizeSpace(translated.join(' '));
  }

  async translateChunk(chunk) {
    const key = sha256(`nl|iw|${chunk}`);
    const cached = this.cache.entries[key];
    if (cached?.he) {
      this.stats.hits += 1;
      return cached.he;
    }

    let he;
    if (Date.now() >= this.googleBlockedUntil) {
      try {
        he = await this.callGoogle(chunk);
      } catch {
        this.stats.fallbacks += 1;
      }
    }
    if (!he) he = await this.callFallbacks(chunk);

    this.cache.entries[key] = { he, at: new Date().toISOString() };
    this.dirty = true;
    this.stats.calls += 1;
    this.pending += 1;
    if (this.pending % 10 === 0) this.save();
    await sleep(this.delayMs);
    return he;
  }

  async callGoogle(text) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      const response = await fetch(GOOGLE_ENDPOINT, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'content-type': 'application/x-www-form-urlencoded;charset=UTF-8',
          'user-agent': 'Mozilla/5.0 DutchNewsHE/1.0',
        },
        body: new URLSearchParams({
          client: 'gtx',
          sl: 'nl',
          tl: 'iw',
          dt: 't',
          q: text,
        }),
      });
      if (!response.ok) {
        if (response.status === 429) this.googleBlockedUntil = Date.now() + 10 * 60 * 1000;
        throw new Error(`Google translate HTTP ${response.status}`);
      }
      const data = await response.json();
      const parts = Array.isArray(data?.[0]) ? data[0] : [];
      const translated = normalizeSpace(parts.map((part) => part?.[0] || '').join(''));
      if (!translated) throw new Error('Google translate returned no text');
      return translated;
    } finally {
      clearTimeout(timer);
    }
  }

  async callFallbacks(text) {
    let lastError;
    if (Date.now() >= this.myMemoryBlockedUntil) {
      try {
        return await this.callMyMemory(text);
      } catch (error) {
        lastError = error;
      }
    }
    try {
      return await this.callBing(text);
    } catch (error) {
      lastError = error;
    }
    throw lastError;
  }

  async callMyMemory(text) {
    const chunks = splitForTranslation(text, 420);
    const out = [];
    for (const chunk of chunks) {
      const url = `${MYMEMORY_ENDPOINT}?${new URLSearchParams({
        q: chunk,
        langpair: 'nl|he',
      })}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30000);
      try {
        const response = await fetch(url, {
          signal: controller.signal,
          headers: { 'user-agent': 'Mozilla/5.0 DutchNewsHE/1.0' },
        });
        if (!response.ok) {
          if (response.status === 429) this.myMemoryBlockedUntil = Date.now() + MYMEMORY_QUOTA_BACKOFF_MS;
          throw new Error(`MyMemory HTTP ${response.status}`);
        }
        const data = await response.json();
        const translated = normalizeSpace(data?.responseData?.translatedText || '');
        if (!translated || /MYMEMORY WARNING/i.test(translated)) {
          this.myMemoryBlockedUntil = Date.now() + MYMEMORY_QUOTA_BACKOFF_MS;
          throw new Error('MyMemory returned no usable text');
        }
        out.push(translated);
      } finally {
        clearTimeout(timer);
      }
      await sleep(this.delayMs);
    }
    return normalizeSpace(out.join(' '));
  }

  async ensureBingSession(force = false) {
    if (!force && this.bingSession && Date.now() - this.bingSessionAt < BING_SESSION_TTL_MS) {
      return this.bingSession;
    }
    const { stdout } = await execFileAsync(
      'curl',
      [
        '-sS',
        '-c',
        this.bingCookieJar,
        '-A',
        BING_USER_AGENT,
        '-H',
        'accept-language: en-US,en;q=0.9',
        BING_TRANSLATOR_PAGE,
      ],
      { maxBuffer: 20 * 1024 * 1024, timeout: 30000 },
    );
    const key = stdout.match(/params_AbusePreventionHelper\s*=\s*\[(\d+)/)?.[1];
    const token = stdout.match(/params_AbusePreventionHelper\s*=\s*\[\d+,\s*"([^"]+)/)?.[1];
    const ig = stdout.match(/IG:"([^"]+)/)?.[1];
    const iid = stdout.match(/data-iid="([^"]+)/)?.[1];
    if (!key || !token || !ig || !iid) throw new Error('Bing translate session unavailable');
    this.bingSession = { key, token, ig, iid };
    this.bingSessionAt = Date.now();
    return this.bingSession;
  }

  async callBing(text) {
    const chunks = splitForTranslation(text, 900);
    const out = [];
    for (let index = 0; index < chunks.length; index += 1) {
      out.push(await this.callBingChunk(chunks[index]));
      if (index < chunks.length - 1) await sleep(this.delayMs);
    }
    return normalizeSpace(out.join(' '));
  }

  async callBingChunk(text) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const session = await this.ensureBingSession(attempt > 0);
      const url = `${BING_TRANSLATE_ENDPOINT}?isVertical=1&&IG=${encodeURIComponent(session.ig)}&IID=${encodeURIComponent(session.iid)}`;
      const { stdout } = await execFileAsync(
        'curl',
        [
          '-sS',
          '-w',
          '\n%{http_code}',
          '-b',
          this.bingCookieJar,
          '-A',
          BING_USER_AGENT,
          '-H',
          'accept: */*',
          '-H',
          'accept-language: en-US,en;q=0.9',
          '-H',
          'content-type: application/x-www-form-urlencoded',
          '-H',
          'origin: https://www.bing.com',
          '-H',
          'referer: https://www.bing.com/translator',
          '-H',
          'x-requested-with: XMLHttpRequest',
          '--data-urlencode',
          'fromLang=nl',
          '--data-urlencode',
          `text=${text}`,
          '--data-urlencode',
          'to=he',
          '--data-urlencode',
          `token=${session.token}`,
          '--data-urlencode',
          `key=${session.key}`,
          url,
        ],
        { maxBuffer: 20 * 1024 * 1024, timeout: 30000 },
      );
      const split = stdout.lastIndexOf('\n');
      const status = Number(stdout.slice(split + 1).trim());
      const body = stdout.slice(0, split);
      if (status === 401 || status === 403) {
        this.bingSession = null;
        continue;
      }
      if (status !== 200) throw new Error(`Bing translate HTTP ${status}`);
      let data;
      try {
        data = JSON.parse(body);
      } catch {
        throw new Error('Bing translate returned invalid JSON');
      }
      const translated = normalizeSpace(data?.[0]?.translations?.[0]?.text || '');
      if (!translated) throw new Error('Bing translate returned no text');
      return translated;
    }
    throw new Error('Bing translate session rejected');
  }

  save() {
    if (!this.dirty) return;
    const cutoff = Date.now() - 60 * 24 * 60 * 60 * 1000;
    for (const [key, entry] of Object.entries(this.cache.entries)) {
      if (entry?.at && Date.parse(entry.at) < cutoff) delete this.cache.entries[key];
    }
    saveJson(this.cacheFile, this.cache);
    this.dirty = false;
  }
}
