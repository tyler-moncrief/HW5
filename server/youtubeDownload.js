const { randomUUID } = require('crypto');
const fs = require('fs');
const path = require('path');
const YTDlpWrap = require('yt-dlp-wrap').default;
const { YoutubeTranscript } = require('youtube-transcript');

const jobs = new Map();
const ytDlpBinaryPath = path.join(__dirname, 'bin', process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
const ytDlp = new YTDlpWrap(ytDlpBinaryPath);

let ytDlpReady = null;

const ensureYtDlpBinary = async () => {
  if (ytDlpReady) return ytDlpReady;
  ytDlpReady = (async () => {
    if (!fs.existsSync(ytDlpBinaryPath)) {
      fs.mkdirSync(path.dirname(ytDlpBinaryPath), { recursive: true });
      await YTDlpWrap.downloadFromGithub(ytDlpBinaryPath);
      fs.chmodSync(ytDlpBinaryPath, 0o755);
    }
    return ytDlpBinaryPath;
  })();
  return ytDlpReady;
};

const runYtDlpJson = async (args) => {
  await ensureYtDlpBinary();
  const stdout = await ytDlp.execPromise(args);
  return JSON.parse(stdout);
};

const clampMaxVideos = (value) => {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return 10;
  return Math.min(100, Math.max(1, n));
};

const toIsoDate = (uploadDate, timestamp) => {
  if (uploadDate && /^\d{8}$/.test(String(uploadDate))) {
    const s = String(uploadDate);
    return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  }
  if (Number.isFinite(timestamp)) {
    return new Date(timestamp * 1000).toISOString();
  }
  return null;
};

const asNumberOrNull = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

const validateChannelUrl = (url) => {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (!parsed.hostname.includes('youtube.com')) return false;
    return (
      parsed.pathname.startsWith('/@') ||
      parsed.pathname.startsWith('/channel/') ||
      parsed.pathname.startsWith('/c/') ||
      parsed.pathname.startsWith('/user/')
    );
  } catch {
    return false;
  }
};

const fetchTranscriptText = async (videoId) => {
  try {
    const items = await YoutubeTranscript.fetchTranscript(videoId);
    const text = items.map((item) => item.text).join(' ').replace(/\s+/g, ' ').trim();
    return text || null;
  } catch {
    return null;
  }
};

const fetchChannelEntries = async (channelUrl, maxVideos) => {
  const videosUrl = `${String(channelUrl).replace(/\/+$/, '')}/videos`;
  const channelInfo = await runYtDlpJson([
    videosUrl,
    '--dump-single-json',
    '--flat-playlist',
    '--playlist-end',
    String(maxVideos),
    '--skip-download',
    '--no-warnings',
    '--ignore-errors',
  ]);
  const entries = Array.isArray(channelInfo.entries) ? channelInfo.entries.slice(0, maxVideos) : [];
  return {
    channelTitle: channelInfo.channel || channelInfo.uploader || channelInfo.title || 'YouTube Channel',
    entries,
  };
};

const fetchVideoDetails = async (videoId) => {
  const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
  try {
    return await runYtDlpJson([
      watchUrl,
      '--dump-single-json',
      '--skip-download',
      '--no-warnings',
      '--ignore-errors',
    ]);
  } catch {
    return null;
  }
};

const extractVideoId = (entry) => {
  const id = String(entry?.id || '');
  if (/^[a-zA-Z0-9_-]{11}$/.test(id)) return id;

  const maybeUrl = String(entry?.url || entry?.webpage_url || '');
  if (maybeUrl.includes('watch?v=')) {
    try {
      const parsed = new URL(maybeUrl);
      const v = parsed.searchParams.get('v');
      if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;
    } catch {
      // Ignore parse errors and fall through.
    }
  }
  return null;
};

const shapeVideo = (info, transcript) => ({
  title: info.title || '',
  description: info.description || '',
  transcript: transcript || null,
  duration: info.durationString || info.duration_string || asNumberOrNull(info.duration),
  release_date: toIsoDate(info.uploadDate || info.upload_date, asNumberOrNull(info.timestamp)),
  view_count: asNumberOrNull(info.viewCount || info.view_count),
  like_count: asNumberOrNull(info.likeCount || info.like_count),
  comment_count: asNumberOrNull(info.commentCount || info.comment_count),
  video_url: info.webpageUrl || info.webpage_url || info.originalUrl || info.original_url || null,
});

async function downloadChannelData(channelUrl, maxVideos, onProgress = () => {}) {
  const safeMaxVideos = clampMaxVideos(maxVideos);
  onProgress({ progress: 2, current: 0, total: safeMaxVideos, message: 'Loading channel videos...' });

  const { channelTitle, entries } = await fetchChannelEntries(channelUrl, safeMaxVideos);
  const total = entries.length;
  const videos = [];

  for (let i = 0; i < total; i += 1) {
    const entry = entries[i];
    const videoId = extractVideoId(entry);
    if (!videoId) continue;

    onProgress({
      progress: Math.min(95, 5 + Math.round(((i + 1) / Math.max(1, total)) * 90)),
      current: i + 1,
      total,
      message: `Downloading video ${i + 1} of ${total}...`,
    });

    const [details, transcript] = await Promise.all([
      fetchVideoDetails(videoId),
      fetchTranscriptText(videoId),
    ]);
    if (!details) continue;
    videos.push(shapeVideo(details, transcript));
  }

  const result = {
    channel_url: channelUrl,
    channel_title: channelTitle,
    downloaded_at: new Date().toISOString(),
    max_videos_requested: safeMaxVideos,
    videos_downloaded: videos.length,
    videos,
  };

  onProgress({ progress: 100, current: total, total, message: 'Download complete.' });
  return result;
}

function startChannelDownloadJob(channelUrl, maxVideos) {
  const id = randomUUID();
  const safeMaxVideos = clampMaxVideos(maxVideos);
  const job = {
    id,
    status: 'running',
    progress: 0,
    current: 0,
    total: safeMaxVideos,
    message: 'Queued...',
    result: null,
    error: null,
    startedAt: new Date().toISOString(),
    completedAt: null,
  };
  jobs.set(id, job);

  (async () => {
    try {
      const result = await downloadChannelData(channelUrl, safeMaxVideos, (update) => {
        Object.assign(job, update);
      });
      job.status = 'done';
      job.result = result;
      job.completedAt = new Date().toISOString();
    } catch (err) {
      job.status = 'error';
      job.error = err.message || 'Failed to download channel data';
      job.completedAt = new Date().toISOString();
    }
  })();

  return id;
}

function getChannelDownloadJob(jobId) {
  return jobs.get(jobId) || null;
}

module.exports = {
  clampMaxVideos,
  validateChannelUrl,
  startChannelDownloadJob,
  getChannelDownloadJob,
  downloadChannelData,
};
