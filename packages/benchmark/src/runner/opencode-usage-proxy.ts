import http, { type IncomingHttpHeaders } from "node:http";
import { URL } from "node:url";

export interface OpenCodeUsageProxyHandle {
  port: number;
  baseUrl: string;
  targetBaseUrl: string;
  snapshot(): OpenCodeUsageProxyMetrics;
  stop(): Promise<void>;
}

export interface OpenCodeUsageProxyMetrics {
  llmCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheWriteInputTokens: number;
  requests: OpenCodeUsageProxyRequestMetric[];
}

export interface OpenCodeUsageProxyRequestMetric {
  method: string;
  path: string;
  statusCode: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheWriteInputTokens: number;
}

export interface LaunchOpenCodeUsageProxyInput {
  targetBaseUrl: string;
  host?: string;
  port?: number;
}

export async function launchOpenCodeUsageProxy(input: LaunchOpenCodeUsageProxyInput): Promise<OpenCodeUsageProxyHandle> {
  const host = input.host ?? "127.0.0.1";
  const port = input.port ?? await findLikelyFreePort();
  const targetBase = normalizeBaseUrl(input.targetBaseUrl);
  const metrics: OpenCodeUsageProxyMetrics = {
    llmCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
    requests: [],
  };

  const server = http.createServer(async (request, response) => {
    try {
      if (!request.url) {
        response.writeHead(400).end("missing request url");
        return;
      }
      const requestBody = await readRequestBody(request);
      const targetUrl = buildTargetUrl(targetBase, request.url);
      const upstream = await fetch(targetUrl, {
        method: request.method,
        headers: copyHeaders(request.headers),
        body: request.method === "GET" || request.method === "HEAD" ? undefined : toBodyInit(requestBody),
      });
      const contentType = upstream.headers.get("content-type") ?? "";
      const path = new URL(request.url, `http://${host}:${port}`).pathname;
      response.writeHead(upstream.status, copyResponseHeaders(upstream.headers));
      const responseBody = await streamUpstreamBody(upstream, response);
      const usage = extractUsage(responseBody, contentType);
      recordMetrics(metrics, {
        method: request.method ?? "GET",
        path,
        statusCode: upstream.status,
        usage,
      });
      if (!response.writableEnded) {
        response.end();
      }
    } catch (error) {
      if (response.headersSent) {
        if (!response.writableEnded) {
          response.destroy(error instanceof Error ? error : undefined);
        }
        return;
      }
      response.writeHead(502, { "content-type": "application/json" });
      response.end(JSON.stringify({
        error: {
          code: "USAGE_PROXY_ERROR",
          message: error instanceof Error ? error.message : String(error),
        },
      }));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });

  return {
    port,
    baseUrl: `http://${host}:${port}${targetBase.pathname.replace(/\/$/, "")}`,
    targetBaseUrl: targetBase.href.replace(/\/$/, ""),
    snapshot() {
      return {
        ...metrics,
        requests: [...metrics.requests],
      };
    },
    stop: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

async function streamUpstreamBody(upstream: Response, response: http.ServerResponse): Promise<Buffer> {
  if (!upstream.body) {
    return Buffer.alloc(0);
  }
  const chunks: Buffer[] = [];
  const reader = upstream.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    const chunk = Buffer.from(value);
    chunks.push(chunk);
    response.write(chunk);
  }
  return Buffer.concat(chunks);
}

function recordMetrics(
  metrics: OpenCodeUsageProxyMetrics,
  input: {
    method: string;
    path: string;
    statusCode: number;
    usage: {
      inputTokens: number;
      outputTokens: number;
      cacheReadInputTokens: number;
      cacheWriteInputTokens: number;
    };
  },
): void {
  if (isLlmPath(input.path)) {
    metrics.llmCalls += 1;
  }
  metrics.inputTokens += input.usage.inputTokens;
  metrics.outputTokens += input.usage.outputTokens;
  metrics.cacheReadInputTokens += input.usage.cacheReadInputTokens;
  metrics.cacheWriteInputTokens += input.usage.cacheWriteInputTokens;
  metrics.requests.push({
    method: input.method,
    path: input.path,
    statusCode: input.statusCode,
    inputTokens: input.usage.inputTokens,
    outputTokens: input.usage.outputTokens,
    cacheReadInputTokens: input.usage.cacheReadInputTokens,
    cacheWriteInputTokens: input.usage.cacheWriteInputTokens,
  });
}

function buildTargetUrl(targetBase: URL, requestUrl: string): string {
  const incoming = new URL(requestUrl, "http://127.0.0.1");
  return new URL(`${incoming.pathname.replace(/^\//, "")}${incoming.search}`, `${targetBase.origin}/`).href;
}

function extractUsage(body: Buffer, contentType: string): {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheWriteInputTokens: number;
} {
  const usages: unknown[] = [];
  const text = body.toString("utf8");
  if (contentType.includes("text/event-stream")) {
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) {
        continue;
      }
      const data = trimmed.slice("data:".length).trim();
      if (!data || data === "[DONE]") {
        continue;
      }
      try {
        const parsed = JSON.parse(data);
        if (parsed?.usage) {
          usages.push(parsed.usage);
        }
      } catch {
        // Ignore non-JSON event payloads.
      }
    }
  } else {
    try {
      const parsed = JSON.parse(text);
      usages.push(parsed?.usage ?? parsed);
    } catch {
      // Ignore non-JSON response bodies.
    }
  }

  return usages.reduce<{
    inputTokens: number;
    outputTokens: number;
    cacheReadInputTokens: number;
    cacheWriteInputTokens: number;
  }>(
    (sum, value) => {
      const usage = normalizeUsage(value);
      return {
        inputTokens: sum.inputTokens + usage.inputTokens,
        outputTokens: sum.outputTokens + usage.outputTokens,
        cacheReadInputTokens: sum.cacheReadInputTokens + usage.cacheReadInputTokens,
        cacheWriteInputTokens: sum.cacheWriteInputTokens + usage.cacheWriteInputTokens,
      };
    },
    { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheWriteInputTokens: 0 },
  );
}

function toBodyInit(body: Buffer): BodyInit {
  const arrayBuffer = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
  return arrayBuffer as ArrayBuffer;
}

function normalizeUsage(value: unknown): {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheWriteInputTokens: number;
} {
  if (!value || typeof value !== "object") {
    return { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheWriteInputTokens: 0 };
  }
  const record = value as Record<string, unknown>;
  const promptDetails = readRecord(record.prompt_tokens_details);
  const inputDetails = readRecord(record.input_tokens_details);
  return {
    inputTokens:
      readNumber(record.inputTokens)
      ?? readNumber(record.input_tokens)
      ?? readNumber(record.promptTokens)
      ?? readNumber(record.prompt_tokens)
      ?? 0,
    outputTokens:
      readNumber(record.outputTokens)
      ?? readNumber(record.output_tokens)
      ?? readNumber(record.completionTokens)
      ?? readNumber(record.completion_tokens)
      ?? 0,
    cacheReadInputTokens:
      readNumber(record.cacheReadInputTokens)
      ?? readNumber(record.cache_read_input_tokens)
      ?? readNumber(promptDetails?.cached_tokens)
      ?? readNumber(inputDetails?.cached_tokens)
      ?? 0,
    cacheWriteInputTokens:
      readNumber(record.cacheWriteInputTokens)
      ?? readNumber(record.cache_write_input_tokens)
      ?? 0,
  };
}

function copyHeaders(headers: IncomingHttpHeaders): Headers {
  const result = new Headers();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "host" || value === undefined) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        result.append(key, item);
      }
    } else {
      result.set(key, value);
    }
  }
  return result;
}

function copyResponseHeaders(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  headers.forEach((value, key) => {
    if (key.toLowerCase() === "content-encoding") {
      return;
    }
    result[key] = value;
  });
  result["content-length"] = undefined as unknown as string;
  return Object.fromEntries(Object.entries(result).filter(([, value]) => typeof value === "string"));
}

async function readRequestBody(request: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function findLikelyFreePort(): Promise<number> {
  const net = await import("node:net");
  return await new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolvePort(port || 4318));
    });
  });
}

function normalizeBaseUrl(value: string): URL {
  const url = new URL(value);
  url.pathname = url.pathname.replace(/\/$/, "");
  return url;
}

function isLlmPath(path: string): boolean {
  return /\/(chat\/completions|responses|messages|completions)$/i.test(path);
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function readNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return undefined;
}
