import fs from 'node:fs';
import path from 'node:path';
import { SpeechEngine, speechProfile, EDGE_VOICE } from './lib/tts.mjs';
import { concatAudio, probeDuration } from './lib/ffmpeg.mjs';
import { firstSentences, normalizeSpace, sha256 } from './lib/text.mjs';
import { loadJson, saveJson, TIME_ZONE } from './lib/state.mjs';

const dateFormatter = new Intl.DateTimeFormat('he-IL', {
  timeZone: TIME_ZONE,
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  year: 'numeric',
});

function joinSpeech(parts) {
  const clean = parts.map((part) => normalizeSpace(part)).filter(Boolean);
  let out = '';
  for (const part of clean) {
    if (!out) {
      out = part;
    } else if (/[.!?]$/.test(out)) {
      out = `${out} ${part}`;
    } else {
      out = `${out}. ${part}`;
    }
  }
  return out && !/[.!?]$/.test(out) ? `${out}.` : out;
}

export function itemSpeechText(item) {
  const title = normalizeSpace(item.titleHe || item.titleNl);
  const summary = normalizeSpace(item.summaryHe || item.summaryNl);
  return joinSpeech([title, summary]);
}

export function bulletinSpeechText({ items, edition, newCount }) {
  const dateLabel = dateFormatter.format(new Date(`${edition}T12:00:00Z`));
  const parts = [];
  if (newCount > 0) {
    parts.push(`שלום, אלו חדשות הולנד, מהדורת ${dateLabel}. ${newCount} עדכונים חדשים.`);
  } else {
    parts.push(`שלום, אלו חדשות הולנד, מהדורת ${dateLabel}. אלו הכותרות הבולטות.`);
  }

  const stories = items
    .map((item) => {
      const title = normalizeSpace(item.titleHe || item.titleNl);
      const summary = firstSentences(item.summaryHe || item.summaryNl, 240);
      return joinSpeech([title, summary]);
    })
    .filter(Boolean);

  const transitions = ['ובחדשות אחרות,', 'בנושא אחר,', 'ועוד בחדשות,'];
  stories.forEach((story, index) => {
    if (index === 0) {
      parts.push(story);
    } else if (index === stories.length - 1) {
      parts.push(`ולסיום, ${story}`);
    } else {
      parts.push(`${transitions[(index - 1) % transitions.length]} ${story}`);
    }
  });

  parts.push('תודה שהאזנתם לחדשות הולנד. ניפגש שוב במהדורה הבאה.');
  return parts.filter(Boolean).join('\n');
}

export async function generateAudio({
  items,
  bulletinItems,
  broadcasts = [],
  edition,
  newCount,
  cacheDir,
  log,
  onProgress,
}) {
  const ttsDir = path.join(cacheDir, 'tts');
  const itemsDir = path.join(cacheDir, 'audio', 'items');
  const editionsDir = path.join(cacheDir, 'audio', 'editions');
  const broadcastsDir = path.join(cacheDir, 'audio', 'broadcasts');
  const indexFile = path.join(editionsDir, 'index.json');
  const broadcastsIndexFile = path.join(broadcastsDir, 'index.json');
  fs.mkdirSync(itemsDir, { recursive: true });
  fs.mkdirSync(editionsDir, { recursive: true });
  fs.mkdirSync(broadcastsDir, { recursive: true });

  const profile = speechProfile();
  const engine = new SpeechEngine({ cacheDir: ttsDir, log });
  const index = loadJson(indexFile, { version: 1, editions: {} });
  if (!index.editions) index.editions = {};
  const broadcastsIndex = loadJson(broadcastsIndexFile, { version: 1, broadcasts: {} });
  if (!broadcastsIndex.broadcasts) broadcastsIndex.broadcasts = {};

  log('info', `speech voice ${EDGE_VOICE} (${profile})`);

  const itemAudio = new Map();
  let done = 0;
  for (const item of items) {
    const text = itemSpeechText(item);
    if (!text) continue;
    const hash = sha256(`${profile}\n${text}`);
    const file = path.join(itemsDir, `${hash}.mp3`);
    if (!fs.existsSync(file) || fs.statSync(file).size < 500) {
      try {
        const { files } = await engine.synthesiseText(text);
        concatAudio({ files, outPath: file, pauseMs: 250, cacheDir: ttsDir });
      } catch (error) {
        log('warn', `audio failed for ${item.id}: ${error.message}`);
        onProgress?.(++done, items.length);
        continue;
      }
    }
    itemAudio.set(item.id, { file, name: `${hash}.mp3` });
    onProgress?.(++done, items.length);
  }

  let bulletin = null;
  const bulletinText = bulletinSpeechText({ items: bulletinItems, edition, newCount });
  const bulletinHash = sha256(`${profile}\n${bulletinText}`);
  const bulletinFile = path.join(editionsDir, `${edition}.mp3`);
  const existing = index.editions[edition];
  const reusable =
    existing?.hash === bulletinHash &&
    fs.existsSync(bulletinFile) &&
    fs.statSync(bulletinFile).size > 1000;

  if (!reusable) {
    try {
      log('info', `synthesising daily bulletin (${bulletinItems.length} stories)`);
      const { files } = await engine.synthesiseText(bulletinText);
      concatAudio({ files, outPath: bulletinFile, pauseMs: 350, cacheDir: ttsDir });
      index.editions[edition] = {
        hash: bulletinHash,
        duration: probeDuration(bulletinFile),
        size: fs.statSync(bulletinFile).size,
        generatedAt: new Date().toISOString(),
      };
      saveJson(indexFile, index);
    } catch (error) {
      log('error', `daily bulletin failed: ${error.message}`);
    }
  }

  if (fs.existsSync(bulletinFile) && fs.statSync(bulletinFile).size > 1000) {
    const metadata = index.editions[edition] || {};
    const duration = metadata.duration || probeDuration(bulletinFile);
    if (!metadata.duration) {
      index.editions[edition] = {
        ...metadata,
        hash: bulletinHash,
        duration,
        size: fs.statSync(bulletinFile).size,
        generatedAt: metadata.generatedAt || new Date().toISOString(),
      };
      saveJson(indexFile, index);
    }
    bulletin = {
      file: bulletinFile,
      name: `edition-${edition}.mp3`,
      duration,
      size: fs.statSync(bulletinFile).size,
    };
  }

  const broadcastAudio = new Map();
  for (const broadcast of broadcasts) {
    const text = normalizeSpace(broadcast.text);
    if (!text) continue;
    const hash = sha256(`${profile}\n${text}`);
    const file = path.join(broadcastsDir, `${broadcast.productId}.mp3`);
    const existingBroadcast = broadcastsIndex.broadcasts[broadcast.productId];
    const reusableBroadcast =
      existingBroadcast?.hash === hash &&
      fs.existsSync(file) &&
      fs.statSync(file).size > 1000;

    if (!reusableBroadcast) {
      try {
        log('info', `synthesising full broadcast ${broadcast.productId}`);
        const { files } = await engine.synthesiseText(text);
        concatAudio({ files, outPath: file, pauseMs: 300, cacheDir: ttsDir });
        broadcastsIndex.broadcasts[broadcast.productId] = {
          hash,
          duration: probeDuration(file),
          size: fs.statSync(file).size,
          generatedAt: new Date().toISOString(),
        };
        saveJson(broadcastsIndexFile, broadcastsIndex);
      } catch (error) {
        log('warn', `full broadcast audio failed for ${broadcast.id}: ${error.message}`);
        continue;
      }
    }

    if (!fs.existsSync(file) || fs.statSync(file).size <= 1000) continue;
    const metadata = broadcastsIndex.broadcasts[broadcast.productId] || {};
    const duration = metadata.duration || probeDuration(file);
    if (!metadata.duration) {
      broadcastsIndex.broadcasts[broadcast.productId] = {
        ...metadata,
        hash,
        duration,
        size: fs.statSync(file).size,
        generatedAt: metadata.generatedAt || new Date().toISOString(),
      };
      saveJson(broadcastsIndexFile, broadcastsIndex);
    }
    broadcastAudio.set(broadcast.id, {
      file,
      name: `${broadcast.productId}.mp3`,
      duration,
      size: fs.statSync(file).size,
    });
  }

  return {
    itemAudio,
    bulletin,
    broadcastAudio,
    index,
    stats: engine.stats,
    profile,
    voice: EDGE_VOICE,
  };
}
