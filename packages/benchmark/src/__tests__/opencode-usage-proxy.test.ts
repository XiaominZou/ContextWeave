import http from "node:http";
import { afterEach, describe, expect, test } from "vitest";
import { launchOpenCodeUsageProxy } from "../runner/opencode-usage-proxy";

const servers: http.Server[] = [];
const proxies: Array<{ stop(): Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(proxies.splice(0).map((proxy) => proxy.stop()));
  await Promise.all(servers.splice(0).map((server) => closeServer(server)));
});

describe("opencode usage proxy", () => {
  test("forwards OpenAI-compatible requests and aggregates usage", async () => {
    const upstream = await startUsageServer({
      body: {
        id: "chatcmpl_test",
        choices: [{ message: { role: "assistant", content: "ok" } }],
        usage: {
          prompt_tokens: 12,
          completion_tokens: 5,
          prompt_tokens_details: {
            cached_tokens: 3,
          },
        },
      },
    });
    servers.push(upstream.server);

    const proxy = await launchOpenCodeUsageProxy({
      targetBaseUrl: `${upstream.baseUrl}/api/coding/paas/v4`,
    });
    proxies.push(proxy);

    const response = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test",
      },
      body: JSON.stringify({
        model: "GLM-5.1",
        messages: [{ role: "user", content: "hello" }],
      }),
    });

    expect(response.ok).toBe(true);
    expect(await response.json()).toMatchObject({ id: "chatcmpl_test" });
    expect(upstream.requests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          url: "/api/coding/paas/v4/chat/completions",
        }),
      ]),
    );
    expect(proxy.snapshot()).toMatchObject({
      llmCalls: 1,
      inputTokens: 12,
      outputTokens: 5,
      cacheReadInputTokens: 3,
      cacheWriteInputTokens: 0,
    });
  });

  test("aggregates usage from server-sent event chunks", async () => {
    const upstream = await startUsageServer({
      contentType: "text/event-stream",
      bodyText: [
        'data: {"choices":[{"delta":{"content":"a"}}]}',
        "",
        'data: {"usage":{"input_tokens":7,"output_tokens":2}}',
        "",
        "data: [DONE]",
        "",
      ].join("\n"),
    });
    servers.push(upstream.server);

    const proxy = await launchOpenCodeUsageProxy({
      targetBaseUrl: upstream.baseUrl,
    });
    proxies.push(proxy);

    const response = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ stream: true }),
    });

    expect(response.ok).toBe(true);
    expect(await response.text()).toContain("[DONE]");
    expect(proxy.snapshot()).toMatchObject({
      llmCalls: 1,
      inputTokens: 7,
      outputTokens: 2,
    });
  });
});

async function startUsageServer(input: {
  body?: unknown;
  bodyText?: string;
  contentType?: string;
}): Promise<{
  server: http.Server;
  baseUrl: string;
  requests: Array<{ method?: string; url?: string; body: string }>;
}> {
  const requests: Array<{ method?: string; url?: string; body: string }> = [];
  const server = http.createServer(async (request, response) => {
    requests.push({
      method: request.method,
      url: request.url,
      body: (await readBody(request)).toString("utf8"),
    });
    const bodyText = input.bodyText ?? JSON.stringify(input.body ?? {});
    response.writeHead(200, {
      "content-type": input.contentType ?? "application/json",
    });
    response.end(bodyText);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
  };
}

async function readBody(request: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function closeServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
}
