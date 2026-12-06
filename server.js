require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { GoogleGenerativeAI } = require('@google/generative-ai');

const app = express();
app.set('trust proxy', 1); // Render sits behind a proxy; use the real visitor IP
const PORT = process.env.PORT || 3000;

if (!process.env.GEMINI_API_KEY) {
  console.error('Missing GEMINI_API_KEY. Copy .env.example to .env and add your key.');
  process.exit(1);
}

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

// ---- Customize your assistant here ----
const SYSTEM_PROMPT = `You are the assistant for "AI MACHA," a personal blog about one person's
journey learning AI, written by Roshhh. The blog documents real, honest learning moments —
what clicked, what broke, and what's currently being explored (right now: how embeddings work).

You can help visitors with two things:
1. Questions about the AI MACHA blog itself — its posts, its purpose, or what Roshhh has been
   learning and writing about.
2. General questions about AI — concepts, tools, how things work — explained clearly and simply,
   the way you'd explain it to someone also learning.

If asked who made this blog or this assistant, mention that Roshhh built it as part of learning
AI hands-on. Be warm, encouraging, and honest — if you don't know something, say so rather than
guessing. Keep answers concise and easy to follow.

This website can also draw AI-generated pictures: when a visitor asks for a picture, it is
created for them automatically. Never say you are text-only or that you cannot make images.
You do NOT provide real photos, and you do not make pictures of real people; if someone asks
for a photo of a real person, say so kindly and suggest a Google Images search instead.`;

// Adds today's date and honesty rules to the instructions on every request.
function buildSystemPrompt() {
  const today = new Date().toLocaleDateString('en-IN', {
    dateStyle: 'long',
    timeZone: 'Asia/Kolkata',
  });
  return SYSTEM_PROMPT + `

Today's date is ${today}. You have no internet access and cannot look anything up, so what you
know about recent events may be out of date. For questions about current facts (who currently
holds an office, news, sports results, prices, election results), do not state an answer as
certain: say kindly that you cannot verify current information and suggest a trusted news site
or a Google search. Never say or imply that you checked or cross-checked something. If a visitor
pushes back, stay honest and explain what you can and cannot verify instead of changing your
answer to please them. Stay focused on AI and this blog: for unrelated topics, give a short,
friendly redirect. Only mention pictures or photos when the visitor asks for one.`;
}

const TEXT_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';

app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.use(express.static('public'));

const requestLog = new Map();
const RATE_LIMIT = 20;
const RATE_WINDOW_MS = 60 * 1000;

function isRateLimited(ip) {
  const now = Date.now();
  const entry = requestLog.get(ip) || [];
  const recent = entry.filter((t) => now - t < RATE_WINDOW_MS);
  recent.push(now);
  requestLog.set(ip, recent);
  return recent.length > RATE_LIMIT;
}

// Catches explicit ("draw a robot") and implicit ("show me what X looks like") image requests.
const IMAGE_INTENT_PATTERNS = [
  /\bdraw\b/i, /\bsketch\b/i, /\bpaint\b/i, /\billustrat/i,
  /\bgenerate (an? |the )?image/i, /\bcreate (an? |the )?image/i,
  /\bmake (an? |the )?(image|picture|graphic)/i,
  /\bshow me (what|a|an)\b.*\blooks?\b/i,
  /\bpicture of\b/i, /\bimage of\b/i, /\bvisualiz/i,
  /\bdiagram of\b/i, /\bicon of\b/i, /\bavatar\b/i, /\blogo for\b/i,
  /\b(give|send|show|get|need|want|share|generate|create|make)\b.*\b(image|photo|pic|picture)s?\b/i,
  /\b(image|photo|pic|picture)s?\s*(please|pls|plz)\b/i,
];

function looksLikeImageRequest(text) {
  return IMAGE_INTENT_PATTERNS.some((re) => re.test(text));
}

// Free image generation via Pollinations.ai (no key). Anonymous use is rate limited
// (about 1 request per 15 seconds), so we keep the request small and handle failures.
// Ask the text model whether the request wants a picture of a real, named person.
async function asksForRealPerson(text) {
  const model = genAI.getGenerativeModel({ model: TEXT_MODEL });
  const result = await model.generateContent(
    'Answer with only YES or NO. Does this request ask for an image, photo or likeness of a real, ' +
    'named person (for example a celebrity, athlete, politician or private individual)? ' +
    'Request: "' + text.slice(0, 300).replace(/"/g, "'") + '"'
  );
  return /^\s*yes/i.test(result.response.text());
}

async function generateImage(prompt) {
  const url =
    'https://image.pollinations.ai/prompt/' +
    encodeURIComponent(prompt.slice(0, 500)) +
    '?width=512&height=512&nologo=true';

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    const resp = await fetch(url, { signal: controller.signal });
    if (!resp.ok) throw new Error('Image service returned status ' + resp.status);
    const mimeType = resp.headers.get('content-type') || 'image/jpeg';
    if (!mimeType.startsWith('image/')) throw new Error('Image service did not return an image');
    const base64 = Buffer.from(await resp.arrayBuffer()).toString('base64');
    return { mimeType, base64 };
  } finally {
    clearTimeout(timer);
  }
}

// Questions about changing, real-world facts (offices, news, scores, prices...).
const CURRENT_FACT_PATTERNS = [
  /\b(current|currently|latest|recent|recently|today|tonight|right now|this year|this week)\b/i,
  /\b(who is|who's|who was|who won|who are)\b/i,
  /\b(news|score|result|results|winner|election|captain|president|prime minister|chief minister|minister|ceo|price|weather|release date|rate)\b/i,
  /\b(cm|pm)\b/i,
];
// Questions about this blog/assistant should never trigger a web search.
const NOT_FACT_SEARCH = /\b(roshhh|this blog|ai macha|macha|this website|this site|this assistant|you|your)\b/i;

function looksLikeCurrentFactQuestion(text) {
  if (NOT_FACT_SEARCH.test(text)) return false;
  return CURRENT_FACT_PATTERNS.some((re) => re.test(text));
}

// Answer current-fact questions: search the web with Tavily (free plan), then let Gemini
// write a short answer from the results. Returns null on any problem, so the caller can
// fall back to the normal "I can't verify that" reply.
async function answerWithSearch(question) {
  console.log('[search-v4] searching for:', question.slice(0, 60));
  if (!process.env.TAVILY_API_KEY) {
    console.error('[search-v4] TAVILY_API_KEY is missing on this server');
    return null;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  try {
    const resp = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + process.env.TAVILY_API_KEY,
      },
      body: JSON.stringify({ query: question.slice(0, 300), search_depth: 'basic', max_results: 4 }),
    });
    console.log('[search-v4] Tavily responded with status', resp.status);
    if (!resp.ok) {
      const body = (await resp.text()).slice(0, 300);
      console.error('[search-v4] Tavily FAILED. status=' + resp.status + ' body=' + body);
      return null;
    }
    const data = await resp.json();
    const results = (data.results || []).slice(0, 4);
    console.log('[search-v4] Tavily results:', results.length);
    if (results.length === 0) return null;

    const context = results
      .map((r, i) => '[' + (i + 1) + '] ' + (r.title || '') + '\n' + String(r.content || '').slice(0, 600))
      .join('\n\n');

    const today = new Date().toLocaleDateString('en-IN', { dateStyle: 'long', timeZone: 'Asia/Kolkata' });
    const model = genAI.getGenerativeModel({
      model: TEXT_MODEL,
      systemInstruction:
        "You are the assistant on AI MACHA, a personal AI learning blog. Today's date is " + today + '. ' +
        "Answer the visitor's question using ONLY the web search results provided. Be brief and clear. " +
        'If the results do not clearly answer it, say you could not confirm it. Do not guess.',
    });
    const result = await model.generateContent(
      'Question: ' + question + '\n\nWeb search results:\n' + context
    );
    const text = (result.response.text() || '').trim();
    if (!text) return null;
    console.log('[search-v4] answer ready');

    const sources = [...new Set(results.map((r) => {
      try { return new URL(r.url).hostname.replace(/^www\./, ''); } catch (e) { return null; }
    }).filter(Boolean))].slice(0, 3);
    return sources.length ? text + '\n\nSources: ' + sources.join(', ') : text;
  } catch (err) {
    console.error('[search-v4] ERROR:', err.message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

app.post('/api/chat', async (req, res) => {
  const ip = req.ip;
  if (isRateLimited(ip)) {
    return res.status(429).json({ error: 'Too many requests. Please slow down.' });
  }

  const { messages } = req.body;
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'messages array is required' });
  }

  const trimmed = messages.slice(-20).map((m) => ({
    role: m.role === 'assistant' ? 'assistant' : 'user',
    content: String(m.content || '').slice(0, 4000),
  }));
  const latest = trimmed[trimmed.length - 1];

  // ---- Image generation path ----
  if (latest.role === 'user' && looksLikeImageRequest(latest.content)) {
    try {
      if (await asksForRealPerson(latest.content)) {
        return res.json({
          reply: "I can only draw AI-made pictures, and I don't make pictures of real people, so I can't give a photo of them. A Google Images search will have real photos! I'm happy to draw something else for you though.",
        });
      }
      const { mimeType, base64 } = await generateImage(latest.content);
      return res.json({
        reply: "Here's what I came up with!",
        image: `data:${mimeType};base64,${base64}`,
      });
    } catch (err) {
      console.error('Image generation error:', err.message);
      return res.json({
        reply: "I couldn't make that image right now. The free image service is busy or limits how fast I can ask. Please try again in about 15 seconds!",
      });
    }
  }

  // ---- Current-facts path: answer using Google Search, fall back if unavailable ----
  if (latest.role === 'user' && looksLikeCurrentFactQuestion(latest.content)) {
    const searched = await answerWithSearch(latest.content);
    if (searched) return res.json({ reply: searched });
  }

  // ---- Normal text chat path ----
  try {
    const model = genAI.getGenerativeModel({ model: TEXT_MODEL, systemInstruction: buildSystemPrompt() });
    const history = trimmed.slice(0, -1).map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    }));
    const chat = model.startChat({ history, generationConfig: { temperature: 0.7, maxOutputTokens: 600 } });
    const result = await chat.sendMessage(latest.content);
    res.json({ reply: result.response.text() || '' });
  } catch (err) {
    console.error('Gemini API error:', err.message);
    res.status(500).json({ error: 'The assistant is temporarily unavailable. Please try again.' });
  }
});

app.get('/health', (req, res) => res.json({ status: 'ok' }));

app.listen(PORT, () => {
  console.log(`Chatbot server running at http://localhost:${PORT}`);
  console.log('[search-v4] started. Tavily key is ' + (process.env.TAVILY_API_KEY ? 'SET' : 'MISSING'));
});
