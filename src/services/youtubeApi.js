const API = process.env.REACT_APP_API_URL || '';

const api = async (path, options = {}) => {
  const res = await fetch(`${API}${path}`, {
    headers: { 'Content-Type': 'application/json', ...options.headers },
    ...options,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(text || res.statusText);
  return text ? JSON.parse(text) : {};
};

export const startChannelDownload = (channelUrl, maxVideos) =>
  api('/api/youtube/channel-download', {
    method: 'POST',
    body: JSON.stringify({ channelUrl, maxVideos }),
  });

export const getChannelDownloadJob = (jobId) =>
  api(`/api/youtube/channel-download/${encodeURIComponent(jobId)}`);
