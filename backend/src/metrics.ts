import { NextFunction, Request, Response } from 'express';

type RequestMetric = { count: number; seconds: number };
const requests = new Map<string, RequestMetric>();

/** Record request counts and duration totals with bounded route labels. */
export function collectHttpMetrics(req: Request, res: Response, next: NextFunction): void {
  const startedAt = process.hrtime.bigint();
  res.on('finish', () => {
    const route = `${req.baseUrl}${req.route?.path ?? req.path}`;
    const key = `${req.method}|${route}|${res.statusCode}`;
    const metric = requests.get(key) ?? { count: 0, seconds: 0 };
    metric.count += 1;
    metric.seconds += Number(process.hrtime.bigint() - startedAt) / 1e9;
    requests.set(key, metric);
  });
  next();
}

/** Return request counters in Prometheus text exposition format. */
export function renderMetrics(): string {
  const lines = ['# HELP chat_http_requests_total Total completed HTTP requests.', '# TYPE chat_http_requests_total counter'];
  const durationLines = ['# HELP chat_http_request_duration_seconds Request duration summary.', '# TYPE chat_http_request_duration_seconds summary'];
  for (const [key, metric] of requests) {
    const [method, route, status] = key.split('|');
    const labels = `method="${method}",route="${route.replaceAll('"', '\\"')}",status="${status}"`;
    lines.push(`chat_http_requests_total{${labels}} ${metric.count}`);
    durationLines.push(`chat_http_request_duration_seconds_count{${labels}} ${metric.count}`);
    durationLines.push(`chat_http_request_duration_seconds_sum{${labels}} ${metric.seconds}`);
  }
  return [...lines, ...durationLines, ''].join('\n');
}
