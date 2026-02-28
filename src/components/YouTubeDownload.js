import { useMemo, useState } from 'react';
import { getChannelDownloadJob, startChannelDownload } from '../services/youtubeApi';
import './YouTubeDownload.css';

const clamp = (n) => Math.min(100, Math.max(0, n));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const filenameFromResult = (result) => {
  const raw = (result?.channel_title || 'youtube_channel_data')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const base = raw || 'youtube_channel_data';
  return `${base}_${result?.videos_downloaded || 0}_videos.json`;
};

const triggerDownload = (result) => {
  const json = JSON.stringify(result, null, 2);
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filenameFromResult(result);
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
};

export default function YouTubeDownload() {
  const [channelUrl, setChannelUrl] = useState('https://www.youtube.com/@veritasium');
  const [maxVideos, setMaxVideos] = useState(10);
  const [downloading, setDownloading] = useState(false);
  const [progress, setProgress] = useState(0);
  const [statusText, setStatusText] = useState('Idle');
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);

  const safeMaxVideos = useMemo(() => {
    const n = Number.parseInt(maxVideos, 10);
    if (!Number.isFinite(n)) return 10;
    return Math.min(100, Math.max(1, n));
  }, [maxVideos]);

  const handleDownload = async () => {
    setDownloading(true);
    setProgress(0);
    setError('');
    setResult(null);
    setStatusText('Starting download...');

    try {
      const start = await startChannelDownload(channelUrl.trim(), safeMaxVideos);
      const { jobId } = start;
      if (!jobId) throw new Error('Missing job ID from server');

      while (true) {
        const job = await getChannelDownloadJob(jobId);
        setProgress(clamp(job.progress || 0));
        setStatusText(job.message || 'Working...');

        if (job.status === 'done') {
          setResult(job.result);
          setProgress(100);
          setStatusText('Download complete.');
          triggerDownload(job.result);
          break;
        }
        if (job.status === 'error') {
          throw new Error(job.error || 'Download failed');
        }
        await sleep(1000);
      }
    } catch (err) {
      try {
        const parsed = JSON.parse(err.message);
        setError(parsed.error || err.message);
      } catch {
        setError(err.message || 'Failed to download channel data');
      }
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div className="yt-page">
      <div className="yt-card">
        <h2>YouTube Channel Download</h2>
        <p className="yt-subtitle">
          Enter a YouTube channel URL and download metadata for recent videos as JSON.
        </p>

        <label className="yt-label" htmlFor="channel-url">Channel URL</label>
        <input
          id="channel-url"
          className="yt-input"
          type="url"
          value={channelUrl}
          onChange={(e) => setChannelUrl(e.target.value)}
          placeholder="https://www.youtube.com/@veritasium"
          disabled={downloading}
        />

        <label className="yt-label" htmlFor="max-videos">Max videos (1-100)</label>
        <input
          id="max-videos"
          className="yt-input"
          type="number"
          min={1}
          max={100}
          value={maxVideos}
          onChange={(e) => setMaxVideos(e.target.value)}
          disabled={downloading}
        />

        <button
          className="yt-btn"
          type="button"
          disabled={downloading || !channelUrl.trim()}
          onClick={handleDownload}
        >
          {downloading ? 'Downloading...' : 'Download Channel Data'}
        </button>

        <div className="yt-progress-wrap" aria-live="polite">
          <div className="yt-progress-track">
            <div className="yt-progress-fill" style={{ width: `${clamp(progress)}%` }} />
          </div>
          <div className="yt-progress-meta">
            <span>{statusText}</span>
            <span>{Math.round(clamp(progress))}%</span>
          </div>
        </div>

        {error && <p className="yt-error">{error}</p>}

        {result && (
          <div className="yt-result">
            <p>
              Downloaded <strong>{result.videos_downloaded}</strong> videos from{' '}
              <strong>{result.channel_title}</strong>.
            </p>
            <button type="button" className="yt-btn secondary" onClick={() => triggerDownload(result)}>
              Download JSON Again
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
