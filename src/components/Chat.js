import { useState, useEffect, useRef } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { streamChat, chatWithCsvTools, CODE_KEYWORDS, generateImageWithAnchor } from '../services/gemini';
import { parseCsvToRows, executeTool, computeDatasetSummary, enrichWithEngagement, buildSlimCsv } from '../services/csvTools';
import {
  getSessions,
  createSession,
  deleteSession,
  saveMessage,
  loadMessages,
} from '../services/mongoApi';
import EngagementChart from './EngagementChart';
import MetricVsTimeChart from './MetricVsTimeChart';
import './Chat.css';

// ── Helpers ───────────────────────────────────────────────────────────────────

const chatTitle = () => {
  const d = new Date();
  return `Chat · ${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
};

// Encode a string to base64 safely (handles unicode/emoji in tweet text etc.)
const toBase64 = (str) => {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
};

const JSON_STORAGE_KEY = 'chatapp_session_json';

const summarizeJson = (data) => {
  if (!data) return 'No JSON loaded.';
  const topLevelType = Array.isArray(data) ? 'array' : typeof data;
  const topLevelKeys =
    data && typeof data === 'object' && !Array.isArray(data)
      ? Object.keys(data).slice(0, 20)
      : [];
  const videosCount = Array.isArray(data?.videos) ? data.videos.length : null;
  return [
    `Top-level type: ${topLevelType}`,
    topLevelKeys.length ? `Top-level keys: ${topLevelKeys.join(', ')}` : '',
    videosCount !== null ? `videos count: ${videosCount}` : '',
  ]
    .filter(Boolean)
    .join('\n');
};

const loadJsonStore = () => {
  try {
    return JSON.parse(localStorage.getItem(JSON_STORAGE_KEY) || '{}');
  } catch {
    return {};
  }
};

const saveJsonForSession = (sessionId, payload) => {
  if (!sessionId) return;
  const store = loadJsonStore();
  if (payload) {
    store[sessionId] = payload;
  } else {
    delete store[sessionId];
  }
  localStorage.setItem(JSON_STORAGE_KEY, JSON.stringify(store));
};

const loadJsonForSession = (sessionId) => {
  if (!sessionId) return null;
  const store = loadJsonStore();
  return store[sessionId] || null;
};

const normalizeKey = (v) => String(v || '').toLowerCase().replace(/[\s_-]+/g, '');

const resolveObjectKey = (obj, requestedKey) => {
  if (!obj || !requestedKey) return requestedKey;
  if (Object.prototype.hasOwnProperty.call(obj, requestedKey)) return requestedKey;
  const target = normalizeKey(requestedKey);
  return Object.keys(obj).find((k) => normalizeKey(k) === target) || requestedKey;
};

const extractChannelVideos = (jsonData) => {
  if (!jsonData) return [];
  if (Array.isArray(jsonData)) return jsonData;
  if (Array.isArray(jsonData.videos)) return jsonData.videos;
  return [];
};

const parseDurationToSeconds = (value) => {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const s = String(value).trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  const parts = s.split(':').map((p) => Number(p));
  if (parts.some((n) => !Number.isFinite(n))) return null;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return null;
};

const computeNumericStats = (values) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const median =
    sorted.length % 2 === 0
      ? (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2
      : sorted[Math.floor(sorted.length / 2)];
  const variance = values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / values.length;
  return {
    count: values.length,
    mean: Number(mean.toFixed(4)),
    median: Number(median.toFixed(4)),
    std: Number(Math.sqrt(variance).toFixed(4)),
    min: Math.min(...values),
    max: Math.max(...values),
  };
};

const getVideoIdFromUrl = (url) => {
  try {
    const parsed = new URL(url);
    const id = parsed.searchParams.get('v');
    return id || null;
  } catch {
    return null;
  }
};

const ordinalFromQuery = (query) => {
  const q = String(query || '').toLowerCase();
  const numMatch = q.match(/\b(\d+)(st|nd|rd|th)?\b/);
  if (numMatch) return Number.parseInt(numMatch[1], 10);
  const map = {
    first: 1,
    second: 2,
    third: 3,
    fourth: 4,
    fifth: 5,
    sixth: 6,
    seventh: 7,
    eighth: 8,
    ninth: 9,
    tenth: 10,
    last: -1,
  };
  return Object.entries(map).find(([k]) => q.includes(k))?.[1] ?? null;
};

const pickVideoFromQuery = (videos, query) => {
  if (!videos.length) return { video: null, reason: 'No videos available in loaded JSON.' };
  const q = String(query || '').toLowerCase().trim();
  if (!q) return { video: videos[0], reason: 'Defaulted to first video.' };

  if (q.includes('most viewed')) {
    const best = [...videos].sort((a, b) => Number(b.view_count || 0) - Number(a.view_count || 0))[0];
    return { video: best, reason: 'Selected most viewed video.' };
  }

  const ord = ordinalFromQuery(q);
  if (ord) {
    const idx = ord === -1 ? videos.length - 1 : ord - 1;
    if (idx >= 0 && idx < videos.length) {
      return { video: videos[idx], reason: `Selected ${ord === -1 ? 'last' : `${ord}th`} video in list order.` };
    }
  }

  const cleaned = q
    .replace(/\b(play|open|the|a|an|video|please)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return { video: videos[0], reason: 'Selected first video.' };

  const terms = cleaned.split(' ').filter(Boolean);
  const scored = videos
    .map((v) => {
      const hay = `${v.title || ''} ${v.description || ''}`.toLowerCase();
      const score = terms.reduce((acc, t) => (hay.includes(t) ? acc + 1 : acc), 0);
      return { v, score };
    })
    .sort((a, b) => b.score - a.score);
  if (scored[0]?.score > 0) {
    return { video: scored[0].v, reason: 'Matched video by title/description keywords.' };
  }
  return { video: videos[0], reason: 'No strong match; defaulted to first video.' };
};

const parseCSV = (text) => {
  const lines = text.split('\n').filter((l) => l.trim());
  if (!lines.length) return null;
  const headers = lines[0].split(',').map((h) => h.trim().replace(/^"|"$/g, ''));
  const rowCount = lines.length - 1;

  // Short human-readable preview (header + first 5 rows) for context
  const preview = lines.slice(0, 6).join('\n');

  // Full CSV as base64 — avoids ALL string-escaping issues in Python code execution
  // (tweet text with quotes, apostrophes, emojis, etc. all break triple-quoted strings)
  const raw = text.length > 500000 ? text.slice(0, 500000) : text;
  const base64 = toBase64(raw);
  const truncated = text.length > 500000;

  return { headers, rowCount, preview, base64, truncated };
};

// Extract plain text from a message (for history only — never returns base64)
const messageText = (m) => {
  if (m.parts) return m.parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
  return m.content || '';
};

// ── Structured part renderer (code execution responses) ───────────────────────

function StructuredParts({ parts }) {
  return (
    <>
      {parts.map((part, i) => {
        if (part.type === 'text' && part.text?.trim()) {
          return (
            <div key={i} className="part-text">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{part.text}</ReactMarkdown>
            </div>
          );
        }
        if (part.type === 'code') {
          return (
            <div key={i} className="part-code">
              <div className="part-code-header">
                <span className="part-code-lang">
                  {part.language === 'PYTHON' ? 'Python' : part.language}
                </span>
              </div>
              <pre className="part-code-body">
                <code>{part.code}</code>
              </pre>
            </div>
          );
        }
        if (part.type === 'result') {
          const ok = part.outcome === 'OUTCOME_OK';
          return (
            <div key={i} className="part-result">
              <div className="part-result-header">
                <span className={`part-result-badge ${ok ? 'ok' : 'err'}`}>
                  {ok ? '✓ Output' : '✗ Error'}
                </span>
              </div>
              <pre className="part-result-body">{part.output}</pre>
            </div>
          );
        }
        if (part.type === 'image') {
          return (
            <img
              key={i}
              src={`data:${part.mimeType};base64,${part.data}`}
              alt="Generated plot"
              className="part-image"
            />
          );
        }
        return null;
      })}
    </>
  );
}

// ── Main component ────────────────────────────────────────────────────────────

export default function Chat({ user, onLogout }) {
  const username = user?.username || '';
  const firstName = user?.firstName || '';
  const lastName = user?.lastName || '';
  const fullName = `${firstName} ${lastName}`.trim();
  const displayName = fullName || username;

  const [sessions, setSessions] = useState([]);
  const [activeSessionId, setActiveSessionId] = useState(null);
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [images, setImages] = useState([]);
  const [csvContext, setCsvContext] = useState(null);     // pending attachment chip
  const [sessionCsvRows, setSessionCsvRows] = useState(null);    // parsed rows for JS tools
  const [sessionCsvHeaders, setSessionCsvHeaders] = useState(null); // headers for tool routing
  const [csvDataSummary, setCsvDataSummary] = useState(null);    // auto-computed column stats summary
  const [sessionSlimCsv, setSessionSlimCsv] = useState(null);   // key-columns CSV string sent directly to Gemini
  const [jsonContext, setJsonContext] = useState(null); // pending JSON attachment chip
  const [sessionJsonData, setSessionJsonData] = useState(null);
  const [sessionJsonSummary, setSessionJsonSummary] = useState('');
  const [jsonError, setJsonError] = useState('');
  const [lightboxImage, setLightboxImage] = useState(null);
  const [lightboxChart, setLightboxChart] = useState(null);
  const [streaming, setStreaming] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [openMenuId, setOpenMenuId] = useState(null);

  const bottomRef = useRef(null);
  const inputRef = useRef(null);
  const abortRef = useRef(false);
  const fileInputRef = useRef(null);
  // Set to true immediately before setActiveSessionId() is called during a send
  // so the messages useEffect knows to skip the reload (streaming is in progress).
  const justCreatedSessionRef = useRef(false);

  // On login: load sessions from DB; 'new' means an unsaved pending chat
  useEffect(() => {
    const init = async () => {
      const list = await getSessions(username);
      setSessions(list);
      setActiveSessionId('new'); // always start with a fresh empty chat on login
    };
    init();
  }, [username]);

  useEffect(() => {
    if (!activeSessionId || activeSessionId === 'new') {
      setMessages([]);
      return;
    }
    // If a session was just created during an active send, messages are already
    // in state and streaming is in progress — don't wipe them.
    if (justCreatedSessionRef.current) {
      justCreatedSessionRef.current = false;
      return;
    }
    setMessages([]);
    loadMessages(activeSessionId).then(setMessages);
  }, [activeSessionId]);

  useEffect(() => {
    if (!activeSessionId) return;
    const stored = loadJsonForSession(activeSessionId);
    if (stored?.rawText) {
      setSessionJsonData(stored.data || null);
      setSessionJsonSummary(stored.summary || '');
      setJsonContext({
        name: stored.name || 'channel_data.json',
        sizeBytes: stored.sizeBytes || stored.rawText.length,
        rawText: stored.rawText,
        base64: stored.base64 || toBase64(stored.rawText),
        preview: stored.preview || stored.rawText.slice(0, 12000),
      });
    } else {
      setSessionJsonData(null);
      setSessionJsonSummary('');
      setJsonContext(null);
    }
    setJsonError('');
  }, [activeSessionId]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  useEffect(() => {
    if (!openMenuId) return;
    const handler = () => setOpenMenuId(null);
    document.addEventListener('click', handler);
    return () => document.removeEventListener('click', handler);
  }, [openMenuId]);

  // ── Session management ──────────────────────────────────────────────────────

  const handleNewChat = () => {
    setActiveSessionId('new');
    setMessages([]);
    setInput('');
    setImages([]);
    setCsvContext(null);
    setSessionCsvRows(null);
    setSessionCsvHeaders(null);
    setJsonContext(null);
    setSessionJsonData(null);
    setSessionJsonSummary('');
    saveJsonForSession('new', null);
  };

  const handleSelectSession = (sessionId) => {
    if (sessionId === activeSessionId) return;
    setActiveSessionId(sessionId);
    setInput('');
    setImages([]);
    setCsvContext(null);
    setSessionCsvRows(null);
    setSessionCsvHeaders(null);
    setJsonError('');
  };

  const handleDeleteSession = async (sessionId, e) => {
    e.stopPropagation();
    setOpenMenuId(null);
    await deleteSession(sessionId);
    const remaining = sessions.filter((s) => s.id !== sessionId);
    setSessions(remaining);
    if (activeSessionId === sessionId) {
      setActiveSessionId(remaining.length > 0 ? remaining[0].id : 'new');
      setMessages([]);
    }
  };

  // ── File handling ───────────────────────────────────────────────────────────

  const fileToBase64 = (file) =>
    new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result.split(',')[1]);
      r.onerror = reject;
      r.readAsDataURL(file);
    });

  const fileToText = (file) =>
    new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = reject;
      r.readAsText(file);
    });

  const handleDrop = async (e) => {
    e.preventDefault();
    setDragOver(false);
    const files = [...e.dataTransfer.files];

    const csvFiles = files.filter((f) => f.name.endsWith('.csv') || f.type === 'text/csv');
    const jsonFiles = files.filter((f) => f.name.endsWith('.json') || f.type === 'application/json');
    const imageFiles = files.filter((f) => f.type.startsWith('image/'));

    if (csvFiles.length > 0) {
      const file = csvFiles[0];
      const text = await fileToText(file);
      const parsed = parseCSV(text);
      if (parsed) {
        setCsvContext({ name: file.name, ...parsed });
        // Parse rows, add computed engagement col, build summary + slim CSV
        const raw = parseCsvToRows(text);
        const { rows, headers } = enrichWithEngagement(raw.rows, raw.headers);
        setSessionCsvHeaders(headers);
        setSessionCsvRows(rows);
        setCsvDataSummary(computeDatasetSummary(rows, headers));
        setSessionSlimCsv(buildSlimCsv(rows, headers));
      }
    }

    if (jsonFiles.length > 0) {
      const file = jsonFiles[0];
      try {
        const text = await fileToText(file);
        const data = JSON.parse(text);
        const summary = summarizeJson(data);
        const payload = {
          name: file.name,
          sizeBytes: text.length,
          rawText: text,
          preview: text.slice(0, 12000),
          base64: toBase64(text),
          data,
          summary,
        };
        setJsonContext({
          name: payload.name,
          sizeBytes: payload.sizeBytes,
          rawText: payload.rawText,
          preview: payload.preview,
          base64: payload.base64,
        });
        setSessionJsonData(payload.data);
        setSessionJsonSummary(payload.summary);
        setJsonError('');
        saveJsonForSession(activeSessionId || 'new', payload);
      } catch {
        setJsonError('Invalid JSON file. Please upload a valid .json file.');
      }
    }

    if (imageFiles.length > 0) {
      const newImages = await Promise.all(
        imageFiles.map(async (f) => ({
          data: await fileToBase64(f),
          mimeType: f.type,
          name: f.name,
        }))
      );
      setImages((prev) => [...prev, ...newImages]);
    }
  };

  const handleFileSelect = async (e) => {
    const files = [...e.target.files];
    e.target.value = '';

    const csvFiles = files.filter((f) => f.name.endsWith('.csv') || f.type === 'text/csv');
    const jsonFiles = files.filter((f) => f.name.endsWith('.json') || f.type === 'application/json');
    const imageFiles = files.filter((f) => f.type.startsWith('image/'));

    if (csvFiles.length > 0) {
      const text = await fileToText(csvFiles[0]);
      const parsed = parseCSV(text);
      if (parsed) {
        setCsvContext({ name: csvFiles[0].name, ...parsed });
        const raw = parseCsvToRows(text);
        const { rows, headers } = enrichWithEngagement(raw.rows, raw.headers);
        setSessionCsvHeaders(headers);
        setSessionCsvRows(rows);
        setCsvDataSummary(computeDatasetSummary(rows, headers));
        setSessionSlimCsv(buildSlimCsv(rows, headers));
      }
    }
    if (jsonFiles.length > 0) {
      const file = jsonFiles[0];
      try {
        const text = await fileToText(file);
        const data = JSON.parse(text);
        const summary = summarizeJson(data);
        const payload = {
          name: file.name,
          sizeBytes: text.length,
          rawText: text,
          preview: text.slice(0, 12000),
          base64: toBase64(text),
          data,
          summary,
        };
        setJsonContext({
          name: payload.name,
          sizeBytes: payload.sizeBytes,
          rawText: payload.rawText,
          preview: payload.preview,
          base64: payload.base64,
        });
        setSessionJsonData(payload.data);
        setSessionJsonSummary(payload.summary);
        setJsonError('');
        saveJsonForSession(activeSessionId || 'new', payload);
      } catch {
        setJsonError('Invalid JSON file. Please upload a valid .json file.');
      }
    }
    if (imageFiles.length > 0) {
      const newImages = await Promise.all(
        imageFiles.map(async (f) => ({
          data: await fileToBase64(f),
          mimeType: f.type,
          name: f.name,
        }))
      );
      setImages((prev) => [...prev, ...newImages]);
    }
  };

  // ── Stop generation ─────────────────────────────────────────────────────────

  const handlePaste = async (e) => {
    const items = Array.from(e.clipboardData?.items || []);
    const imageItems = items.filter((item) => item.type.startsWith('image/'));
    if (!imageItems.length) return;
    e.preventDefault();
    const newImages = await Promise.all(
      imageItems.map(
        (item) =>
          new Promise((resolve) => {
            const file = item.getAsFile();
            if (!file) return resolve(null);
            const reader = new FileReader();
            reader.onload = () =>
              resolve({ data: reader.result.split(',')[1], mimeType: file.type, name: 'pasted-image' });
            reader.readAsDataURL(file);
          })
      )
    );
    setImages((prev) => [...prev, ...newImages.filter(Boolean)]);
  };

  const handleStop = () => {
    abortRef.current = true;
  };

  // ── Send message ────────────────────────────────────────────────────────────

  const handleSend = async () => {
    const text = input.trim();
    if ((!text && !images.length && !csvContext && !jsonContext) || streaming || !activeSessionId) return;

    // Lazily create the session in DB on the very first message
    let sessionId = activeSessionId;
    if (sessionId === 'new') {
      const title = chatTitle();
      const { id } = await createSession(username, 'lisa', title);
      sessionId = id;
      justCreatedSessionRef.current = true; // tell useEffect to skip the reload
      setActiveSessionId(id);
      setSessions((prev) => [{ id, agent: 'lisa', title, createdAt: new Date().toISOString(), messageCount: 0 }, ...prev]);
      if (jsonContext) {
        const stored = loadJsonForSession('new');
        if (stored) saveJsonForSession(id, stored);
      }
    }

    // ── Routing intent (computed first so we know whether Python/base64 is needed) ──
    // PYTHON_ONLY = things the client tools genuinely cannot produce
    const PYTHON_ONLY_KEYWORDS = /\b(regression|scatter|histogram|seaborn|matplotlib|numpy|time.?series|heatmap|box.?plot|violin|distribut|linear.?model|logistic|forecast|trend.?line)\b/i;
    const IMAGE_GEN_KEYWORDS = /\b(generate|create|make|design|draw|render)\b[\s\S]*\b(image|picture|art|poster|logo|illustration|thumbnail)\b/i;
    const PLOT_TIME_KEYWORDS = /\b(plot|chart|graph|visuali[sz]e|show)\b[\s\S]*\b(time|over time|timeline|date)\b/i;
    const PLAY_VIDEO_KEYWORDS = /\b(play|open)\b[\s\S]*\b(video)\b/i;
    const JSON_STATS_KEYWORDS = /\b(stat|stats|statistics|average|mean|median|std|standard deviation|distribution|min|max)\b/i;
    const wantPythonOnly = PYTHON_ONLY_KEYWORDS.test(text);
    const wantCode = CODE_KEYWORDS.test(text) && !sessionCsvRows;
    const wantImageGeneration = IMAGE_GEN_KEYWORDS.test(text || '');
    const wantMetricVsTimePlot = PLOT_TIME_KEYWORDS.test(text || '');
    const wantPlayVideo = PLAY_VIDEO_KEYWORDS.test(text || '');
    const wantJsonStats = JSON_STATS_KEYWORDS.test(text || '');
    const capturedCsv = csvContext;
    const capturedJson = jsonContext;
    // Base64 is only worth sending when Gemini will actually run Python
    const needsBase64 = !!capturedCsv && wantPythonOnly;
    // Mode selection:
    //   useTools        — CSV loaded + no Python needed → client-side JS tools (free, fast)
    //   useCodeExecution — Python explicitly needed (regression, histogram, etc.)
    //   else            — Google Search streaming (also used for "tell me about this file")
    const useTools =
      ((!!sessionCsvRows && !wantPythonOnly && !wantCode && !capturedCsv) ||
        wantImageGeneration ||
        (!!sessionJsonData && (wantMetricVsTimePlot || wantPlayVideo || wantJsonStats)));
    const useCodeExecution = wantPythonOnly || wantCode;

    // ── Build prompt ─────────────────────────────────────────────────────────
    // sessionSummary: auto-computed column stats, included with every message
    const sessionSummary = csvDataSummary || '';
    const userContextBlock = `[User profile]
Username: ${username}
First Name: ${firstName || '(unknown)'}
Last Name: ${lastName || '(unknown)'}
Display Name: ${displayName}

Use this profile context when you respond.`;
    // slimCsv: key columns only (text, type, metrics, engagement) as plain readable CSV
    // ~6-10k tokens — Gemini reads it directly so it can answer from context or call tools
    const slimCsvBlock = sessionSlimCsv
      ? `\n\nFull dataset (key columns):\n\`\`\`csv\n${sessionSlimCsv}\n\`\`\``
      : '';

    const jsonSummaryBlock = sessionJsonSummary
      ? `[JSON file loaded]\n${sessionJsonSummary}\n\n`
      : '';
    const jsonPrefix = capturedJson
      ? useCodeExecution
        ? `[JSON File: "${capturedJson.name}" | ${capturedJson.sizeBytes} chars]

${jsonSummaryBlock}
IMPORTANT — to load the full JSON in Python use:
\`\`\`python
import json, base64
data = json.loads(base64.b64decode("${capturedJson.base64}").decode("utf-8"))
\`\`\`

---

`
        : `[JSON File: "${capturedJson.name}" | ${capturedJson.sizeBytes} chars]

${jsonSummaryBlock}Preview:
\`\`\`json
${capturedJson.preview}
\`\`\`

---

`
      : sessionJsonSummary
      ? `[JSON file loaded]\n${sessionJsonSummary}\n\n---\n\n`
      : '';

    const csvPrefix = capturedCsv
      ? needsBase64
        // Python path: send base64 so Gemini can load it with pandas
        ? `[CSV File: "${capturedCsv.name}" | ${capturedCsv.rowCount} rows | Columns: ${capturedCsv.headers.join(', ')}]

${sessionSummary}${slimCsvBlock}

IMPORTANT — to load the full data in Python use this exact pattern:
\`\`\`python
import pandas as pd, io, base64
df = pd.read_csv(io.BytesIO(base64.b64decode("${capturedCsv.base64}")))
\`\`\`

---

`
        // Standard path: plain CSV text — no encoding needed
        : `[CSV File: "${capturedCsv.name}" | ${capturedCsv.rowCount} rows | Columns: ${capturedCsv.headers.join(', ')}]

${sessionSummary}${slimCsvBlock}

---

`
      : sessionSummary
      ? `[CSV columns: ${sessionCsvHeaders?.join(', ')}]\n\n${sessionSummary}\n\n---\n\n`
      : '';

    // userContent  — displayed in bubble and stored in MongoDB (never contains base64)
    // promptForGemini — sent to the Gemini API (may contain the full prefix)
    const userContent = text || (images.length ? '(Image)' : capturedJson ? '(JSON attached)' : '(CSV attached)');
    const promptForGemini =
      `${userContextBlock}\n\n` +
      csvPrefix +
      jsonPrefix +
      (text ||
        (images.length
          ? 'What do you see in this image?'
          : capturedJson
          ? 'Please analyze this JSON data.'
          : 'Please analyze this CSV data.'));

    const userMsg = {
      id: `u-${Date.now()}`,
      role: 'user',
      content: userContent,
      timestamp: new Date().toISOString(),
      images: [...images],
      csvName: capturedCsv?.name || null,
      jsonName: capturedJson?.name || null,
    };

    setMessages((m) => [...m, userMsg]);
    setInput('');
    const capturedImages = [...images];
    setImages([]);
    setCsvContext(null);
    setJsonContext(null);
    setStreaming(true);

    // Store display text only — base64 is never persisted
    await saveMessage(sessionId, 'user', userContent, capturedImages.length ? capturedImages : null);

    const imageParts = capturedImages.map((img) => ({ mimeType: img.mimeType, data: img.data }));

    // History: plain display text only — session summary handles CSV context on every message
    const history = messages
      .filter((m) => m.role === 'user' || m.role === 'model')
      .map((m) => ({ role: m.role, content: m.content || messageText(m) }));

    const assistantId = `a-${Date.now()}`;
    setMessages((m) => [
      ...m,
      { id: assistantId, role: 'model', content: '', timestamp: new Date().toISOString() },
    ]);

    abortRef.current = false;

    let fullContent = '';
    let groundingData = null;
    let structuredParts = null;
    let toolCharts = [];
    let toolCalls = [];
    let generatedImages = [];

    try {
      if (useTools) {
        // ── Function-calling path: Gemini picks tool + args, JS executes ──────
        console.log('[Chat] useTools=true | rows:', sessionCsvRows.length, '| headers:', sessionCsvHeaders);
        const {
          text: answer,
          charts: returnedCharts,
          toolCalls: returnedCalls,
          generatedImages: returnedGeneratedImages,
        } = await chatWithCsvTools(
          history,
          promptForGemini,
          sessionCsvHeaders,
          { username, firstName, lastName, displayName },
          async (toolName, args) => {
            if (toolName === 'generateImage') {
              const anchorImage = capturedImages[0] || null;
              const generated = await generateImageWithAnchor(args?.prompt || text, anchorImage);
              return {
                _generatedImage: generated,
              };
            }
            if (toolName === 'plot_metric_vs_time') {
              const videos = extractChannelVideos(sessionJsonData);
              if (!videos.length) {
                return { error: 'No channel JSON videos found. Upload a channel JSON file first.' };
              }
              const requestedMetric = args?.metric || args?.field || args?.column;
              const sample = videos.find((v) => v && typeof v === 'object') || {};
              const metricField = resolveObjectKey(sample, requestedMetric);
              const parsed = videos
                .map((v) => {
                  const dateRaw = v.release_date || v.releaseDate || v.published_at || v.publishedAt || v.upload_date;
                  const t = Date.parse(dateRaw);
                  const rawVal = Number(v[metricField]);
                  if (!Number.isFinite(t) || !Number.isFinite(rawVal)) return null;
                  return {
                    time: new Date(t).toISOString(),
                    value: rawVal,
                    title: v.title || 'Untitled video',
                    metricField,
                    video_url: v.video_url || v.url || '',
                  };
                })
                .filter(Boolean)
                .sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
              if (!parsed.length) {
                return {
                  error:
                    `Could not build plot for metric "${requestedMetric}". ` +
                    'Ensure it is a numeric field such as view_count, like_count, or comment_count.',
                };
              }
              return {
                _chartType: 'metric_vs_time',
                metricField,
                data: parsed,
              };
            }
            if (toolName === 'play_video') {
              const videos = extractChannelVideos(sessionJsonData);
              const { video, reason } = pickVideoFromQuery(videos, args?.query || text);
              if (!video) return { error: reason || 'No matching video found.' };
              const videoUrl = video.video_url || video.url || '';
              const id = getVideoIdFromUrl(videoUrl);
              const thumbnailUrl =
                video.thumbnail ||
                video.thumbnail_url ||
                (id ? `https://img.youtube.com/vi/${id}/hqdefault.jpg` : null);
              return {
                _videoCard: {
                  title: video.title || 'Untitled video',
                  thumbnailUrl,
                  videoUrl,
                  reason,
                  viewCount: Number(video.view_count || 0),
                },
              };
            }
            if (toolName === 'compute_stats_json') {
              const videos = extractChannelVideos(sessionJsonData);
              if (!videos.length) {
                return { error: 'No channel JSON videos found. Upload a channel JSON file first.' };
              }
              const requestedField = args?.field || args?.column || args?.metric;
              const sample = videos.find((v) => v && typeof v === 'object') || {};
              const resolvedField = resolveObjectKey(sample, requestedField);
              const values = videos
                .map((v) => {
                  if (normalizeKey(resolvedField) === 'duration') {
                    return parseDurationToSeconds(v[resolvedField] ?? v.duration);
                  }
                  const n = Number(v[resolvedField]);
                  return Number.isFinite(n) ? n : null;
                })
                .filter((n) => Number.isFinite(n));
              const stats = computeNumericStats(values);
              if (!stats) {
                return {
                  error:
                    `No numeric values found for field "${requestedField}". ` +
                    'Try a numeric field like view_count, like_count, comment_count, or duration.',
                };
              }
              return {
                field: resolvedField,
                ...(normalizeKey(resolvedField) === 'duration' ? { unit: 'seconds' } : {}),
                ...stats,
              };
            }
            return executeTool(toolName, args, sessionCsvRows || []);
          }
        );
        fullContent = answer;
        toolCharts = returnedCharts || [];
        toolCalls = returnedCalls || [];
        generatedImages = returnedGeneratedImages || [];
        console.log('[Chat] returnedCharts:', JSON.stringify(toolCharts));
        console.log('[Chat] toolCalls:', toolCalls.map((t) => t.name));
        setMessages((m) =>
          m.map((msg) =>
            msg.id === assistantId
              ? {
                  ...msg,
                  content: fullContent,
                  charts: toolCharts.length ? toolCharts : undefined,
                  toolCalls: toolCalls.length ? toolCalls : undefined,
                  generatedImages: generatedImages.length ? generatedImages : undefined,
                }
              : msg
          )
        );
      } else {
        // ── Streaming path: code execution or search ─────────────────────────
        for await (const chunk of streamChat(
          history,
          promptForGemini,
          imageParts,
          useCodeExecution,
          { username, firstName, lastName, displayName }
        )) {
          if (abortRef.current) break;
          if (chunk.type === 'text') {
            fullContent += chunk.text;
            setMessages((m) =>
              m.map((msg) => (msg.id === assistantId ? { ...msg, content: fullContent } : msg))
            );
          } else if (chunk.type === 'fullResponse') {
            structuredParts = chunk.parts;
            setMessages((m) =>
              m.map((msg) =>
                msg.id === assistantId ? { ...msg, content: '', parts: structuredParts } : msg
              )
            );
          } else if (chunk.type === 'grounding') {
            groundingData = chunk.data;
          }
        }
      }
    } catch (err) {
      const errText = `Error: ${err.message}`;
      setMessages((m) =>
        m.map((msg) => (msg.id === assistantId ? { ...msg, content: errText } : msg))
      );
      fullContent = errText;
    }

    if (groundingData) {
      setMessages((m) =>
        m.map((msg) => (msg.id === assistantId ? { ...msg, grounding: groundingData } : msg))
      );
    }

    // Save plain text + any tool charts to DB
    const savedContent = structuredParts
      ? structuredParts.filter((p) => p.type === 'text').map((p) => p.text).join('\n')
      : fullContent;
    await saveMessage(
      sessionId,
      'model',
      savedContent,
      null,
      toolCharts.length ? toolCharts : null,
      toolCalls.length ? toolCalls : null
    );

    setSessions((prev) =>
      prev.map((s) => (s.id === sessionId ? { ...s, messageCount: s.messageCount + 2 } : s))
    );

    setStreaming(false);
    inputRef.current?.focus();
  };

  const removeImage = (i) => setImages((prev) => prev.filter((_, idx) => idx !== i));
  const toImageDataUrl = (img) => `data:${img.mimeType};base64,${img.data}`;
  const downloadGeneratedImage = (img, idx = 1) => {
    const link = document.createElement('a');
    link.href = toImageDataUrl(img);
    link.download = `generated-image-${idx}.png`;
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  const activeSession = sessions.find((s) => s.id === activeSessionId);

  const formatDate = (dateStr) => {
    const d = new Date(dateStr);
    const diffDays = Math.floor((Date.now() - d) / 86400000);
    const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (diffDays === 0) return `Today · ${time}`;
    if (diffDays === 1) return `Yesterday · ${time}`;
    return `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} · ${time}`;
  };

  // ── Render ──────────────────────────────────────────────────────────────────

  return (
    <div className="chat-layout">
      {/* ── Sidebar ──────────────────────────────── */}
      <aside className="chat-sidebar">
        <div className="sidebar-top">
          <h1 className="sidebar-title">Chat</h1>
          <button className="new-chat-btn" onClick={handleNewChat}>
            + New Chat
          </button>
        </div>

        <div className="sidebar-sessions">
          {sessions.map((session) => (
            <div
              key={session.id}
              className={`sidebar-session${session.id === activeSessionId ? ' active' : ''}`}
              onClick={() => handleSelectSession(session.id)}
            >
              <div className="sidebar-session-info">
                <span className="sidebar-session-title">{session.title}</span>
                <span className="sidebar-session-date">{formatDate(session.createdAt)}</span>
              </div>
              <div
                className="sidebar-session-menu"
                onClick={(e) => {
                  e.stopPropagation();
                  setOpenMenuId(openMenuId === session.id ? null : session.id);
                }}
              >
                <span className="three-dots">⋮</span>
                {openMenuId === session.id && (
                  <div className="session-dropdown">
                    <button
                      className="session-delete-btn"
                      onClick={(e) => handleDeleteSession(session.id, e)}
                    >
                      Delete
                    </button>
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>

        <div className="sidebar-footer">
          <span className="sidebar-username">{displayName}</span>
          <button onClick={onLogout} className="sidebar-logout">
            Log out
          </button>
        </div>
      </aside>

      {/* ── Main chat area ───────────────────────── */}
      <div className="chat-main">
        <>
        <header className="chat-header">
          <h2 className="chat-header-title">{activeSession?.title ?? 'New Chat'}</h2>
        </header>

        <div
          className={`chat-messages${dragOver ? ' drag-over' : ''}`}
          onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
          onDragLeave={() => setDragOver(false)}
          onDrop={handleDrop}
        >
          {messages.map((m) => (
            <div key={m.id} className={`chat-msg ${m.role}`}>
              <div className="chat-msg-meta">
                <span className="chat-msg-role">{m.role === 'user' ? displayName : 'Lisa'}</span>
                <span className="chat-msg-time">
                  {new Date(m.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </span>
              </div>

              {/* CSV badge on user messages */}
              {m.csvName && (
                <div className="msg-csv-badge">
                  📄 {m.csvName}
                </div>
              )}
              {m.jsonName && (
                <div className="msg-csv-badge">
                  🧩 {m.jsonName}
                </div>
              )}

              {/* Image attachments */}
              {m.images?.length > 0 && (
                <div className="chat-msg-images">
                  {m.images.map((img, i) => (
                    <img key={i} src={`data:${img.mimeType};base64,${img.data}`} alt="" className="chat-msg-thumb" />
                  ))}
                </div>
              )}

              {/* Message body */}
              <div className="chat-msg-content">
                {m.role === 'model' ? (
                  m.parts ? (
                    <StructuredParts parts={m.parts} />
                  ) : m.content ? (
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>{m.content}</ReactMarkdown>
                  ) : (
                    <span className="thinking-dots">
                      <span /><span /><span />
                    </span>
                  )
                ) : (
                  m.content
                )}
              </div>

              {/* Tool calls log */}
              {m.toolCalls?.length > 0 && (
                <details className="tool-calls-details">
                  <summary className="tool-calls-summary">
                    🔧 {m.toolCalls.length} tool{m.toolCalls.length > 1 ? 's' : ''} used
                  </summary>
                  <div className="tool-calls-list">
                    {m.toolCalls.map((tc, i) => (
                      <div key={i} className="tool-call-item">
                        <span className="tool-call-name">{tc.name}</span>
                        <span className="tool-call-args">{JSON.stringify(tc.args)}</span>
                        {tc.result && !tc.result._chartType && (
                          <span className="tool-call-result">
                            → {JSON.stringify(tc.result).slice(0, 200)}
                            {JSON.stringify(tc.result).length > 200 ? '…' : ''}
                          </span>
                        )}
                        {tc.result?._chartType && (
                          <span className="tool-call-result">→ rendered chart</span>
                        )}
                      </div>
                    ))}
                  </div>
                </details>
              )}

              {m.toolCalls?.some((tc) => tc.result?._videoCard) && (
                <div className="video-cards-wrap">
                  {m.toolCalls
                    .filter((tc) => tc.result?._videoCard)
                    .map((tc, vi) => (
                      <a
                        key={vi}
                        className="video-card"
                        href={tc.result._videoCard.videoUrl}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {tc.result._videoCard.thumbnailUrl && (
                          <img
                            src={tc.result._videoCard.thumbnailUrl}
                            alt={tc.result._videoCard.title}
                            className="video-card-thumb"
                          />
                        )}
                        <div className="video-card-body">
                          <div className="video-card-title">{tc.result._videoCard.title}</div>
                          <div className="video-card-meta">
                            {tc.result._videoCard.reason}
                            {tc.result._videoCard.viewCount
                              ? ` · ${Number(tc.result._videoCard.viewCount).toLocaleString()} views`
                              : ''}
                          </div>
                        </div>
                      </a>
                    ))}
                </div>
              )}

              {m.generatedImages?.length > 0 && (
                <div className="generated-images-wrap">
                  {m.generatedImages.map((img, gi) => (
                    <div key={gi} className="generated-image-card">
                      <img
                        src={toImageDataUrl(img)}
                        alt={`Generated ${gi + 1}`}
                        className="generated-image"
                        onClick={() => setLightboxImage(img)}
                      />
                      <button
                        type="button"
                        className="generated-image-download"
                        onClick={() => downloadGeneratedImage(img, gi + 1)}
                      >
                        Download
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {/* Engagement charts from tool calls */}
              {m.charts?.map((chart, ci) =>
                chart._chartType === 'engagement' ? (
                  <EngagementChart
                    key={ci}
                    data={chart.data}
                    metricColumn={chart.metricColumn}
                  />
                ) : chart._chartType === 'metric_vs_time' ? (
                  <MetricVsTimeChart
                    key={ci}
                    chart={chart}
                    onOpen={() => setLightboxChart(chart)}
                    showDownload={false}
                    height={290}
                  />
                ) : null
              )}

              {/* Search sources */}
              {m.grounding?.groundingChunks?.length > 0 && (
                <div className="chat-msg-sources">
                  <span className="sources-label">Sources</span>
                  <div className="sources-list">
                    {m.grounding.groundingChunks.map((chunk, i) =>
                      chunk.web ? (
                        <a key={i} href={chunk.web.uri} target="_blank" rel="noreferrer" className="source-link">
                          {chunk.web.title || chunk.web.uri}
                        </a>
                      ) : null
                    )}
                  </div>
                  {m.grounding.webSearchQueries?.length > 0 && (
                    <div className="sources-queries">
                      Searched: {m.grounding.webSearchQueries.join(' · ')}
                    </div>
                  )}
                </div>
              )}
            </div>
          ))}
          <div ref={bottomRef} />
        </div>

        {dragOver && <div className="chat-drop-overlay">Drop CSV, JSON, or images here</div>}

        {/* ── Input area ── */}
        <div className="chat-input-area">
          {/* CSV chip */}
          {csvContext && (
            <div className="csv-chip">
              <span className="csv-chip-icon">📄</span>
              <span className="csv-chip-name">{csvContext.name}</span>
              <span className="csv-chip-meta">
                {csvContext.rowCount} rows · {csvContext.headers.length} cols
              </span>
              <button className="csv-chip-remove" onClick={() => setCsvContext(null)} aria-label="Remove CSV">×</button>
            </div>
          )}
          {jsonContext && (
            <div className="csv-chip">
              <span className="csv-chip-icon">🧩</span>
              <span className="csv-chip-name">{jsonContext.name}</span>
              <span className="csv-chip-meta">{Math.round((jsonContext.sizeBytes || 0) / 1024)} KB</span>
              <button
                className="csv-chip-remove"
                onClick={() => {
                  setJsonContext(null);
                  setSessionJsonData(null);
                  setSessionJsonSummary('');
                  saveJsonForSession(activeSessionId || 'new', null);
                }}
                aria-label="Remove JSON"
              >
                ×
              </button>
            </div>
          )}
          {jsonError && <div className="auth-error">{jsonError}</div>}

          {/* Image previews */}
          {images.length > 0 && (
            <div className="chat-image-previews">
              {images.map((img, i) => (
                <div key={i} className="chat-img-preview">
                  <img src={`data:${img.mimeType};base64,${img.data}`} alt="" />
                  <button type="button" onClick={() => removeImage(i)} aria-label="Remove">×</button>
                </div>
              ))}
            </div>
          )}

          {/* Hidden file picker */}
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*,.csv,text/csv,.json,application/json"
            multiple
            style={{ display: 'none' }}
            onChange={handleFileSelect}
          />

          <div className="chat-input-row">
            <button
              type="button"
              className="attach-btn"
              onClick={() => fileInputRef.current?.click()}
              disabled={streaming}
              title="Attach image or CSV"
            >
              📎
            </button>
            <input
              ref={inputRef}
              type="text"
              placeholder="Ask a question, request analysis, or write & run code…"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && !e.shiftKey && handleSend()}
              onPaste={handlePaste}
              disabled={streaming}
            />
            {streaming ? (
              <button onClick={handleStop} className="stop-btn">
                ■ Stop
              </button>
            ) : (
              <button
                onClick={handleSend}
                disabled={!input.trim() && !images.length && !csvContext && !jsonContext}
              >
                Send
              </button>
            )}
          </div>
        </div>
        {lightboxChart && (
          <div className="image-lightbox" onClick={() => setLightboxChart(null)}>
            <div className="image-lightbox-inner chart-lightbox-inner" onClick={(e) => e.stopPropagation()}>
              <MetricVsTimeChart
                chart={lightboxChart}
                showDownload
                height={460}
              />
              <div className="image-lightbox-actions">
                <button type="button" onClick={() => setLightboxChart(null)}>
                  Close
                </button>
              </div>
            </div>
          </div>
        )}
        {lightboxImage && (
          <div className="image-lightbox" onClick={() => setLightboxImage(null)}>
            <div className="image-lightbox-inner" onClick={(e) => e.stopPropagation()}>
              <img src={toImageDataUrl(lightboxImage)} alt="Generated enlarged" />
              <div className="image-lightbox-actions">
                <button type="button" onClick={() => downloadGeneratedImage(lightboxImage, 1)}>
                  Download
                </button>
                <button type="button" onClick={() => setLightboxImage(null)}>
                  Close
                </button>
              </div>
            </div>
          </div>
        )}
        </>
      </div>
    </div>
  );
}
