// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * scene-beats-model.ts — 6 要素场景细纲（Beat Sheet）工作台纯函数模型（零 IO、零硬编码 CJK）。
 */

import {
  assessBeatSheetCompleteness,
  createEmptySceneBeat,
  createSceneBeatId,
  emptyOutlineModel,
  flattenOutlineChapters,
  type BeatSheetAssessment,
  type OutlineModel,
  type OutlineModelChapter,
  type OutlineModelVolume,
  type OutlineSceneBeat,
} from "@/lib/novel"

export interface DiskChapterMeta {
  readonly chapter: number
  readonly title: string
  readonly filePath: string
}

export interface SceneBeatChapterSummary {
  readonly volume: number
  readonly chapter: number
  readonly title: string
  readonly pov: string
  readonly goal: string
  readonly beats: readonly OutlineSceneBeat[]
  readonly assessment: BeatSheetAssessment
  readonly hasOutlineRecord: boolean
  readonly diskFilePath?: string
}

export interface FourBeatTemplateLabels {
  readonly hookTitle: string
  readonly escalationTitle: string
  readonly turningTitle: string
  readonly cliffhangerTitle: string
}

export function buildBeatChapterSummaries(
  model: OutlineModel | null,
  diskChapters: readonly DiskChapterMeta[],
): SceneBeatChapterSummary[] {
  const byChapter = new Map<number, SceneBeatChapterSummary>()
  const diskByChapter = new Map<number, DiskChapterMeta>()
  for (const disk of diskChapters) {
    if (disk.chapter > 0 && !diskByChapter.has(disk.chapter)) {
      diskByChapter.set(disk.chapter, disk)
    }
  }

  const outlineChapters: OutlineModelChapter[] = model ? flattenOutlineChapters(model) : []
  for (const ch of outlineChapters) {
    const beats = ch.sceneBeats ?? []
    const disk = diskByChapter.get(ch.chapter)
    byChapter.set(ch.chapter, {
      volume: ch.volume,
      chapter: ch.chapter,
      title: ch.title,
      pov: ch.pov,
      goal: ch.prose.goal,
      beats,
      assessment: assessBeatSheetCompleteness(beats),
      hasOutlineRecord: true,
      ...(disk ? { diskFilePath: disk.filePath } : {}),
    })
  }

  for (const disk of diskChapters) {
    if (disk.chapter <= 0 || byChapter.has(disk.chapter)) continue
    byChapter.set(disk.chapter, {
      volume: 1,
      chapter: disk.chapter,
      title: disk.title,
      pov: "",
      goal: "",
      beats: [],
      assessment: assessBeatSheetCompleteness([]),
      hasOutlineRecord: false,
      diskFilePath: disk.filePath,
    })
  }

  return Array.from(byChapter.values()).sort((a, b) => a.chapter - b.chapter)
}

export function filterBeatChapterSummaries(
  summaries: readonly SceneBeatChapterSummary[],
  query: string,
): SceneBeatChapterSummary[] {
  const q = query.trim().toLowerCase()
  if (!q) return [...summaries]
  return summaries.filter((item) => {
    const haystack = [
      String(item.chapter),
      `ch.${item.chapter}`,
      item.title,
      item.pov,
      item.goal,
      ...item.beats.map((b) => `${b.title} ${b.goal} ${b.keyChoice}`),
    ]
      .join(" ")
      .toLowerCase()
    return haystack.includes(q)
  })
}

export function buildFourBeatTemplate(
  chapterNumber: number,
  labels: FourBeatTemplateLabels,
): OutlineSceneBeat[] {
  return [
    { ...createEmptySceneBeat(chapterNumber, 0, "hook", labels.hookTitle), targetWords: 600 },
    { ...createEmptySceneBeat(chapterNumber, 1, "escalation", labels.escalationTitle), targetWords: 900 },
    { ...createEmptySceneBeat(chapterNumber, 2, "turning", labels.turningTitle), targetWords: 900 },
    { ...createEmptySceneBeat(chapterNumber, 3, "cliffhanger", labels.cliffhangerTitle), targetWords: 600 },
  ]
}

export function reorderSceneBeats(
  beats: readonly OutlineSceneBeat[],
  fromIndex: number,
  toIndex: number,
): OutlineSceneBeat[] {
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= beats.length ||
    toIndex >= beats.length ||
    fromIndex === toIndex
  ) {
    return [...beats]
  }
  const next = [...beats]
  const [moved] = next.splice(fromIndex, 1)
  if (!moved) return [...beats]
  next.splice(toIndex, 0, moved)
  return next
}

export function duplicateSceneBeat(
  beats: readonly OutlineSceneBeat[],
  index: number,
  chapterNumber: number,
): OutlineSceneBeat[] {
  const source = beats[index]
  if (!source) return [...beats]
  const clone: OutlineSceneBeat = {
    ...source,
    id: createSceneBeatId(chapterNumber, beats.length),
    ...(source.characters ? { characters: [...source.characters] } : {}),
  }
  const next = [...beats]
  next.splice(index + 1, 0, clone)
  return next
}

export function removeSceneBeat(
  beats: readonly OutlineSceneBeat[],
  index: number,
): OutlineSceneBeat[] {
  return beats.filter((_, i) => i !== index)
}

export function updateSceneBeatAt(
  beats: readonly OutlineSceneBeat[],
  index: number,
  patch: Partial<OutlineSceneBeat>,
): OutlineSceneBeat[] {
  return beats.map((beat, i) => (i === index ? { ...beat, ...patch } : beat))
}

export function splitCharacterNames(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[,，、;；\n]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  )
}

/**
 * 合并从现有大纲 Markdown 解析出的章节，严格保留既有 `OutlineModel` 中已编写的 `sceneBeats`、
 * 已有章的原卷归属（防跨卷重复/ID 错配）及卷级 `arcs`/`ioContract`。
 */
export function mergeImportedOutlinePreservingBeats(
  current: OutlineModel | null,
  imported: OutlineModel,
  updatedAt: string,
): OutlineModel {
  const base = current ?? emptyOutlineModel(updatedAt)
  const existingByChapter = new Map<number, { volumeNumber: number; chapter: OutlineModelChapter }>()
  type VolumeAcc = Omit<OutlineModelVolume, "chapters"> & { chapters: Map<number, OutlineModelChapter> }
  const volumesByNum = new Map<number, VolumeAcc>()

  for (const vol of base.volumes) {
    const { chapters, ...volMeta } = vol
    const chMap = new Map<number, OutlineModelChapter>()
    for (const ch of chapters) {
      chMap.set(ch.chapter, ch)
      existingByChapter.set(ch.chapter, { volumeNumber: vol.number, chapter: ch })
    }
    volumesByNum.set(vol.number, { ...volMeta, chapters: chMap })
  }

  const ensureVolume = (vol: OutlineModelVolume): VolumeAcc => {
    let acc = volumesByNum.get(vol.number)
    if (!acc) {
      const { chapters: _ignored, ...volMeta } = vol
      acc = { ...volMeta, chapters: new Map() }
      volumesByNum.set(vol.number, acc)
    }
    return acc
  }

  for (const vol of imported.volumes) {
    for (const ch of vol.chapters) {
      const existingEntry = existingByChapter.get(ch.chapter)
      if (!existingEntry) {
        const targetVol = ensureVolume(vol)
        const normalizedCh: OutlineModelChapter =
          ch.volume === vol.number
            ? ch
            : {
                ...ch,
                volume: vol.number,
                id: `v${String(vol.number).padStart(2, "0")}c${String(ch.chapter).padStart(3, "0")}`,
              }
        targetVol.chapters.set(ch.chapter, normalizedCh)
        existingByChapter.set(ch.chapter, { volumeNumber: vol.number, chapter: normalizedCh })
        continue
      }
      const origVol = volumesByNum.get(existingEntry.volumeNumber)
      if (!origVol) continue
      const existing = existingEntry.chapter
      const mergedChapter: OutlineModelChapter =
        existing.sceneBeats && existing.sceneBeats.length > 0
          ? { ...existing }
          : {
              ...existing,
              title: existing.title || ch.title,
              pov: existing.pov || ch.pov,
              prose: {
                ...existing.prose,
                goal: existing.prose.goal || ch.prose.goal,
                scenes: existing.prose.scenes.length > 0 ? existing.prose.scenes : ch.prose.scenes,
              },
            }
      origVol.chapters.set(ch.chapter, mergedChapter)
      existingByChapter.set(ch.chapter, { volumeNumber: existingEntry.volumeNumber, chapter: mergedChapter })
    }
  }

  const volumes: OutlineModelVolume[] = Array.from(volumesByNum.values())
    .sort((a, b) => a.number - b.number)
    .map(({ chapters, ...volMeta }) => ({
      ...volMeta,
      chapters: Array.from(chapters.values()).sort((a, b) => a.chapter - b.chapter),
    }))

  return { ...base, volumes, updatedAt }
}
