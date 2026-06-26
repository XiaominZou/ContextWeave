import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path, { resolve } from "node:path";

export interface PreparedOpenCodeSweEnv {
  env: Record<string, string>;
  configHome: string;
  cleanup(): Promise<void>;
}

export interface PrepareOpenCodeSweEnvInput {
  benchmarkRunId: string;
  instanceId: string;
  variant: "native" | "platform";
  daemonUrl?: string;
  daemonStateDir?: string;
  pluginPath?: string;
  contextMode?: "inject" | "replace";
  replaceBehavior?: "noop" | "tap" | "shadow" | "guarded" | "force" | "adaptive";
  usageProxyBaseUrl?: string;
  baseEnv?: NodeJS.ProcessEnv;
}

export async function readOpenCodeDefaultProviderBaseUrl(baseEnv: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const sourceConfigPath = resolveOpenCodeConfigPath(baseEnv);
  const existingConfig = await loadJsonObject(sourceConfigPath);
  return readSelectedProviderBaseUrl(existingConfig);
}

export async function prepareOpenCodeSweNativeEnv(input: Omit<PrepareOpenCodeSweEnvInput, "variant">): Promise<PreparedOpenCodeSweEnv> {
  return await prepareOpenCodeSweEnv({
    ...input,
    variant: "native",
  });
}

export async function prepareOpenCodeSwePlatformEnv(input: Omit<PrepareOpenCodeSweEnvInput, "variant">): Promise<PreparedOpenCodeSweEnv> {
  if (!input.daemonUrl) {
    throw new Error("daemonUrl is required for the platform OpenCode SWE environment");
  }
  return await prepareOpenCodeSweEnv({
    ...input,
    variant: "platform",
  });
}

async function prepareOpenCodeSweEnv(input: PrepareOpenCodeSweEnvInput): Promise<PreparedOpenCodeSweEnv> {
  const root = await mkdirTempRoot(input.variant);
  const configHome = path.join(root, "config");
  const configDir = path.join(configHome, "opencode");
  const sourceConfigDir = path.join(
    input.baseEnv?.XDG_CONFIG_HOME?.trim() || process.env.XDG_CONFIG_HOME?.trim() || path.join(homedir(), ".config"),
    "opencode",
  );
  await copyOpenCodeConfigDir(sourceConfigDir, configDir);

  const sourceConfigPath = path.join(sourceConfigDir, "opencode.json");
  const existingConfig = await loadJsonObject(sourceConfigPath);
  const rewrittenConfig = input.usageProxyBaseUrl
    ? rewriteSelectedProviderBaseUrl(existingConfig, input.usageProxyBaseUrl)
    : existingConfig;
  const nextConfig =
    input.variant === "platform"
      ? {
          ...rewrittenConfig,
          plugin: [resolve(input.pluginPath ?? "plugins/opencode/ctx-platform-plugin.mjs")],
        }
      : {
          ...rewrittenConfig,
          plugin: [],
        };

  await writeFile(path.join(configDir, "opencode.json"), `${JSON.stringify(nextConfig, null, 2)}\n`, "utf8");

  const env: Record<string, string> = {
    XDG_CONFIG_HOME: configHome,
    CTX_BENCHMARK_RUN_ID: input.benchmarkRunId,
    SWE_BENCH_RUN_ID: input.benchmarkRunId,
    CTX_SWE_INSTANCE_ID: input.instanceId,
    SWE_INSTANCE_ID: input.instanceId,
    CTX_BENCHMARK_VARIANT: input.variant,
    SWE_BENCH_VARIANT: input.variant,
  };

  if (input.variant === "platform") {
    env.CTX_OPENCODE_PLATFORM_CONTEXT_MODE = input.contextMode ?? "replace";
    env.CTX_OPENCODE_REPLACE_BEHAVIOR = input.replaceBehavior ?? "guarded";
    env.CTX_OPENCODE_PLATFORM_DAEMON_URL = input.daemonUrl ?? "";
    if (input.daemonStateDir) {
      env.CTX_OPENCODE_DAEMON_STATE_DIR = input.daemonStateDir;
    }
  } else {
    env.CTX_OPENCODE_PLATFORM_CONTEXT_MODE = "inject";
    env.CTX_OPENCODE_PLATFORM_DAEMON_URL = "";
  }

  return {
    env,
    configHome,
    cleanup: async () => {
      await rm(root, { recursive: true, force: true });
    },
  };
}

function resolveOpenCodeConfigPath(baseEnv: NodeJS.ProcessEnv): string {
  return path.join(
    baseEnv.XDG_CONFIG_HOME?.trim() || process.env.XDG_CONFIG_HOME?.trim() || path.join(homedir(), ".config"),
    "opencode",
    "opencode.json",
  );
}

function readSelectedProviderBaseUrl(config: Record<string, unknown>): string | undefined {
  const providerId = readSelectedProviderId(config);
  const provider = readRecord(config.provider)?.[providerId ?? ""];
  const options = readRecord(readRecord(provider)?.options);
  const baseUrl = options?.baseURL ?? options?.baseUrl ?? options?.base_url;
  return typeof baseUrl === "string" && baseUrl.trim() ? baseUrl.trim() : undefined;
}

function rewriteSelectedProviderBaseUrl(config: Record<string, unknown>, baseUrl: string): Record<string, unknown> {
  const providerId = readSelectedProviderId(config);
  const providers = readRecord(config.provider);
  if (!providerId || !providers) {
    return config;
  }
  const provider = readRecord(providers[providerId]);
  if (!provider) {
    return config;
  }
  const options = readRecord(provider.options) ?? {};
  return {
    ...config,
    provider: {
      ...providers,
      [providerId]: {
        ...provider,
        options: {
          ...options,
          baseURL: baseUrl,
        },
      },
    },
  };
}

function readSelectedProviderId(config: Record<string, unknown>): string | undefined {
  const model = typeof config.model === "string" ? config.model : typeof config.small_model === "string" ? config.small_model : undefined;
  const providerId = model?.split("/")[0]?.trim();
  return providerId || undefined;
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

async function mkdirTempRoot(variant: string): Promise<string> {
  const { mkdtemp } = await import("node:fs/promises");
  return await mkdtemp(path.join(tmpdir(), `ctx-opencode-swe-${variant}-`));
}

async function copyOpenCodeConfigDir(sourceDir: string, targetDir: string): Promise<void> {
  try {
    await cp(sourceDir, targetDir, {
      recursive: true,
      force: true,
      errorOnExist: false,
    });
  } catch {
    await mkdir(targetDir, { recursive: true });
  }
}

async function loadJsonObject(filePath: string): Promise<Record<string, unknown>> {
  try {
    const text = (await readFile(filePath, "utf8")).replace(/^\uFEFF/, "");
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}
