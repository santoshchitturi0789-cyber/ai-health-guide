require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const { GoogleGenAI } = require('@google/genai');

const app = express();
const PORT = parseInt(process.env.PORT || '3000', 10);

// ---------------------------------------------------------------------------
// Basic setup
// ---------------------------------------------------------------------------
// If ALLOWED_ORIGIN is set in .env (for example https://mysite.com), only that
// website may call this server. If it is not set, any website may call it.
app.use(cors(process.env.ALLOWED_ORIGIN ? { origin: process.env.ALLOWED_ORIGIN } : {}));
app.use(express.json({ limit: '4mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ---------------------------------------------------------------------------
// Simple limiter: stops one visitor from using the AI feature too often.
// (Built in on purpose, so you do not need to install anything extra.)
// ---------------------------------------------------------------------------
function makeLimiter(maxRequests, windowMs) {
  const hits = new Map();
  setInterval(() => hits.clear(), windowMs).unref();
  return (req, res, next) => {
    const key = req.ip || 'unknown';
    const count = (hits.get(key) || 0) + 1;
    hits.set(key, count);
    if (count > maxRequests) {
      return res.status(429).json({ error: 'Too many requests. Please wait a minute and try again.' });
    }
    next();
  };
}
const aiLimiter = makeLimiter(20, 60 * 1000); // 20 AI requests per minute

// ---------------------------------------------------------------------------
// Google AI client (only works when GEMINI_API_KEY is set in the .env file)
// It is used ONLY for the written first-aid guidance. Photos need no AI.
// ---------------------------------------------------------------------------
const apiKey = process.env.GEMINI_API_KEY;
let ai = null;
if (apiKey && apiKey.trim() !== '' && apiKey !== 'your_gemini_api_key_here') {
  try {
    ai = new GoogleGenAI({ apiKey: apiKey.trim() });
    console.log('[server] Google GenAI client initialized.');
  } catch (err) {
    console.error('[server] Failed to init GoogleGenAI:', err.message);
  }
} else {
  console.warn('[server] GEMINI_API_KEY not configured. Online AI disabled (offline cards and photos still work).');
}

// The model name can be changed in the .env file without touching this code.
// Please confirm the current name in the Google AI documentation.
const TEXT_MODEL = process.env.GEMINI_TEXT_MODEL || 'gemini-2.5-flash';

// ---------------------------------------------------------------------------
// Photo folder
// Put photos in:  public/photos/<emergency-id>/
// Example:        public/photos/burn/1-cool-the-burn.jpg
// ---------------------------------------------------------------------------
const PHOTO_DIR = path.join(__dirname, 'public', 'photos');
fs.mkdirSync(PHOTO_DIR, { recursive: true });
const PHOTO_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.svg']);

// AI photo maker (OFF by default). To turn it on, put these in your .env file:
//   ENABLE_AI_PHOTOS=true
//   GEMINI_IMAGE_MODEL=<image model name from the Google AI documentation>
// It only works if your Google key is allowed to make images.
const ENABLE_AI_PHOTOS = String(process.env.ENABLE_AI_PHOTOS || '').toLowerCase() === 'true';
const IMAGE_MODEL = process.env.GEMINI_IMAGE_MODEL || 'gemini-2.5-flash-image';
const PHOTOS_PER_EMERGENCY = Math.min(
  Math.max(parseInt(process.env.PHOTOS_PER_EMERGENCY || '4', 10) || 4, 1),
  6
);

// ---------------------------------------------------------------------------
// Offline emergency cards
// ---------------------------------------------------------------------------
let offlineCards = {};
try {
  offlineCards = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'public', 'offline-cards.json'), 'utf8')
  );
  console.log('[server] Loaded offline emergency cards.');
} catch (err) {
  console.error('[server] Failed to load offline-cards.json:', err.message);
}

function findCard(id) {
  if (typeof id !== 'string') return null;
  for (const cat of offlineCards.categories || []) {
    const card = (cat.emergencies || []).find((e) => e.id === id);
    if (card) return { ...card, category: cat.id, categoryTitle: cat.title };
  }
  return null;
}

// An id may only contain letters, numbers, dash and underscore.
// This blocks tricks that try to reach other folders on the computer.
function isSafeId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(id);
}

// Looks inside public/photos/<id>/ and returns the list of photos found,
// sorted by file name (so 1-..., 2-..., 3-... show in that order).
// The caption is made from the file name: "2-press-cloth.jpg" -> "press cloth".
function getPhotos(id) {
  if (!isSafeId(id)) return [];
  const folder = path.join(PHOTO_DIR, id);
  try {
    return fs
      .readdirSync(folder)
      .filter((name) => PHOTO_EXTENSIONS.has(path.extname(name).toLowerCase()))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      .map((name) => {
        const base = path.basename(name, path.extname(name));
        const caption = base.replace(/^\d+[-_ ]*/, '').replace(/[-_]+/g, ' ').trim();
        return {
          url: `/photos/${encodeURIComponent(id)}/${encodeURIComponent(name)}`,
          caption
        };
      });
  } catch (_err) {
    return []; // no folder yet = no photos yet
  }
}

// ---------------------------------------------------------------------------
// Simple routes
// ---------------------------------------------------------------------------
app.get('/health', (_req, res) => {
  res.json({ ok: true, ai: !!ai, port: PORT });
});

app.get('/api/categories', (_req, res) => {
  if (!offlineCards.categories) {
    return res.status(500).json({ error: 'Offline cards not loaded.' });
  }
  const categories = offlineCards.categories.map((cat) => {
    const emergencies = cat.emergencies || [];
    return {
      id: cat.id,
      title: cat.title,
      icon: cat.icon,
      count: emergencies.length,
      emergencies: emergencies.map((e) => ({ id: e.id, title: e.title, icon: e.icon }))
    };
  });
  res.json({ categories });
});

app.get('/api/card/:id', (req, res) => {
  const card = findCard(req.params.id);
  if (!card) return res.status(404).json({ error: 'Emergency card not found.' });
  res.json({ ...card, photos: getPhotos(card.id) });
});

// ---------------------------------------------------------------------------
// GET /api/photos/:id
// Returns the photos for one emergency (replaces the old video feature).
// ---------------------------------------------------------------------------
app.get('/api/photos/:id', (req, res) => {
  const id = req.params.id;
  if (!isSafeId(id) || !findCard(id)) {
    return res.status(404).json({ error: 'Emergency card not found.' });
  }
  res.json({ emergencyId: id, photos: getPhotos(id) });
});

// ---------------------------------------------------------------------------
// POST /api/first-aid
// Returns first-aid guidance in the chosen language (AI), or the offline card.
// Photos for the emergency are included in every answer.
// ---------------------------------------------------------------------------
app.post('/api/first-aid', aiLimiter, async (req, res) => {
  const { emergencyId, language = 'English' } = req.body || {};

  if (!isSafeId(emergencyId)) {
    return res.status(400).json({ error: 'A valid emergencyId is required.' });
  }
  const offlineCard = findCard(emergencyId);
  if (!offlineCard) {
    return res.status(404).json({ error: 'Emergency card not found.' });
  }

  // Use the trusted title/category from our own data, not from the visitor.
  const emergencyTitle = offlineCard.title;
  const category = offlineCard.category;
  const photos = getPhotos(emergencyId);
  const safeLanguage = String(language).slice(0, 40).replace(/[^\p{L}\p{N} ()-]/gu, '') || 'English';

  if (!ai) {
    return res.json({
      ...offlineCard,
      source: 'offline',
      emergencyId,
      title: emergencyTitle,
      language: safeLanguage,
      category,
      photos,
      notice: 'AI generation unavailable (no GEMINI_API_KEY). Showing offline first-aid card.'
    });
  }

  const systemInstruction = `You are a careful first-aid safety assistant. Provide IMMEDIATE, NON-INVASIVE bystander stabilization only.
STRICT RULES:
- NO surgeries, NO hospital operations, NO disease diagnoses, NO medication prescriptions or dosages.
- No blood, gore, or graphic medical scenes.
- Always include a disclaimer that this is first-aid guidance only, not a medical diagnosis.
Respond ONLY with raw JSON (no markdown code fences, no comments) using exactly these keys:
emergencyId (string), title (string), language (string),
doFirstSteps (array of 4-6 short action strings),
whatNotToDo (array of strings: explicit warnings against unsafe home remedies),
redFlags (array of strings: life-threatening signs needing emergency services),
handoverSummary (string: short copyable summary for paramedics/doctors),
disclaimer (string).`;

  const userPrompt = `Emergency: ${emergencyTitle} (category: ${category || 'general'}).
Regional language for the response: ${safeLanguage}.
Write ALL text in ${safeLanguage}. Keep sentences short, simple, and calm so a panicked bystander can follow them.
Offline base reference (if helpful): ${JSON.stringify(offlineCard)}.
Return ONLY the JSON object.`;

  try {
    const result = await ai.models.generateContent({
      model: TEXT_MODEL,
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      config: {
        systemInstruction,
        temperature: 0.3,
        responseMimeType: 'application/json'
      }
    });

    const raw = result.text || '{}';
    let parsed = {};
    try {
      parsed = JSON.parse(raw);
    } catch (_parseErr) {
      const match = raw.match(/\{[\s\S]*\}/);
      if (match) {
        try {
          parsed = JSON.parse(match[0]);
        } catch (_secondErr) {
          parsed = {};
        }
      }
    }

    const steps = Array.isArray(parsed.doFirstSteps) ? parsed.doFirstSteps : [];
    if (steps.length === 0) {
      throw new Error('AI returned no usable steps.');
    }

    res.json({
      source: 'ai',
      emergencyId,
      title: emergencyTitle,
      language: safeLanguage,
      category,
      photos,
      doFirstSteps: steps,
      whatNotToDo: Array.isArray(parsed.whatNotToDo) ? parsed.whatNotToDo : [],
      redFlags: Array.isArray(parsed.redFlags) ? parsed.redFlags : [],
      handoverSummary: parsed.handoverSummary || '',
      disclaimer:
        parsed.disclaimer ||
        'First-aid guidance only. Not a medical diagnosis. Call emergency services (108 / 112) in serious cases.'
    });
  } catch (err) {
    console.error('[server] /api/first-aid error:', err.message);
    res.json({
      ...offlineCard,
      source: 'offline-fallback',
      emergencyId,
      title: emergencyTitle,
      language: safeLanguage,
      category,
      photos,
      notice: 'AI request failed. Showing offline first-aid card.'
    });
  }
});

// ---------------------------------------------------------------------------
// POST /api/generate-photos   (needs ENABLE_AI_PHOTOS=true in .env)
// Asks Gemini to draw a few calm first-aid pictures for one emergency and
// saves them in public/photos/<id>/. If photos already exist there, they are
// returned right away and nothing is generated (so no repeat cost).
// ---------------------------------------------------------------------------
const photosInProgress = new Map(); // emergencyId -> Promise (stops double generation)
const photoLimiter = makeLimiter(2, 60 * 1000); // 2 photo-making requests per minute

// Pulls a short list of step texts out of an offline card (any common field name).
function extractSteps(card) {
  const lists = [card.steps, card.doFirstSteps, card.firstSteps, card.doSteps];
  for (const list of lists) {
    if (Array.isArray(list) && list.length > 0) {
      return list
        .map((s) => (typeof s === 'string' ? s : s && (s.text || s.title || s.step)) || '')
        .map((s) => String(s).trim())
        .filter(Boolean);
    }
  }
  return [];
}

function slugify(text) {
  const slug = String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .split('-')
    .slice(0, 6)
    .join('-');
  return slug || 'step';
}

async function generatePhotosFor(card) {
  const folder = path.join(PHOTO_DIR, card.id);
  await fs.promises.mkdir(folder, { recursive: true });

  const steps = extractSteps(card);
  for (let i = 0; i < PHOTOS_PER_EMERGENCY; i++) {
    const stepText = steps[i] || '';
    const prompt = `Simple, calm, friendly educational illustration (NOT a photograph of a real injury) showing safe bystander first-aid for: ${card.title}.
${stepText ? `This picture shows this step: ${stepText}` : `This is picture ${i + 1} of ${PHOTOS_PER_EMERGENCY}, showing a clear step of the first-aid response.`}
Clean flat-style medical illustration, plain light background, one or two people, easy to understand for people who cannot read.
STRICT SAFETY: NO blood, NO gore, NO graphic wounds, NO surgery, NO medication, NO text or letters in the picture.`;

    const result = await ai.models.generateContent({
      model: IMAGE_MODEL,
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      config: { responseModalities: ['IMAGE', 'TEXT'] }
    });

    const parts = (result.candidates && result.candidates[0] && result.candidates[0].content &&
      result.candidates[0].content.parts) || [];
    const imagePart = parts.find((p) => p.inlineData && p.inlineData.data);
    if (!imagePart) throw new Error(`No image returned for picture ${i + 1}.`);

    const mime = imagePart.inlineData.mimeType || 'image/png';
    const ext = mime.includes('jpeg') ? '.jpg' : mime.includes('webp') ? '.webp' : '.png';
    const fileName = `${i + 1}-${stepText ? slugify(stepText) : 'step-' + (i + 1)}${ext}`;
    const tempPath = path.join(folder, `${fileName}.tmp`);
    await fs.promises.writeFile(tempPath, Buffer.from(imagePart.inlineData.data, 'base64'));
    await fs.promises.rename(tempPath, path.join(folder, fileName));
  }
}

app.post('/api/generate-photos', photoLimiter, async (req, res) => {
  if (!ENABLE_AI_PHOTOS) {
    return res.status(403).json({ error: 'AI photo making is switched off. Set ENABLE_AI_PHOTOS=true in .env to turn it on.' });
  }
  if (!ai) {
    return res.status(503).json({ error: 'AI service not configured. Set GEMINI_API_KEY in .env.' });
  }
  const { emergencyId } = req.body || {};
  if (!isSafeId(emergencyId)) {
    return res.status(400).json({ error: 'A valid emergencyId is required.' });
  }
  const card = findCard(emergencyId);
  if (!card) {
    return res.status(404).json({ error: 'Emergency card not found.' });
  }

  // Already have photos? Return them, spend nothing.
  const existing = getPhotos(emergencyId);
  if (existing.length > 0) {
    return res.json({ emergencyId, cached: true, photos: existing });
  }

  try {
    let job = photosInProgress.get(emergencyId);
    if (!job) {
      job = generatePhotosFor(card).finally(() => photosInProgress.delete(emergencyId));
      photosInProgress.set(emergencyId, job);
    }
    await job;
    return res.json({ emergencyId, cached: false, photos: getPhotos(emergencyId) });
  } catch (err) {
    console.error('[server] /api/generate-photos error:', err.message);
    // Keep any pictures that were made before the failure.
    return res.status(502).json({
      error: 'Photo generation failed. Your Google key may not be allowed to make images, or the image model name may be wrong.',
      photos: getPhotos(emergencyId)
    });
  }
});

// ---------------------------------------------------------------------------
// Old video address: videos were removed because they cost money.
// This tells an old front-end page politely instead of crashing.
// ---------------------------------------------------------------------------
app.post('/api/generate-video', (_req, res) => {
  res.status(410).json({ error: 'Video generation was removed. Use /api/photos/:id instead.' });
});

// ---------------------------------------------------------------------------
// Error handling (must stay at the bottom, after all routes)
// ---------------------------------------------------------------------------

// Unknown /api addresses
app.use('/api', (_req, res) => res.status(404).json({ error: 'API endpoint not found.' }));

// Bad requests, for example broken JSON sent by a visitor
app.use((err, _req, res, _next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON in request.' });
  }
  console.error('[server] Unexpected error:', err && err.message);
  res.status(500).json({ error: 'Something went wrong on the server.' });
});

// ---------------------------------------------------------------------------
// Start the website (only ONCE, on the PORT from .env, default 3000)
// ---------------------------------------------------------------------------
const server = app.listen(PORT, () => {
  console.log(`[server] AI-Assisted Regional First-Aid Guide running on http://localhost:${PORT}`);
  console.log(`[server] Online AI mode: ${ai ? 'ENABLED' : 'DISABLED (set GEMINI_API_KEY)'}`);
});
server.on('error', (err) => {
  console.error('[server] listen error:', err.code, err.message);
  process.exit(1);
});
