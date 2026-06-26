export interface PolicyProfile {
  name: string;
  variants: Array<"native" | "platform">;
  contextMode?: "inject" | "replace";
  replaceBehavior?: "noop" | "tap" | "shadow" | "guarded" | "force" | "adaptive";
  daemonEnv?: Record<string, string>;
}

export const DEFAULT_POLICY_PROFILE_NAMES = [
  "native",
  "transparent",
  "noop",
  "tap",
  "inject",
  "inject-adaptive",
  "shadow",
  "guarded",
  "adaptive",
  "minimal",
  "canvas-offload",
];

export const SUPPORTED_POLICY_PROFILE_NAMES = [
  ...DEFAULT_POLICY_PROFILE_NAMES,
  "adaptive-early",
  "force",
  "emergency",
  "noop-plugin",
];

export function readPolicyProfiles(value: string | undefined): PolicyProfile[] {
  const names = value?.split(",").map((item) => item.trim()).filter(Boolean) ?? DEFAULT_POLICY_PROFILE_NAMES;
  return names.map((name) => {
    const profile = builtInPolicyProfile(name);
    if (!profile) {
      throw new Error(`Unknown policy profile: ${name}. Supported: ${SUPPORTED_POLICY_PROFILE_NAMES.join(", ")}.`);
    }
    return profile;
  });
}

export function builtInPolicyProfile(name: string): PolicyProfile | undefined {
  switch (name) {
    case "native":
      return { name, variants: ["native"] };
    case "transparent":
    case "noop-plugin":
    case "noop":
      return {
        name,
        variants: ["platform"],
        replaceBehavior: "noop",
        daemonEnv: {
          CTX_OPENCODE_NOOP: "1",
        },
      };
    case "tap":
      return {
        name,
        variants: ["platform"],
        replaceBehavior: "tap",
        daemonEnv: {
          CTX_OPENCODE_OBSERVE_ONLY: "1",
        },
      };
    case "inject":
      return {
        name,
        variants: ["platform"],
        contextMode: "inject",
        replaceBehavior: "guarded",
        daemonEnv: {
          CTX_OPENCODE_INJECT_CONTEXT_TOKEN_BUDGET: "700",
          CTX_OPENCODE_INJECT_EARLY_CALL_SKIP: "1",
        },
      };
    case "inject-adaptive":
      return {
        name,
        variants: ["platform"],
        contextMode: "inject",
        replaceBehavior: "guarded",
        daemonEnv: {
          CTX_OPENCODE_INJECT_CONTEXT_TOKEN_BUDGET: "700",
          CTX_OPENCODE_INJECT_EARLY_CALL_SKIP: "1",
          CTX_OPENCODE_INJECT_TRIGGER_POLICY: "adaptive",
        },
      };
    case "shadow":
      return { name, variants: ["platform"], replaceBehavior: "shadow" };
    case "guarded":
      return { name, variants: ["platform"], replaceBehavior: "guarded" };
    case "adaptive":
      return {
        name,
        variants: ["platform"],
        replaceBehavior: "adaptive",
        daemonEnv: {
          CTX_OPENCODE_CONTEXT_LOADING_PROFILE: "minimal",
          CTX_OPENCODE_ADAPTIVE_TRANSPARENT_FIRST: "1",
          CTX_OPENCODE_RUNTIME_PROFILE_GUARD: "1",
          CTX_OPENCODE_RUNTIME_PROFILE_GUARD_MIN_SELECTIONS: "3",
          CTX_OPENCODE_RUNTIME_PROFILE_GUARD_NATIVE_BYPASS_MIN_SELECTIONS: "2",
          CTX_OPENCODE_RUNTIME_PROFILE_GUARD_NATIVE_BYPASS_MIN_TOOL_EVENTS: "2",
          CTX_OPENCODE_ASYNC_OBSERVATION_EVENTS: "1",
        },
      };
    case "adaptive-early":
      return {
        name,
        variants: ["platform"],
        replaceBehavior: "adaptive",
        daemonEnv: {
          CTX_OPENCODE_CONTEXT_LOADING_PROFILE: "minimal",
          CTX_OPENCODE_ADAPTIVE_TRANSPARENT_FIRST: "1",
          CTX_OPENCODE_ADAPTIVE_EARLY_PROFILE_SELECTOR: "1",
          CTX_OPENCODE_RUNTIME_PROFILE_GUARD: "1",
          CTX_OPENCODE_RUNTIME_PROFILE_GUARD_MIN_SELECTIONS: "3",
          CTX_OPENCODE_RUNTIME_PROFILE_GUARD_NATIVE_BYPASS_MIN_SELECTIONS: "2",
          CTX_OPENCODE_RUNTIME_PROFILE_GUARD_NATIVE_BYPASS_MIN_TOOL_EVENTS: "2",
          CTX_OPENCODE_ASYNC_OBSERVATION_EVENTS: "1",
        },
      };
    case "force":
      return { name, variants: ["platform"], replaceBehavior: "force" };
    case "minimal":
      return {
        name,
        variants: ["platform"],
        contextMode: "inject",
        replaceBehavior: "guarded",
        daemonEnv: {
          CTX_OPENCODE_CONTEXT_LOADING_PROFILE: "minimal",
          CTX_OPENCODE_INJECT_CONTEXT_TOKEN_BUDGET: "300",
          CTX_OPENCODE_INJECT_EARLY_CALL_SKIP: "2",
          CTX_OPENCODE_INJECT_TRIGGER_POLICY: "adaptive",
        },
      };
    case "canvas-offload":
      return {
        name,
        variants: ["platform"],
        replaceBehavior: "guarded",
        daemonEnv: {
          CTX_OPENCODE_TOOL_RESULT_OFFLOAD_TOKEN_THRESHOLD: "120",
          CTX_OPENCODE_REPLACE_CONTEXT_TOKEN_BUDGET: "1600",
          CTX_OPENCODE_REPLACE_SHRINK_CONTEXT_TOKEN_BUDGET: "1200",
        },
      };
    case "emergency":
      return {
        name,
        variants: ["platform"],
        replaceBehavior: "guarded",
        daemonEnv: {
          CTX_OPENCODE_REPLACE_MESSAGE_TOKEN_BUDGET: "1500",
          CTX_OPENCODE_REPLACE_TOTAL_TOKEN_BUDGET: "2600",
          CTX_OPENCODE_REPLACE_CONTEXT_TOKEN_BUDGET: "700",
        },
      };
    default:
      return undefined;
  }
}
