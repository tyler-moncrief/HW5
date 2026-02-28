import { useRef } from 'react';
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
} from 'recharts';

const formatTick = (value) => {
  try {
    return new Date(value).toLocaleDateString([], { month: 'short', day: 'numeric' });
  } catch {
    return value;
  }
};

function MetricTooltip({ active, payload }) {
  if (!active || !payload?.length) return null;
  const point = payload[0].payload;
  return (
    <div style={{
      background: 'rgba(15, 15, 35, 0.95)',
      border: '1px solid rgba(255,255,255,0.14)',
      borderRadius: 10,
      padding: '0.65rem 0.9rem',
      color: '#fff',
      fontSize: '0.8rem',
    }}>
      <p style={{ margin: 0, fontWeight: 700 }}>{point.title}</p>
      <p style={{ margin: '0.25rem 0 0', color: '#a5b4fc' }}>
        {point.metricField}: <strong>{Number(point.value).toLocaleString()}</strong>
      </p>
      <p style={{ margin: '0.2rem 0 0', opacity: 0.75 }}>{formatTick(point.time)}</p>
    </div>
  );
}

export default function MetricVsTimeChart({
  chart,
  onOpen = null,
  showDownload = false,
  height = 300,
}) {
  const wrapRef = useRef(null);
  if (!chart?.data?.length) return null;

  const downloadSvg = () => {
    const svg = wrapRef.current?.querySelector('svg');
    if (!svg) return;
    const serialized = new XMLSerializer().serializeToString(svg);
    const blob = new Blob([serialized], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `plot_${chart.metricField || 'metric'}_vs_time.svg`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="engagement-chart-wrap" ref={wrapRef}>
      <p className="engagement-chart-label">
        {chart.metricField} vs time
      </p>
      <div
        onClick={() => onOpen?.(chart)}
        style={{ cursor: onOpen ? 'zoom-in' : 'default' }}
      >
        <ResponsiveContainer width="100%" height={height}>
          <LineChart data={chart.data} margin={{ top: 10, right: 16, left: 0, bottom: 44 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.07)" vertical={false} />
            <XAxis
              dataKey="time"
              tickFormatter={formatTick}
              tick={{ fill: 'rgba(255,255,255,0.6)', fontSize: 11 }}
              axisLine={{ stroke: 'rgba(255,255,255,0.14)' }}
              tickLine={false}
              minTickGap={24}
            />
            <YAxis
              tick={{ fill: 'rgba(255,255,255,0.6)', fontSize: 11 }}
              axisLine={false}
              tickLine={false}
            />
            <Tooltip content={<MetricTooltip />} />
            <Line
              type="monotone"
              dataKey="value"
              stroke="#818cf8"
              strokeWidth={2.5}
              dot={{ r: 2.5, fill: '#a5b4fc' }}
              activeDot={{ r: 5 }}
            />
          </LineChart>
        </ResponsiveContainer>
      </div>
      {showDownload && (
        <button
          type="button"
          className="generated-image-download"
          onClick={(e) => {
            e.stopPropagation();
            downloadSvg();
          }}
        >
          Download Plot
        </button>
      )}
    </div>
  );
}
