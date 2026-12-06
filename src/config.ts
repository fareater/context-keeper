import { readFileSync } from "node:fs"
import { join, posix, resolve } from "node:path"
import { minimumCardChars } from "./card.ts"
import type { Logger, SearchScope } from "./types.ts"

export interface Config {
  archivePath: string
  searchScope: SearchScope
  neverArchiveGlobs: readonly string[]
  debugHooks: boolean
  historyReadTimeoutMs: number
  sqliteBusyTimeoutMs: number
  contextWindowOverride: number | null
  fallbackContextWindow: number
  contextBudgetRatio: number
  budgetSafetyMargin: number
  charsPerToken: number
  recentRoundsToKeep: number
  excerptChars: number
  maxErrorBytes: number
  cardInjection: "boundary" | "afterCompaction" | "always"
  cardMaxChars: number
  autoSearch: { enabled: boolean; limit: number; triggers: readonly string[] }
}

export const defaultConfig: Config = {
  archivePath: ".opencode/context-keeper.sqlite",
  searchScope: "session",
  neverArchiveGlobs: [".env*", "*.pem", "*id_rsa*", "*.key", "*credentials*"],
  debugHooks: false,
  historyReadTimeoutMs: 2000,
  sqliteBusyTimeoutMs: 1000,
  contextWindowOverride: null,
  fallbackContextWindow: 100_000,
  contextBudgetRatio: 0.75,
  budgetSafetyMargin: 0.9,
  charsPerToken: 3.5,
  recentRoundsToKeep: 4,
  excerptChars: 400,
  maxErrorBytes: 8192,
  cardInjection: "afterCompaction",
  cardMaxChars: 1500,
  autoSearch: { enabled: false, limit: 3, triggers: [] },
}

export function loadConfig(directory: string, log: Logger): Config {
  const config = { ...defaultConfig }
  let raw: unknown

  try {
    raw = JSON.parse(readFileSync(join(directory, ".opencode", "context-keeper.json"), "utf8"))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error("Cannot read .opencode/context-keeper.json.", { cause: error })
    }
    return { ...config, archivePath: resolve(directory, config.archivePath) }
  }

  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Expected an object in .opencode/context-keeper.json.")
  }

  for (const [key, value] of Object.entries(raw)) {
    switch (key) {
      case "archivePath":
        if (typeof value !== "string" || value.trim() === "" || value.includes("\0")) {
          throw new Error("archivePath must be a non-empty path.")
        }
        config.archivePath = value
        break
      case "searchScope":
        if (value !== "session" && value !== "all") {
          throw new Error('searchScope must be "session" or "all".')
        }
        config.searchScope = value
        break
      case "neverArchiveGlobs":
        if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item.length > 0)) {
          throw new Error("neverArchiveGlobs must contain non-empty strings.")
        }
        config.neverArchiveGlobs = value
        break
      case "debugHooks":
        if (typeof value !== "boolean") throw new Error("debugHooks must be a boolean.")
        config.debugHooks = value
        break
      case "historyReadTimeoutMs":
      case "sqliteBusyTimeoutMs":
        if (typeof value !== "number" || !Number.isInteger(value) || value <= 0 || value > 2_147_483_647) {
          throw new Error(`${key} must be a positive integer no greater than 2147483647.`)
        }
        config[key] = value
        break
      case "contextWindowOverride":
      case "fallbackContextWindow":
      case "maxErrorBytes":
      case "excerptChars":
      case "recentRoundsToKeep": {
        if (key === "contextWindowOverride" && value === null) {
          config[key] = value
          break
        }
        const minimum = key === "recentRoundsToKeep" || key === "excerptChars" ? 0 : 1
        if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
          throw new Error(`${key} must be an integer >= ${minimum}.`)
        }
        config[key] = value
        break
      }
      case "contextBudgetRatio":
      case "budgetSafetyMargin":
      case "charsPerToken":
        if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 ||
            (key !== "charsPerToken" && value > 1)) {
          throw new Error(`Invalid ${key}.`)
        }
        config[key] = value
        break
      case "cardInjection":
        if (value !== "boundary" && value !== "afterCompaction" && value !== "always") {
          throw new Error("Invalid cardInjection mode.")
        }
        config.cardInjection = value
        break
      case "cardMaxChars":
        if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimumCardChars) {
          throw new Error(`cardMaxChars must be an integer >= ${minimumCardChars}.`)
        }
        config.cardMaxChars = value
        break
      case "autoSearch":
        config.autoSearch = loadAutoSearch(value, log)
        break
      default:
        log.warn(`[context-keeper] unknown config field: ${key}`)
    }
  }

  if (config.sqliteBusyTimeoutMs >= config.historyReadTimeoutMs) {
    throw new Error("sqliteBusyTimeoutMs must be less than historyReadTimeoutMs.")
  }

  return { ...config, archivePath: resolve(directory, config.archivePath) }
}

function loadAutoSearch(value: unknown, log: Logger): Config["autoSearch"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("autoSearch must be an object.")
  }
  const config = { ...defaultConfig.autoSearch }
  for (const [key, item] of Object.entries(value)) {
    switch (key) {
      case "enabled":
        if (typeof item !== "boolean") throw new Error("autoSearch.enabled must be a boolean.")
        config.enabled = item
        break
      case "limit":
        if (typeof item !== "number" || !Number.isInteger(item) || item < 1 || item > 20) {
          throw new Error("autoSearch.limit must be an integer between 1 and 20.")
        }
        config.limit = item
        break
      case "triggers":
        if (!Array.isArray(item) || !item.every((trigger) => typeof trigger === "string" && trigger.trim())) {
          throw new Error("autoSearch.triggers must contain non-empty strings.")
        }
        config.triggers = item.map((trigger: string) => trigger.trim())
        break
      default:
        log.warn(`[context-keeper] unknown config field: autoSearch.${key}`)
    }
  }
  return config
}

export function toolReferences(
  input: Readonly<Record<string, unknown>>,
  globs: readonly string[],
): { refKey: string | null; path: string | undefined; excluded: boolean } {
  const paths: string[] = []
  const patterns: string[] = []
  const commands: string[] = []

  function collect(key: string, value: unknown): void {
    if (Array.isArray(value)) {
      for (const item of value) collect(key, item)
    } else if (typeof value === "object" && value !== null) {
      for (const [childKey, child] of Object.entries(value)) collect(childKey, child)
    } else if (typeof value === "string" && value !== "") {
      if (/^(command|cmd)$/i.test(key)) commands.push(value)
      else if (/^(pattern|glob|include|exclude)$/i.test(key)) patterns.push(value)
      else if (/(?:paths?|files?|directories|directory|cwd|work_?dir|root)$/i.test(key)) paths.push(value)
    }
  }

  collect("", input)

  const commandWords = commands.flatMap((command) =>
    (command.match(/"[^"]*"|'[^']*'|[^\s"'`;&|<>]+/g) ?? [])
      .map((word) => word.replace(/^["']|["']$/g, "").replace(/^--?[^=]+=/, "")),
  )
  const excluded = [...paths, ...patterns, ...commands, ...commandWords].some((value) =>
    globs.some((glob) => matchesProtectedPath(value, glob)),
  )

  return { refKey: paths[0] ?? patterns[0] ?? null, path: paths[0], excluded }
}

function matchesProtectedPath(value: string, pattern: string): boolean {
  const slash = (text: string) => {
    const normalized = text.replaceAll("\\", "/")
    return process.platform === "win32" ? normalized.toLowerCase() : normalized
  }
  const path = slash(value)
  const glob = slash(pattern)
  if (posix.matchesGlob(path, glob)) return true
  if (!glob.includes("/")) return path.split("/").some((part) => posix.matchesGlob(part, glob))
  // Относительный шаблон может встретиться в аргументе как часть абсолютного пути.
  if (!glob.startsWith("/") && !/^[a-z]:\//i.test(glob)) {
    const parts = path.split("/")
    return parts.some((_, index) => posix.matchesGlob(parts.slice(index).join("/"), glob))
  }
  return false
}
