import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const EXTENSIONS = [".ts", ".js", "/index.ts", "/index.js"];
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGE_ALIAS_PREFIX = "@ctx/";

export async function resolve(specifier, context, defaultResolve) {
  const aliased = resolveWorkspaceAlias(specifier);
  if (aliased) {
    try {
      return await defaultResolve(aliased, context, defaultResolve);
    } catch (error) {
      if (!shouldRetry(aliased, error)) {
        throw error;
      }
      for (const suffix of EXTENSIONS) {
        try {
          return await defaultResolve(`${aliased}${suffix}`, context, defaultResolve);
        } catch {
          // Try the next suffix.
        }
      }
      throw error;
    }
  }

  try {
    return await defaultResolve(specifier, context, defaultResolve);
  } catch (error) {
    if (!shouldRetry(specifier, error)) {
      throw error;
    }

    for (const suffix of EXTENSIONS) {
      try {
        const nextSpecifier = appendSuffix(specifier, suffix, context.parentURL);
        return await defaultResolve(nextSpecifier, context, defaultResolve);
      } catch {
        // Try the next suffix.
      }
    }

    throw error;
  }
}

function resolveWorkspaceAlias(specifier) {
  if (!specifier.startsWith(PACKAGE_ALIAS_PREFIX)) {
    return undefined;
  }

  const remainder = specifier.slice(PACKAGE_ALIAS_PREFIX.length);
  const [packageName, ...subpathParts] = remainder.split("/").filter(Boolean);
  if (!packageName) {
    return undefined;
  }

  const baseDir = path.join(ROOT_DIR, "packages", packageName, "src");
  const targetPath = subpathParts.length > 0
    ? path.join(baseDir, ...subpathParts)
    : path.join(baseDir, "index");
  return pathToFileURL(targetPath).href;
}

function shouldRetry(specifier, error) {
  if (!error || error.code !== "ERR_MODULE_NOT_FOUND") {
    return false;
  }
  if (specifier.startsWith("node:")) {
    return false;
  }
  return !path.extname(specifier);
}

function appendSuffix(specifier, suffix, parentURL) {
  if (specifier.startsWith("file://")) {
    return `${specifier}${suffix}`;
  }
  if (specifier.startsWith(".") || specifier.startsWith("/")) {
    if (specifier.startsWith("/")) {
      return pathToFileURL(`${specifier}${suffix}`).href;
    }
    if (parentURL?.startsWith("file://")) {
      return new URL(`${specifier}${suffix}`, parentURL).href;
    }
    return `${specifier}${suffix}`;
  }
  return `${specifier}${suffix}`;
}
