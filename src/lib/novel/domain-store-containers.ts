// SPDX-License-Identifier: GPL-3.0-only
/**
 * Phase 3 / Epic #115：域容器读写适配器（9 个 store-backed 投影 → 4 个物理域容器）。
 *
 * 物理存储拓扑（外加独立 `.novel/status.json` 与 `.novel/projection-status.json` = 6 文件 <= 7）：
 * - `.novel/characters-store.json`：`cognitionState` / `characterStates` / `encounterMatrix`
 * - `.novel/plot-store.json`：`foreshadowing` / `subplotBoard`
 * - `.novel/ledgers-store.json`：`emotionalArcs` / `resourceLedger` / `particleLedger`
 * - `.novel/summaries-store.json`：`chapterSummaries`
 *
 * 零数据丢失契约：
 * - 读：优先读域容器对应分片；容器不存在或分片缺失时，自动只读回退旧独立 `.novel/<legacy>.json`。
 * - 写：项目级容器锁 + 读现有容器保留兄弟分片 + `writeFileAtomic` 原子合并写回。
 */

import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { withProjectLock } from "./novel-locks"
import {
  applyArrayFieldCaps,
  isDefaultMissingFileError,
  migrateAndDecodeStorePayload,
  registerStoreArrayFieldCaps,
  type ArrayFieldCaps,
  type AtomicJsonStore,
  type AtomicJsonStoreOptions,
} from "./projection-store"

export type DomainContainerId = "characters" | "plot" | "ledgers" | "summaries"

export const DOMAIN_STORE_CONTAINER_FILES = {
  characters: "characters-store.json",
  plot: "plot-store.json",
  ledgers: "ledgers-store.json",
  summaries: "summaries-store.json",
} as const satisfies Record<DomainContainerId, string>

export type DomainContainerFileName =
  (typeof DOMAIN_STORE_CONTAINER_FILES)[DomainContainerId]

export type DomainSliceKey =
  | "cognitionState"
  | "characterStates"
  | "encounterMatrix"
  | "foreshadowing"
  | "subplotBoard"
  | "emotionalArcs"
  | "resourceLedger"
  | "particleLedger"
  | "chapterSummaries"

export interface DomainSliceSpec {
  readonly domain: DomainContainerId
  readonly containerFile: DomainContainerFileName
  readonly sliceKey: DomainSliceKey
  readonly legacyFile: string
}

export const DOMAIN_SLICE_SPECS = {
  cognitionState: {
    domain: "characters",
    containerFile: DOMAIN_STORE_CONTAINER_FILES.characters,
    sliceKey: "cognitionState",
    legacyFile: "cognition-state.json",
  },
  characterStates: {
    domain: "characters",
    containerFile: DOMAIN_STORE_CONTAINER_FILES.characters,
    sliceKey: "characterStates",
    legacyFile: "character-states.json",
  },
  encounterMatrix: {
    domain: "characters",
    containerFile: DOMAIN_STORE_CONTAINER_FILES.characters,
    sliceKey: "encounterMatrix",
    legacyFile: "encounter-matrix.json",
  },
  foreshadowing: {
    domain: "plot",
    containerFile: DOMAIN_STORE_CONTAINER_FILES.plot,
    sliceKey: "foreshadowing",
    legacyFile: "foreshadowing-tracker.json",
  },
  subplotBoard: {
    domain: "plot",
    containerFile: DOMAIN_STORE_CONTAINER_FILES.plot,
    sliceKey: "subplotBoard",
    legacyFile: "subplot-board.json",
  },
  emotionalArcs: {
    domain: "ledgers",
    containerFile: DOMAIN_STORE_CONTAINER_FILES.ledgers,
    sliceKey: "emotionalArcs",
    legacyFile: "emotional-arcs.json",
  },
  resourceLedger: {
    domain: "ledgers",
    containerFile: DOMAIN_STORE_CONTAINER_FILES.ledgers,
    sliceKey: "resourceLedger",
    legacyFile: "resource-ledger.json",
  },
  particleLedger: {
    domain: "ledgers",
    containerFile: DOMAIN_STORE_CONTAINER_FILES.ledgers,
    sliceKey: "particleLedger",
    legacyFile: "particle-ledger.json",
  },
  chapterSummaries: {
    domain: "summaries",
    containerFile: DOMAIN_STORE_CONTAINER_FILES.summaries,
    sliceKey: "chapterSummaries",
    legacyFile: "chapter-summaries.json",
  },
} as const satisfies Record<DomainSliceKey, DomainSliceSpec>

export interface DomainContainerEnvelope {
  version: 1
  domain: DomainContainerId
  [sliceKey: string]: unknown
}

interface RegisteredSliceSerializer {
  currentVersion: number
  arrayFieldCaps?: Readonly<ArrayFieldCaps>
  encode?: (store: unknown) => Record<string, unknown>
  compact?: boolean
}

const registeredSliceSerializers = new Map<DomainSliceKey, RegisteredSliceSerializer>()

const LEGACY_FILE_TO_SLICE_SPEC = new Map<string, DomainSliceSpec>(
  (Object.values(DOMAIN_SLICE_SPECS) as DomainSliceSpec[]).map((spec) => [spec.legacyFile, spec]),
)

/** 根据旧单文件名（如 `character-states.json`）反查对应的合并域容器分片元信息。 */
export function findDomainSliceSpecByLegacyFile(legacyFile: string): DomainSliceSpec | undefined {
  return LEGACY_FILE_TO_SLICE_SPEC.get(legacyFile)
}

export interface DomainSliceBatchEntry {
  sliceKey: DomainSliceKey
  store: unknown
}

/**
 * #161.1：将一批已重算的域分片按物理域容器聚合、应用已登记的 `arrayFieldCaps` / `encode` /
 * `fileVersion`，合并保留磁盘上未涉及的兄弟分片，输出可直接交由 `writeFilesAtomic` 原子落盘的批次。
 */
export async function buildDomainContainerLiveBatch(
  projectPath: string,
  entries: readonly DomainSliceBatchEntry[],
  readFileFn: (path: string) => Promise<string> = readFile,
  isMissingError: (err: unknown) => boolean = isDefaultMissingFileError,
): Promise<Array<[string, string]>> {
  const pp = normalizePath(projectPath)
  const grouped = new Map<DomainContainerId, DomainSliceBatchEntry[]>()
  for (const entry of entries) {
    const spec = DOMAIN_SLICE_SPECS[entry.sliceKey]
    const list = grouped.get(spec.domain) ?? []
    list.push(entry)
    grouped.set(spec.domain, list)
  }

  const batch: Array<[string, string]> = []
  for (const [domain, group] of grouped) {
    const containerFile = DOMAIN_STORE_CONTAINER_FILES[domain]
    const containerPath = domainContainerPath(pp, containerFile)
    let existingContainer: Record<string, unknown> = {}
    try {
      const raw = await readFileFn(containerPath)
      if (typeof raw === "string" && raw.trim().length > 0) {
        const parsed = JSON.parse(stripBom(raw)) as unknown
        if (isPlainRecord(parsed)) {
          existingContainer = parsed
        }
      }
    } catch (err) {
      if (!isMissingError(err)) {
        logger.warn("domain-store-containers", "buildDomainContainerLiveBatch failed to read existing container", {
          containerPath,
          error: toErrorMessage(err),
        })
      }
    }

    const nextContainer: DomainContainerEnvelope = { version: 1, domain }
    for (const spec of Object.values(DOMAIN_SLICE_SPECS) as DomainSliceSpec[]) {
      if (
        spec.domain === domain &&
        Object.prototype.hasOwnProperty.call(existingContainer, spec.sliceKey)
      ) {
        nextContainer[spec.sliceKey] = existingContainer[spec.sliceKey]
      }
    }

    let compact = true
    for (const { sliceKey, store } of group) {
      const serializer = registeredSliceSerializers.get(sliceKey)
      if (serializer?.compact === false) compact = false
      const capped = applyArrayFieldCaps(store, serializer?.arrayFieldCaps)
      const encoded = serializer?.encode
        ? serializer.encode(capped)
        : (capped as Record<string, unknown>)
      const currentVersion = serializer?.currentVersion ?? 1
      nextContainer[sliceKey] =
        currentVersion > 1 && isPlainRecord(encoded)
          ? { ...encoded, fileVersion: currentVersion }
          : encoded
    }

    const serialized = compact
      ? JSON.stringify(nextContainer)
      : JSON.stringify(nextContainer, null, 2)
    JSON.parse(serialized)
    batch.push([containerPath, serialized])
  }
  return batch
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function stripBom(raw: string): string {
  return raw.replace(/^\uFEFF/, "")
}

export function domainContainerPath(
  projectPath: string,
  containerFile: DomainContainerFileName,
): string {
  return `${normalizePath(projectPath)}/.novel/${containerFile}`
}

export function legacySlicePath(projectPath: string, legacyFile: string): string {
  return `${normalizePath(projectPath)}/.novel/${legacyFile}`
}

export interface RawDomainSliceReadResult {
  source: "container" | "legacy" | "missing"
  filePath: string
  rawText: string
  payload: Record<string, unknown> | null
}

/**
 * 读取指定切片的原始 JSON 与来源（优先域容器分片，缺失则只读回退旧独立文件）。
 * 供压缩/迁移工具统计真实盘面字节数，以及轻量只读消费者免重复写回退逻辑。
 */
export async function readRawDomainSlice(
  projectPath: string,
  sliceKey: DomainSliceKey,
  isMissingError: (err: unknown) => boolean = isDefaultMissingFileError,
): Promise<RawDomainSliceReadResult> {
  const spec = DOMAIN_SLICE_SPECS[sliceKey]
  const containerFilePath = domainContainerPath(projectPath, spec.containerFile)
  try {
    const raw = await readFile(containerFilePath)
    if (typeof raw === "string" && raw.trim().length > 0) {
      const parsed = JSON.parse(stripBom(raw)) as unknown
      if (isPlainRecord(parsed) && isPlainRecord(parsed[spec.sliceKey])) {
        const sliceObj = parsed[spec.sliceKey] as Record<string, unknown>
        return {
          source: "container",
          filePath: containerFilePath,
          rawText: JSON.stringify(sliceObj),
          payload: sliceObj,
        }
      }
    }
  } catch (err) {
    if (!isMissingError(err)) {
      throw err instanceof Error ? err : new Error(String(err))
    }
  }

  const legacyPath = legacySlicePath(projectPath, spec.legacyFile)
  try {
    const raw = await readFile(legacyPath)
    if (typeof raw === "string" && raw.trim().length > 0) {
      const parsed = JSON.parse(stripBom(raw)) as unknown
      if (isPlainRecord(parsed)) {
        return {
          source: "legacy",
          filePath: legacyPath,
          rawText: raw,
          payload: parsed,
        }
      }
    }
  } catch (err) {
    if (!isMissingError(err)) {
      throw err instanceof Error ? err : new Error(String(err))
    }
  }

  return {
    source: "missing",
    filePath: containerFilePath,
    rawText: "",
    payload: null,
  }
}

async function readExistingContainerForSave(
  containerPath: string,
  spec: DomainSliceSpec,
  onCorrupt: "empty" | "throw",
  isMissingError: (err: unknown) => boolean,
): Promise<Record<string, unknown>> {
  try {
    const raw = await readFile(containerPath)
    if (typeof raw === "string" && raw.trim().length > 0) {
      const parsed = JSON.parse(stripBom(raw)) as unknown
      if (isPlainRecord(parsed)) {
        return parsed
      }
      if (onCorrupt === "throw") {
        throw new Error(
          `Refusing to overwrite non-object domain container .novel/${spec.containerFile} while saving ${spec.sliceKey}`,
        )
      }
    }
    return {}
  } catch (err) {
    if (err instanceof SyntaxError) {
      if (onCorrupt === "throw") {
        throw new Error(
          `Refusing to overwrite corrupt domain container .novel/${spec.containerFile} while saving ${spec.sliceKey}: ${toErrorMessage(err)}`,
        )
      }
      logger.warn(
        "domain-store-containers",
        `Corrupt container ${spec.containerFile} replaced during atomic slice save`,
        { containerPath, sliceKey: spec.sliceKey, error: toErrorMessage(err) },
      )
      return {}
    }
    if (isMissingError(err)) {
      return {}
    }
    throw err instanceof Error ? err : new Error(String(err))
  }
}

function buildNextDomainContainerEnvelope(
  existingContainer: Record<string, unknown>,
  spec: DomainSliceSpec,
  slicePayload: unknown,
): DomainContainerEnvelope {
  const nextContainer: DomainContainerEnvelope = { version: 1, domain: spec.domain }
  for (const entry of Object.values(DOMAIN_SLICE_SPECS) as DomainSliceSpec[]) {
    if (
      entry.domain === spec.domain &&
      entry.sliceKey !== spec.sliceKey &&
      Object.prototype.hasOwnProperty.call(existingContainer, entry.sliceKey)
    ) {
      nextContainer[entry.sliceKey] = existingContainer[entry.sliceKey]
    }
  }
  nextContainer[spec.sliceKey] = slicePayload
  return nextContainer
}

export function createDomainContainerSliceStore<T>(
  sliceKey: DomainSliceKey,
  emptyCtor: undefined,
  options: AtomicJsonStoreOptions<T> & { onMissing: "null"; onCorrupt: "throw" },
): {
  save: (projectPath: string, store: T) => Promise<void>
  load: (projectPath: string) => Promise<T | null>
}
export function createDomainContainerSliceStore<T>(
  sliceKey: DomainSliceKey,
  emptyCtor: undefined,
  options: AtomicJsonStoreOptions<T> & { onMissing: "throw"; onCorrupt: "throw" },
): AtomicJsonStore<T>
export function createDomainContainerSliceStore<T>(
  sliceKey: DomainSliceKey,
  emptyCtor: () => T,
  options?: AtomicJsonStoreOptions<T>,
): AtomicJsonStore<T>
export function createDomainContainerSliceStore<T>(
  sliceKey: DomainSliceKey,
  emptyCtor: (() => T) | undefined,
  options: AtomicJsonStoreOptions<T> = {},
): AtomicJsonStore<T> | {
  save: (projectPath: string, store: T) => Promise<void>
  load: (projectPath: string) => Promise<T | null>
} {
  const spec = DOMAIN_SLICE_SPECS[sliceKey]
  const currentVersion = options.currentVersion ?? 1
  const migrations = [...(options.migrations ?? [])].sort((a, b) => a.to - b.to)
  const onMissing = options.onMissing ?? "empty"
  const onCorrupt = options.onCorrupt ?? "throw"
  if (!emptyCtor && (onMissing === "empty" || onCorrupt === "empty")) {
    throw new Error(
      `createDomainContainerSliceStore(${spec.containerFile}#${spec.sliceKey}) requires emptyCtor when onMissing/onCorrupt is "empty"`,
    )
  }
  const isMissingError = options.isMissingError ?? isDefaultMissingFileError
  const arrayFieldCaps = options.arrayFieldCaps ? { ...options.arrayFieldCaps } : undefined

  // 登记到 legacyFile 键，确保 computeTruthFoldDrift 的 applyStoreArrayFieldCaps(entry.file, replay) 同源生效
  registerStoreArrayFieldCaps(spec.legacyFile, arrayFieldCaps)
  registerStoreArrayFieldCaps(`${spec.containerFile}#${spec.sliceKey}`, arrayFieldCaps)
  registeredSliceSerializers.set(sliceKey, {
    currentVersion,
    ...(arrayFieldCaps ? { arrayFieldCaps } : {}),
    ...(options.encode ? { encode: options.encode as (store: unknown) => Record<string, unknown> } : {}),
    ...(options.compact !== undefined ? { compact: options.compact } : {}),
  })

  const handleMissing = (): T => {
    if (onMissing === "throw") {
      throw new Error(`Missing truth file: .novel/${spec.containerFile}#${spec.sliceKey}`)
    }
    if (onMissing === "null") return null as T
    return emptyCtor!()
  }

  const decodeSlice = (parsed: Record<string, unknown>, label: string): T =>
    migrateAndDecodeStorePayload(
      parsed,
      label,
      currentVersion,
      migrations,
      options.allowLossy,
      options.decode,
    )

  return {
    async save(projectPath: string, store: T): Promise<void> {
      const pp = normalizePath(projectPath)
      const containerPath = domainContainerPath(pp, spec.containerFile)
      const toSave = applyArrayFieldCaps(store, arrayFieldCaps)
      const encoded = options.encode ? options.encode(toSave) : (toSave as Record<string, unknown>)
      const slicePayload =
        currentVersion > 1 ? { ...encoded, fileVersion: currentVersion } : encoded

      await withProjectLock(`domain-container:${pp}:${spec.containerFile}`, async () => {
        await createDirectory(`${pp}/.novel`)
        const existingContainer = await readExistingContainerForSave(
          containerPath,
          spec,
          onCorrupt,
          isMissingError,
        )

        const nextContainer = buildNextDomainContainerEnvelope(
          existingContainer,
          spec,
          slicePayload,
        )
        const serialized =
          options.compact === false
            ? JSON.stringify(nextContainer, null, 2)
            : JSON.stringify(nextContainer)
        await writeFileAtomic(containerPath, serialized)
      })
    },

    async load(projectPath: string): Promise<T> {
      const pp = normalizePath(projectPath)
      const containerPath = domainContainerPath(pp, spec.containerFile)

      // 1. 优先读域容器对应分片
      let containerRaw: string | undefined
      try {
        containerRaw = await readFile(containerPath)
      } catch (err) {
        if (!isMissingError(err)) {
          throw err instanceof Error ? err : new Error(String(err))
        }
      }

      if (typeof containerRaw === "string" && containerRaw.trim().length > 0) {
        let parsedContainer: unknown
        try {
          parsedContainer = JSON.parse(stripBom(containerRaw))
        } catch (err) {
          const detail = toErrorMessage(err)
          if (onCorrupt === "throw") {
            throw new Error(`Failed to parse ${spec.containerFile}: ${detail}`)
          }
          parsedContainer = null
        }
        if (isPlainRecord(parsedContainer) && isPlainRecord(parsedContainer[spec.sliceKey])) {
          return decodeSlice(
            parsedContainer[spec.sliceKey] as Record<string, unknown>,
            `${spec.containerFile}#${spec.sliceKey}`,
          )
        }
      }

      // 2. 容器不存在或分片缺失 → 自动只读回退旧独立 .novel/<legacy>.json
      const legacyPath = legacySlicePath(pp, spec.legacyFile)
      let legacyRaw: string
      try {
        legacyRaw = await readFile(legacyPath)
      } catch (err) {
        if (!isMissingError(err)) {
          throw err instanceof Error ? err : new Error(String(err))
        }
        return handleMissing()
      }
      if (typeof legacyRaw !== "string" || !legacyRaw.trim()) {
        return handleMissing()
      }
      let parsedLegacy: Record<string, unknown>
      try {
        parsedLegacy = JSON.parse(stripBom(legacyRaw)) as Record<string, unknown>
      } catch (err) {
        const detail = toErrorMessage(err)
        if (onCorrupt === "throw") {
          throw new Error(`Failed to parse ${spec.legacyFile}: ${detail}`)
        }
        return emptyCtor!()
      }
      return decodeSlice(parsedLegacy, spec.legacyFile)
    },
  }
}
