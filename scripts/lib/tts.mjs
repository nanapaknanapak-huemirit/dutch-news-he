import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { normalizeSpace, sha256 } from './text.mjs';

const GOOGLE_TTS = 'https://translate.google.com/translate_tts';
const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

const EDGE_BIN = process.env.DUTCH_NEWS_EDGE_BIN || 'edge-tts';
const EDGE_MIN_VERSION = '7.3.0';
const EDGE_MAX_CHARS = 1200;
const GOOGLE_MAX_CHARS = 170;
const PROFILE_VERSION = 'he-neural-1';

export const EDGE_VOICE = process.env.DUTCH_NEWS_VOICE || 'he-IL-HilaNeural';
export const EDGE_RATE = process.env.DUTCH_NEWS_RATE || '-4%';
export const EDGE_PITCH = process.env.DUTCH_NEWS_PITCH || '+0Hz';
export const EDGE_VOLUME = process.env.DUTCH_NEWS_VOLUME || '+0%';

export function speechProfile() {
  return `${PROFILE_VERSION}|${EDGE_VOICE}|${EDGE_RATE}|${EDGE_PITCH}|${EDGE_VOLUME}`;
}

export function prepareForSpeech(value) {
  return normalizeSpace(
    String(value ?? '')
      .replace(/https?:\/\/\S+/gi, ' ')
      .replace(/…/g, '.')
      .replace(/[·•]/g, ',')
      .replace(/[–—]/g, '-')
      .replace(/[“”„]/g, '"')
      .replace(/[‘’]/g, "'")
      .replace(/(\d)\s*-\s*(\d)/g, '$1 עד $2')
      .replace(/(\d)\s*%/g, '$1 אחוז')
      .replace(/\s+([.,!?;:])/g, '$1')
      .replace(/([.,!?;:])\1+/g, '$1')
      .replace(/\s+/g, ' '),
  );
}

export function splitForSpeech(value, maxChars = GOOGLE_MAX_CHARS) {
  const clean = prepareForSpeech(value);
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];

  const chunks = [];
  let current = '';
  const units = clean.split(/(?<=[.!?;:])\s+/).filter(Boolean);

  const push = () => {
    if (current.trim()) chunks.push(current.trim());
    current = '';
  };

  for (const unit of units) {
    if (unit.length > maxChars) {
      push();
      let rest = unit;
      while (rest.length > maxChars) {
        let cut = rest.lastIndexOf(' ', maxChars);
        if (cut < maxChars * 0.5) cut = maxChars;
        chunks.push(rest.slice(0, cut).trim());
        rest = rest.slice(cut).trim();
      }
      current = rest;
      continue;
    }
    if (current.length + unit.length + 1 > maxChars) push();
    current = current ? `${current} ${unit}` : unit;
  }
  push();
  return chunks.filter(Boolean);
}

function edgeVersion() {
  const result = spawnSync(EDGE_BIN, ['--version'], { timeout: 15000, encoding: 'utf8' });
  if (result.error || result.status !== 0) return null;
  const match = String(result.stdout || '').match(/(\d+\.\d+\.\d+)/);
  return match ? match[1] : null;
}

function versionAtLeast(version, minimum) {
  const current = version.split('.').map((part) => Number(part) || 0);
  const required = minimum.split('.').map((part) => Number(part) || 0);
  for (let index = 0; index < required.length; index += 1) {
    if ((current[index] || 0) > (required[index] || 0)) return true;
    if ((current[index] || 0) < (required[index] || 0)) return false;
  }
  return true;
}

function ffmpegConvert(wavFile, mp3File) {
  const result = spawnSync(
    'ffmpeg',
    ['-y', '-hide_banner', '-loglevel', 'error', '-i', wavFile, '-ar', '24000', '-ac', '1', '-b:a', '64k', mp3File],
    { timeout: 60000 },
  );
  if (result.status !== 0 || !fs.existsSync(mp3File)) {
    throw new Error(`ffmpeg espeak conversion failed: ${String(result.stderr || '').slice(0, 200)}`);
  }
}

export class SpeechEngine {
  constructor(options = {}) {
    this.cacheDir = options.cacheDir;
    this.delayMs = options.delayMs ?? 250;
    this.log = options.log ?? (() => {});
    this.stats = { edge: 0, google: 0, espeak: 0, cached: 0, failed: 0 };
    this.edgeState = null;
    fs.mkdirSync(this.cacheDir, { recursive: true });
  }

  edgeReady() {
    if (this.edgeState !== null) return this.edgeState;
    const version = edgeVersion();
    if (!version) {
      this.log('warn', 'edge-tts is not installed; using Google TTS');
      this.edgeState = false;
      return false;
    }
    if (!versionAtLeast(version, EDGE_MIN_VERSION)) {
      this.log('warn', `edge-tts ${version} is too old (need ${EDGE_MIN_VERSION}+); using Google TTS`);
      this.edgeState = false;
      return false;
    }
    this.edgeState = true;
    return true;
  }

  cacheFile(engine, text) {
    return path.join(this.cacheDir, `${sha256(`${speechProfile()}|${engine}|${text}`)}.mp3`);
  }

  async synthesiseText(text, onProgress) {
    if (this.edgeReady()) {
      try {
        return await this.synthesiseWith('edge', text, EDGE_MAX_CHARS, onProgress);
      } catch (error) {
        this.stats.failed += 1;
        this.log('warn', `Edge TTS failed, using Google TTS: ${error.message}`);
        this.edgeState = false;
      }
    }
    return this.synthesiseWith('google', text, GOOGLE_MAX_CHARS, onProgress);
  }

  async synthesiseWith(engine, text, maxChars, onProgress) {
    const chunks = splitForSpeech(text, maxChars);
    const files = [];
    for (let index = 0; index < chunks.length; index += 1) {
      const file = await this.synthesiseChunk(engine, chunks[index]);
      files.push(file);
      if (onProgress) onProgress(index + 1, chunks.length);
    }
    return { files, chunks };
  }

  async synthesiseChunk(engine, text) {
    const clean = normalizeSpace(text);
    if (!clean) throw new Error('empty speech chunk');
    const file = this.cacheFile(engine, clean);
    if (fs.existsSync(file) && fs.statSync(file).size > 500) {
      this.stats.cached += 1;
      return file;
    }

    if (engine === 'edge') {
      await this.edgeChunk(clean, file);
      this.stats.edge += 1;
    } else {
      try {
        await this.googleChunk(clean, file);
        this.stats.google += 1;
      } catch (error) {
        this.log('warn', `Google TTS failed, using espeak: ${error.message}`);
        this.espeakChunk(clean, file);
        this.stats.espeak += 1;
      }
    }
    await sleep(this.delayMs);
    return file;
  }

  async edgeChunk(text, file) {
    const temporary = `${file}.${process.pid}.tmp.mp3`;
    let lastError;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      fs.rmSync(temporary, { force: true });
      const result = spawnSync(
        EDGE_BIN,
        [
          '--voice',
          EDGE_VOICE,
          `--rate=${EDGE_RATE}`,
          `--pitch=${EDGE_PITCH}`,
          `--volume=${EDGE_VOLUME}`,
          '--text',
          text,
          '--write-media',
          temporary,
        ],
        { timeout: 90000, encoding: 'utf8' },
      );
      if (!result.error && result.status === 0 && fs.existsSync(temporary) && fs.statSync(temporary).size > 500) {
        fs.renameSync(temporary, file);
        return;
      }
      lastError = result.error || new Error(String(result.stderr || '').trim() || `edge-tts exited ${result.status}`);
      fs.rmSync(temporary, { force: true });
      if (attempt < 2) await sleep(1200 * (attempt + 1));
    }
    throw new Error(`edge-tts failed: ${String(lastError?.message || '').slice(0, 200)}`);
  }

  async googleChunk(text, file) {
    const url = `${GOOGLE_TTS}?${new URLSearchParams({
      ie: 'UTF-8',
      client: 'tw-ob',
      tl: 'iw',
      q: text,
    })}`;

    let lastError;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30000);
      try {
        const response = await fetch(url, {
          signal: controller.signal,
          headers: {
            'user-agent': USER_AGENT,
            referer: 'https://translate.google.com/',
            'accept-language': 'he-IL,he;q=0.9',
          },
        });
        clearTimeout(timer);
        const type = response.headers.get('content-type') || '';
        if (response.status === 429 || response.status >= 500) {
          throw new Error(`Google TTS HTTP ${response.status}`);
        }
        if (!response.ok) throw new Error(`Google TTS HTTP ${response.status}`);
        if (type.includes('text/html')) throw new Error('Google TTS returned HTML');
        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.length < 500) throw new Error('Google TTS returned empty audio');
        fs.writeFileSync(`${file}.tmp`, buffer);
        fs.renameSync(`${file}.tmp`, file);
        return;
      } catch (error) {
        clearTimeout(timer);
        lastError = error;
        if (attempt < 3) await sleep(1200 * (attempt + 1));
      }
    }
    throw lastError;
  }

  espeakChunk(text, file) {
    const wav = `${file}.wav`;
    const result = spawnSync('espeak-ng', ['-v', 'he', '-s', '145', '-w', wav, text], {
      timeout: 60000,
    });
    if (result.error || result.status !== 0 || !fs.existsSync(wav)) {
      throw new Error(`espeak-ng failed: ${result.error?.message || String(result.stderr || '')}`);
    }
    try {
      ffmpegConvert(wav, `${file}.tmp.mp3`);
      fs.renameSync(`${file}.tmp.mp3`, file);
    } finally {
      fs.rmSync(wav, { force: true });
    }
  }
}
