const counters = new Map<string, number>();
const histBuckets = [50, 100, 200, 300, 500, 1000, 2000, 5000];
const latency = new Map<string, number[]>();

export function inc(name: string, labels: Record<string, string> = {}, by = 1): void {
  const key = `${name}{${Object.entries(labels).map(([k, v]) => `${k}="${v}"`).join(',')}}`;
  counters.set(key, (counters.get(key) ?? 0) + by);
}

export function observeLatency(name: string, ms: number): void {
  const arr = latency.get(name) ?? [];
  arr.push(ms);
  if (arr.length > 2000) arr.shift();
  latency.set(name, arr);
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round(sorted[idx]!);
}

/** Prometheus text exposition for internal monitoring. Never exposes employee data. */
export function renderMetrics(): string {
  const lines: string[] = ['# HELP hrms_http_request_duration_ms HTTP request latency', '# TYPE hrms_http_request_duration_ms histogram'];
  for (const [name, values] of latency) {
    for (const b of histBuckets) {
      lines.push(`hrms_http_request_duration_ms_bucket{name="${name}",le="${b}"} ${values.filter((v) => v <= b).length}`);
    }
    lines.push(`hrms_http_request_duration_ms_bucket{name="${name}",le="+Inf"} ${values.length}`);
    lines.push(`hrms_http_request_duration_ms_p95{name="${name}"} ${percentile(values, 95)}`);
    lines.push(`hrms_http_request_duration_ms_p99{name="${name}"} ${percentile(values, 99)}`);
  }
  for (const [key, value] of counters) lines.push(`${key} ${value}`);
  return lines.join('\n') + '\n';
}
