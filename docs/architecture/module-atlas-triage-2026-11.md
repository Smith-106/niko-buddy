# Module Atlas Unwired Triage Ledger (2026-11)

> Generated from pre-trim baseline vs post-trim `src/lib/novel/module-atlas.generated.json` in PR #44 (`feat/w3-real-tauri-e2e-and-atlas-trim`).

## Summary Metrics

| Metric | Before Trim | After Trim | Delta |
| --- | ---: | ---: | ---: |
| Total indexed modules in `src/` | 1217 | 1098 | -119 |
| Reachable runtime modules (`r=true`) | 1000 | 1004 | +4 |
| Unwired modules (`r=false`) | 217 | 94 | -123 |
| Spec-only (`x=true`) | 176 | 72 | -104 |
| Import edges | 5002 | 4891 | -111 |

## Disposition Breakdown (All 217 Pre-Trim Unwired Modules)

| Disposition | Count |
| --- | ---: |
| `ARCHIVED` (`archive/unwired/**`) | 108 |
| `MOVED-TO-EVAL-HARNESS` (`eval-harness/novel-eval/**`) | 10 |
| `WIRED-ALIAS` (`vite.config.ts` shims marked reachable) | 4 |
| `EXCLUDED-DTS` (`.d.mts` declaration excluded) | 1 |
| `KEPT-WITH-REASON` (justified active refs / CLI / UX views / test fixtures) | 94 |
| **Total Triaged** | **217** |

## Complete 217-Module Disposition Registry

| Original Path | LOC | Disposition | Target / Location | Justification |
| --- | ---: | --- | --- | --- |
| `src/components/briefing/BriefingPanel.tsx` | 163 | KEPT-WITH-REASON | `src/components/briefing/BriefingPanel.tsx` | Heatmap spec drill-down fixture (`module-heatmap-view.spec.tsx`) |
| `src/components/canon-editor/index.ts` | 32 | ARCHIVED | `archive/unwired/canon-editor/index.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/components/chat/use-chat-llm-resolver.ts` | 86 | KEPT-WITH-REASON | `src/components/chat/use-chat-llm-resolver.ts` | UI view helper / hook retained beside active component tree |
| `src/components/graph/use-graph-data.ts` | 92 | KEPT-WITH-REASON | `src/components/graph/use-graph-data.ts` | UI view helper / hook retained beside active component tree |
| `src/components/graph/use-graph-node-editing.ts` | 127 | KEPT-WITH-REASON | `src/components/graph/use-graph-node-editing.ts` | UI view helper / hook retained beside active component tree |
| `src/components/novel/fanfic-merge-dialog.tsx` | 143 | KEPT-WITH-REASON | `src/components/novel/fanfic-merge-dialog.tsx` | Feature-gated/Writer-Mode-hidden view component (retained for Advanced Mode / future UX toggle) |
| `src/components/novel/translation-workbench-view.tsx` | 195 | KEPT-WITH-REASON | `src/components/novel/translation-workbench-view.tsx` | Feature-gated/Writer-Mode-hidden view component (retained for Advanced Mode / future UX toggle) |
| `src/components/settings/sections/about-section.tsx` | 41 | KEPT-WITH-REASON | `src/components/settings/sections/about-section.tsx` | Feature-gated/Writer-Mode-hidden view component (retained for Advanced Mode / future UX toggle) |
| `src/components/settings/sections/scheduled-import-section.tsx` | 184 | KEPT-WITH-REASON | `src/components/settings/sections/scheduled-import-section.tsx` | Feature-gated/Writer-Mode-hidden view component (retained for Advanced Mode / future UX toggle) |
| `src/components/settings/sections/source-watch-section.tsx` | 259 | KEPT-WITH-REASON | `src/components/settings/sections/source-watch-section.tsx` | Feature-gated/Writer-Mode-hidden view component (retained for Advanced Mode / future UX toggle) |
| `src/components/skill-library/de-ai-skill-errors.ts` | 11 | KEPT-WITH-REASON | `src/components/skill-library/de-ai-skill-errors.ts` | UI view helper / hook retained beside active component tree |
| `src/components/skill-library/de-ai-skill-picker.tsx` | 260 | KEPT-WITH-REASON | `src/components/skill-library/de-ai-skill-picker.tsx` | UI view helper / hook retained beside active component tree |
| `src/components/skill-library/use-de-ai-skill-options.ts` | 75 | KEPT-WITH-REASON | `src/components/skill-library/use-de-ai-skill-options.ts` | UI view helper / hook retained beside active component tree |
| `src/components/sources/source-sidebar.tsx` | 827 | KEPT-WITH-REASON | `src/components/sources/source-sidebar.tsx` | UI view helper / hook retained beside active component tree |
| `src/components/ui/resizable.tsx` | 58 | KEPT-WITH-REASON | `src/components/ui/resizable.tsx` | Reusable UI primitive (`resizable`/`separator`) retained in design system |
| `src/components/ui/separator.tsx` | 24 | KEPT-WITH-REASON | `src/components/ui/separator.tsx` | Reusable UI primitive (`resizable`/`separator`) retained in design system |
| `src/lib/agent/activity-trace.ts` | 422 | KEPT-WITH-REASON | `src/lib/agent/activity-trace.ts` | Heatmap spec drill-down fixture (`module-heatmap-view.spec.tsx`) |
| `src/lib/agent/capability-planner.ts` | 269 | KEPT-WITH-REASON | `src/lib/agent/capability-planner.ts` | Dependency-injection & pipeline test suite (`p1-iss-033-di.spec.ts` dependency closure) |
| `src/lib/agent/capability-retrieval.ts` | 239 | KEPT-WITH-REASON | `src/lib/agent/capability-retrieval.ts` | Dependency-injection & pipeline test suite (`p1-iss-033-di.spec.ts` dependency closure) |
| `src/lib/agent/pipeline.ts` | 108 | KEPT-WITH-REASON | `src/lib/agent/pipeline.ts` | Dependency-injection & pipeline test suite (`p1-iss-033-di.spec.ts` dependency closure) |
| `src/lib/agent/plan-execute-policy.ts` | 62 | ARCHIVED | `archive/unwired/agent/plan-execute-policy.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/agent/plugin-scenarios.ts` | 20 | ARCHIVED | `archive/unwired/agent/plugin-scenarios.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/agent/plugins/build-context-pack-plugin.ts` | 189 | ARCHIVED | `archive/unwired/agent/plugins/build-context-pack-plugin.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/agent/plugins/build-system-prompt-plugin.ts` | 160 | ARCHIVED | `archive/unwired/agent/plugins/build-system-prompt-plugin.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/agent/plugins/confidence-gate-plugin.ts` | 103 | ARCHIVED | `archive/unwired/agent/plugins/confidence-gate-plugin.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/agent/plugins/post-write-check-ai.ts` | 188 | KEPT-WITH-REASON | `src/lib/agent/plugins/post-write-check-ai.ts` | Dependency-injection & pipeline test suite (`p1-iss-033-di.spec.ts` dependency closure) |
| `src/lib/agent/plugins/post-write-check-plugin.ts` | 109 | KEPT-WITH-REASON | `src/lib/agent/plugins/post-write-check-plugin.ts` | Dependency-injection & pipeline test suite (`p1-iss-033-di.spec.ts` dependency closure) |
| `src/lib/agent/plugins/resolve-chapter-plugin.ts` | 46 | ARCHIVED | `archive/unwired/agent/plugins/resolve-chapter-plugin.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/agent/plugins/route-task-plugin.ts` | 39 | ARCHIVED | `archive/unwired/agent/plugins/route-task-plugin.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/agent/plugins/select-skills-plugin.ts` | 511 | KEPT-WITH-REASON | `src/lib/agent/plugins/select-skills-plugin.ts` | Dependency-injection & pipeline test suite (`p1-iss-033-di.spec.ts` dependency closure) |
| `src/lib/agent/plugins/soul-dialog-plugin.ts` | 41 | ARCHIVED | `archive/unwired/agent/plugins/soul-dialog-plugin.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/agent/plugins/trim-context-plugin.ts` | 98 | ARCHIVED | `archive/unwired/agent/plugins/trim-context-plugin.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/agent/tool-events.ts` | 120 | ARCHIVED | `archive/unwired/agent/tool-events.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/cache-hit-harness.ts` | 536 | KEPT-WITH-REASON | `src/lib/cache-hit-harness.ts` | Retained domain module with active spec or planned integration path |
| `src/lib/connection-tests.ts` | 128 | KEPT-WITH-REASON | `src/lib/connection-tests.ts` | Retained domain module with active spec or planned integration path |
| `src/lib/enrich-wikilinks.ts` | 243 | KEPT-WITH-REASON | `src/lib/enrich-wikilinks.ts` | Retained domain module with active spec or planned integration path |
| `src/lib/llm/model-port.ts` | 124 | KEPT-WITH-REASON | `src/lib/llm/model-port.ts` | Imported by retained module(s): `src/lib/novel/premium-execution.ts` |
| `src/lib/novel/adversarial/adversarial-regression-set.ts` | 156 | ARCHIVED | `archive/unwired/novel-adversarial/adversarial-regression-set.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/novel/adversarial/appeal-receipt.ts` | 88 | ARCHIVED | `archive/unwired/novel-adversarial/appeal-receipt.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/novel/adversarial/bidirectional-likelihood.ts` | 167 | ARCHIVED | `archive/unwired/novel-adversarial/bidirectional-likelihood.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/novel/adversarial/plain-language.ts` | 95 | ARCHIVED | `archive/unwired/novel-adversarial/plain-language.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/novel/adversarial/score-migration.ts` | 78 | ARCHIVED | `archive/unwired/novel-adversarial/score-migration.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/novel/adversarial/severity-gate.ts` | 113 | ARCHIVED | `archive/unwired/novel-adversarial/severity-gate.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/novel/ann/ann-index.ts` | 115 | KEPT-WITH-REASON | `src/lib/novel/ann/ann-index.ts` | CLI script / audit gate consumer (`scripts/gen-module-atlas.mjs`) |
| `src/lib/novel/ann/brute-force-index.ts` | 129 | KEPT-WITH-REASON | `src/lib/novel/ann/brute-force-index.ts` | CLI script / audit gate consumer (`scripts/gen-module-atlas.mjs`) |
| `src/lib/novel/aura-homogenization.ts` | 215 | KEPT-WITH-REASON | `src/lib/novel/aura-homogenization.ts` | Re-exported via `@/lib/novel` barrel / domain registry consumer |
| `src/lib/novel/behavior-state-machine.ts` | 324 | KEPT-WITH-REASON | `src/lib/novel/behavior-state-machine.ts` | Retained domain module with active spec or planned integration path |
| `src/lib/novel/book-analysis-evolution.ts` | 183 | KEPT-WITH-REASON | `src/lib/novel/book-analysis-evolution.ts` | Re-exported via `@/lib/novel` barrel / domain registry consumer |
| `src/lib/novel/book-analysis/depth-preference.ts` | 62 | KEPT-WITH-REASON | `src/lib/novel/book-analysis/depth-preference.ts` | Retained domain module with active spec or planned integration path |
| `src/lib/novel/book-backup.ts` | 101 | ARCHIVED | `archive/unwired/novel/book-backup.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/novel/briefing/briefing-renderer.ts` | 161 | KEPT-WITH-REASON | `src/lib/novel/briefing/briefing-renderer.ts` | Heatmap spec drill-down fixture (`module-heatmap-view.spec.tsx`) |
| `src/lib/novel/briefing/digest-aggregator.ts` | 295 | KEPT-WITH-REASON | `src/lib/novel/briefing/digest-aggregator.ts` | Heatmap spec drill-down fixture (`module-heatmap-view.spec.tsx`) |
| `src/lib/novel/browser-crypto-shim.ts` | 22 | WIRED-ALIAS | `src/lib/novel/browser-crypto-shim.ts` | Static `vite.config.ts` `resolve.alias` browser shim registered as runtime root in `gen-module-atlas.mjs` |
| `src/lib/novel/browser-fs-shim.ts` | 27 | WIRED-ALIAS | `src/lib/novel/browser-fs-shim.ts` | Static `vite.config.ts` `resolve.alias` browser shim registered as runtime root in `gen-module-atlas.mjs` |
| `src/lib/novel/browser-path-shim.ts` | 17 | WIRED-ALIAS | `src/lib/novel/browser-path-shim.ts` | Static `vite.config.ts` `resolve.alias` browser shim registered as runtime root in `gen-module-atlas.mjs` |
| `src/lib/novel/browser-url-shim.ts` | 6 | WIRED-ALIAS | `src/lib/novel/browser-url-shim.ts` | Static `vite.config.ts` `resolve.alias` browser shim registered as runtime root in `gen-module-atlas.mjs` |
| `src/lib/novel/budget-counters.ts` | 329 | KEPT-WITH-REASON | `src/lib/novel/budget-counters.ts` | CLI script / audit gate consumer (`scripts/50ch-telemetry.js`) |
| `src/lib/novel/budget-resume.ts` | 152 | KEPT-WITH-REASON | `src/lib/novel/budget-resume.ts` | Re-exported via `@/lib/novel` barrel / domain registry consumer |
| `src/lib/novel/chapter-backup.ts` | 77 | KEPT-WITH-REASON | `src/lib/novel/chapter-backup.ts` | Re-exported via `@/lib/novel` barrel / domain registry consumer |
| `src/lib/novel/chapter-excerpts.ts` | 3 | KEPT-WITH-REASON | `src/lib/novel/chapter-excerpts.ts` | Re-exported via `@/lib/novel` barrel / domain registry consumer |
| `src/lib/novel/chapter-workspace.ts` | 169 | KEPT-WITH-REASON | `src/lib/novel/chapter-workspace.ts` | Re-exported via `@/lib/novel` barrel / domain registry consumer |
| `src/lib/novel/chunk-annotation.ts` | 136 | KEPT-WITH-REASON | `src/lib/novel/chunk-annotation.ts` | Retained domain module with active spec or planned integration path |
| `src/lib/novel/consensus-antigoals.ts` | 224 | KEPT-WITH-REASON | `src/lib/novel/consensus-antigoals.ts` | CLI script / audit gate consumer (`scripts/guard-consensus-antigoals.mjs`) |
| `src/lib/novel/context-compact.ts` | 571 | KEPT-WITH-REASON | `src/lib/novel/context-compact.ts` | CLI script / audit gate consumer (`scripts/goal-accept-r3r4.mjs`) |
| `src/lib/novel/corpus-kappa.ts` | 185 | KEPT-WITH-REASON | `src/lib/novel/corpus-kappa.ts` | CLI script / audit gate consumer (`scripts/corpus-kappa-fixture.mjs`) |
| `src/lib/novel/counterfactual-lab.ts` | 101 | KEPT-WITH-REASON | `src/lib/novel/counterfactual-lab.ts` | Re-exported via `@/lib/novel` barrel / domain registry consumer |
| `src/lib/novel/craft/craft-rule-registry.ts` | 347 | KEPT-WITH-REASON | `src/lib/novel/craft/craft-rule-registry.ts` | Retained domain module with active spec or planned integration path |
| `src/lib/novel/cross-form-consistency.ts` | 239 | KEPT-WITH-REASON | `src/lib/novel/cross-form-consistency.ts` | Re-exported via `@/lib/novel` barrel / domain registry consumer |
| `src/lib/novel/curation-gate.ts` | 257 | KEPT-WITH-REASON | `src/lib/novel/curation-gate.ts` | CLI script / audit gate consumer (`scripts/check-curation-debt.mjs`) |
| `src/lib/novel/deep-chapter-wallclock-bridge.ts` | 22 | ARCHIVED | `archive/unwired/novel/deep-chapter-wallclock-bridge.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/novel/deep-chapter-wallclock.ts` | 56 | ARCHIVED | `archive/unwired/novel/deep-chapter-wallclock.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/novel/disposal-maintenance.ts` | 293 | KEPT-WITH-REASON | `src/lib/novel/disposal-maintenance.ts` | Re-exported via `@/lib/novel` barrel / domain registry consumer |
| `src/lib/novel/edit-impact.ts` | 81 | KEPT-WITH-REASON | `src/lib/novel/edit-impact.ts` | Retained domain module with active spec or planned integration path |
| `src/lib/novel/entry-projection.ts` | 5 | ARCHIVED | `archive/unwired/novel/entry-projection.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/novel/eval-gate.ts` | 247 | KEPT-WITH-REASON | `src/lib/novel/eval-gate.ts` | CLI script / audit gate consumer (`scripts/eval-baseline.mjs`) |
| `src/lib/novel/eval/eval-adapters.ts` | 119 | MOVED-TO-EVAL-HARNESS | `eval-harness/novel-eval/eval-adapters.ts` | Offline evaluation harness relocated out of runtime `src/` (`package.json` `eval:l3` & `scripts/eval-*.mjs` updated) |
| `src/lib/novel/eval/eval-corpus-synth.ts` | 154 | MOVED-TO-EVAL-HARNESS | `eval-harness/novel-eval/eval-corpus-synth.ts` | Offline evaluation harness relocated out of runtime `src/` (`package.json` `eval:l3` & `scripts/eval-*.mjs` updated) |
| `src/lib/novel/eval/eval-gates.ts` | 40 | MOVED-TO-EVAL-HARNESS | `eval-harness/novel-eval/eval-gates.ts` | Offline evaluation harness relocated out of runtime `src/` (`package.json` `eval:l3` & `scripts/eval-*.mjs` updated) |
| `src/lib/novel/eval/eval-harness.ts` | 112 | MOVED-TO-EVAL-HARNESS | `eval-harness/novel-eval/eval-harness.ts` | Offline evaluation harness relocated out of runtime `src/` (`package.json` `eval:l3` & `scripts/eval-*.mjs` updated) |
| `src/lib/novel/eval/eval-l3-replay.ts` | 29 | MOVED-TO-EVAL-HARNESS | `eval-harness/novel-eval/eval-l3-replay.ts` | Offline evaluation harness relocated out of runtime `src/` (`package.json` `eval:l3` & `scripts/eval-*.mjs` updated) |
| `src/lib/novel/eval/eval-metrics.ts` | 116 | MOVED-TO-EVAL-HARNESS | `eval-harness/novel-eval/eval-metrics.ts` | Offline evaluation harness relocated out of runtime `src/` (`package.json` `eval:l3` & `scripts/eval-*.mjs` updated) |
| `src/lib/novel/eval/eval-report.ts` | 38 | MOVED-TO-EVAL-HARNESS | `eval-harness/novel-eval/eval-report.ts` | Offline evaluation harness relocated out of runtime `src/` (`package.json` `eval:l3` & `scripts/eval-*.mjs` updated) |
| `src/lib/novel/eval/eval-schema.ts` | 162 | MOVED-TO-EVAL-HARNESS | `eval-harness/novel-eval/eval-schema.ts` | Offline evaluation harness relocated out of runtime `src/` (`package.json` `eval:l3` & `scripts/eval-*.mjs` updated) |
| `src/lib/novel/eval/eval-second-signal.ts` | 169 | MOVED-TO-EVAL-HARNESS | `eval-harness/novel-eval/eval-second-signal.ts` | Offline evaluation harness relocated out of runtime `src/` (`package.json` `eval:l3` & `scripts/eval-*.mjs` updated) |
| `src/lib/novel/eval/index.ts` | 13 | MOVED-TO-EVAL-HARNESS | `eval-harness/novel-eval/index.ts` | Offline evaluation harness relocated out of runtime `src/` (`package.json` `eval:l3` & `scripts/eval-*.mjs` updated) |
| `src/lib/novel/fact-model.ts` | 54 | KEPT-WITH-REASON | `src/lib/novel/fact-model.ts` | Imported by retained module(s): `src/lib/novel/fact-store.ts` |
| `src/lib/novel/fact-store.ts` | 31 | KEPT-WITH-REASON | `src/lib/novel/fact-store.ts` | Retained domain module with active spec or planned integration path |
| `src/lib/novel/foreshadowing-cleanup.ts` | 571 | KEPT-WITH-REASON | `src/lib/novel/foreshadowing-cleanup.ts` | CLI script / audit gate consumer (`scripts/verify-niko-buddy-audit-fast.mjs`) |
| `src/lib/novel/gate-retry-diff.ts` | 126 | KEPT-WITH-REASON | `src/lib/novel/gate-retry-diff.ts` | Re-exported via `@/lib/novel` barrel / domain registry consumer |
| `src/lib/novel/gate-v2-scoring.ts` | 213 | KEPT-WITH-REASON | `src/lib/novel/gate-v2-scoring.ts` | Retained domain module with active spec or planned integration path |
| `src/lib/novel/graph-projection.ts` | 21 | ARCHIVED | `archive/unwired/novel/graph-projection.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/novel/headless-runner.ts` | 105 | ARCHIVED | `archive/unwired/novel/headless-runner.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/novel/inspiration-entry.ts` | 170 | KEPT-WITH-REASON | `src/lib/novel/inspiration-entry.ts` | Retained domain module with active spec or planned integration path |
| `src/lib/novel/kb-lifecycle.ts` | 197 | ARCHIVED | `archive/unwired/novel/kb-lifecycle.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/novel/lambda-calibration.ts` | 142 | KEPT-WITH-REASON | `src/lib/novel/lambda-calibration.ts` | Re-exported via `@/lib/novel` barrel / domain registry consumer |
| `src/lib/novel/length-governance.ts` | 154 | ARCHIVED | `archive/unwired/novel/length-governance.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/novel/lint.ts` | 155 | KEPT-WITH-REASON | `src/lib/novel/lint.ts` | CLI script / audit gate consumer (`scripts/audit-gate.mjs`) |
| `src/lib/novel/local-entity-names.ts` | 64 | KEPT-WITH-REASON | `src/lib/novel/local-entity-names.ts` | Re-exported via `@/lib/novel` barrel / domain registry consumer |
| `src/lib/novel/materials-library.ts` | 136 | KEPT-WITH-REASON | `src/lib/novel/materials-library.ts` | Retained domain module with active spec or planned integration path |
| `src/lib/novel/naming-canonical-map.ts` | 84 | ARCHIVED | `archive/unwired/novel/naming-canonical-map.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/novel/offline-replay-config.ts` | 453 | KEPT-WITH-REASON | `src/lib/novel/offline-replay-config.ts` | CLI script / audit gate consumer (`scripts/eval-gov-gate.mjs`) |
| `src/lib/novel/ore-pricing.ts` | 196 | KEPT-WITH-REASON | `src/lib/novel/ore-pricing.ts` | Re-exported via `@/lib/novel` barrel / domain registry consumer |
| `src/lib/novel/outline-dynamic-agent-planner.ts` | 188 | KEPT-WITH-REASON | `src/lib/novel/outline-dynamic-agent-planner.ts` | Retained domain module with active spec or planned integration path |
| `src/lib/novel/outline-intent-clarity.ts` | 266 | KEPT-WITH-REASON | `src/lib/novel/outline-intent-clarity.ts` | Retained domain module with active spec or planned integration path |
| `src/lib/novel/outline-model-render.ts` | 175 | KEPT-WITH-REASON | `src/lib/novel/outline-model-render.ts` | Re-exported via `@/lib/novel` barrel / domain registry consumer |
| `src/lib/novel/outline-next-step.ts` | 183 | KEPT-WITH-REASON | `src/lib/novel/outline-next-step.ts` | Retained domain module with active spec or planned integration path |
| `src/lib/novel/outline-save-classifier.ts` | 152 | KEPT-WITH-REASON | `src/lib/novel/outline-save-classifier.ts` | Retained domain module with active spec or planned integration path |
| `src/lib/novel/outline-wizard.ts` | 366 | KEPT-WITH-REASON | `src/lib/novel/outline-wizard.ts` | CLI script / audit gate consumer (`scripts/verify-niko-buddy-audit-fast.mjs`) |
| `src/lib/novel/outline-workflow-state.ts` | 70 | ARCHIVED | `archive/unwired/novel/outline-workflow-state.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/novel/packs/literary-craft-pack.ts` | 832 | KEPT-WITH-REASON | `src/lib/novel/packs/literary-craft-pack.ts` | Retained domain module with active spec or planned integration path |
| `src/lib/novel/play-runtime.ts` | 121 | KEPT-WITH-REASON | `src/lib/novel/play-runtime.ts` | Re-exported via `@/lib/novel` barrel / domain registry consumer |
| `src/lib/novel/plot-framework-library.ts` | 183 | ARCHIVED | `archive/unwired/novel/plot-framework-library.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/novel/plot-framework-summary.ts` | 41 | ARCHIVED | `archive/unwired/novel/plot-framework-summary.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/novel/plot-framework.ts` | 365 | KEPT-WITH-REASON | `src/lib/novel/plot-framework.ts` | CLI script / audit gate consumer (`scripts/verify-niko-buddy-audit-fast.mjs`) |
| `src/lib/novel/premium-config.ts` | 358 | KEPT-WITH-REASON | `src/lib/novel/premium-config.ts` | Re-exported via `@/lib/novel` barrel / domain registry consumer |
| `src/lib/novel/premium-execution.ts` | 817 | KEPT-WITH-REASON | `src/lib/novel/premium-execution.ts` | Retained domain module with active spec or planned integration path |
| `src/lib/novel/projections-registry.ts` | 271 | KEPT-WITH-REASON | `src/lib/novel/projections-registry.ts` | Re-exported via `@/lib/novel` barrel / domain registry consumer |
| `src/lib/novel/quality-audit-exporter.ts` | 233 | KEPT-WITH-REASON | `src/lib/novel/quality-audit-exporter.ts` | Re-exported via `@/lib/novel` barrel / domain registry consumer |
| `src/lib/novel/quality-iteration.ts` | 301 | KEPT-WITH-REASON | `src/lib/novel/quality-iteration.ts` | Atlas invariant test fixture (`module-atlas.spec.ts`) |
| `src/lib/novel/repair-loop.ts` | 291 | KEPT-WITH-REASON | `src/lib/novel/repair-loop.ts` | CLI script / audit gate consumer (`scripts/goal-accept-r3r4.mjs`) |
| `src/lib/novel/rerank-rubric.ts` | 352 | ARCHIVED | `archive/unwired/novel/rerank-rubric.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/novel/rerank-trigger-evidence.ts` | 166 | KEPT-WITH-REASON | `src/lib/novel/rerank-trigger-evidence.ts` | CLI script / audit gate consumer (`scripts/guard-consensus-antigoals.mjs`) |
| `src/lib/novel/retrieval-scale-placeholders.ts` | 169 | KEPT-WITH-REASON | `src/lib/novel/retrieval-scale-placeholders.ts` | Re-exported via `@/lib/novel` barrel / domain registry consumer |
| `src/lib/novel/same-scale-harness.ts` | 197 | KEPT-WITH-REASON | `src/lib/novel/same-scale-harness.ts` | Re-exported via `@/lib/novel` barrel / domain registry consumer |
| `src/lib/novel/scale-unlock-gates.ts` | 557 | KEPT-WITH-REASON | `src/lib/novel/scale-unlock-gates.ts` | Re-exported via `@/lib/novel` barrel / domain registry consumer |
| `src/lib/novel/scheduling-gate.ts` | 331 | KEPT-WITH-REASON | `src/lib/novel/scheduling-gate.ts` | Re-exported via `@/lib/novel` barrel / domain registry consumer |
| `src/lib/novel/screenplay-format.ts` | 140 | ARCHIVED | `archive/unwired/novel/screenplay-format.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/novel/sensitive-words.ts` | 92 | ARCHIVED | `archive/unwired/novel/sensitive-words.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/novel/session-summary-types.ts` | 13 | KEPT-WITH-REASON | `src/lib/novel/session-summary-types.ts` | Imported by retained module(s): `src/lib/novel/session-summary.ts` |
| `src/lib/novel/session-summary.ts` | 131 | KEPT-WITH-REASON | `src/lib/novel/session-summary.ts` | CLI script / audit gate consumer (`scripts/verify-niko-buddy-audit-fast.mjs`) |
| `src/lib/novel/source-outline-import.ts` | 147 | KEPT-WITH-REASON | `src/lib/novel/source-outline-import.ts` | Retained domain module with active spec or planned integration path |
| `src/lib/novel/style-profile-sidecar.ts` | 108 | KEPT-WITH-REASON | `src/lib/novel/style-profile-sidecar.ts` | Retained domain module with active spec or planned integration path |
| `src/lib/novel/translation-workbench.ts` | 345 | KEPT-WITH-REASON | `src/lib/novel/translation-workbench.ts` | Re-exported via `@/lib/novel` barrel / domain registry consumer |
| `src/lib/novel/trend-radar.ts` | 137 | KEPT-WITH-REASON | `src/lib/novel/trend-radar.ts` | Re-exported via `@/lib/novel` barrel / domain registry consumer |
| `src/lib/novel/truth-file-projection.ts` | 144 | ARCHIVED | `archive/unwired/novel/truth-file-projection.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/novel/vendor/avoid-ai-writing/patterns.d.mts` | 40 | EXCLUDED-DTS | `src/lib/novel/vendor/avoid-ai-writing/patterns.d.mts` | TypeScript declaration stub (`.d.mts`) excluded alongside `.d.ts` in `gen-module-atlas.mjs` |
| `src/lib/novel/visual-lineage.ts` | 112 | KEPT-WITH-REASON | `src/lib/novel/visual-lineage.ts` | CLI script / audit gate consumer (`scripts/verify-consensus-anchors.mjs`) |
| `src/lib/novel/wish-drive.ts` | 182 | KEPT-WITH-REASON | `src/lib/novel/wish-drive.ts` | Atlas invariant test fixture (`module-atlas.spec.ts`) |
| `src/lib/novel/world-constraint-gate.ts` | 171 | KEPT-WITH-REASON | `src/lib/novel/world-constraint-gate.ts` | Re-exported via `@/lib/novel` barrel / domain registry consumer |
| `src/lib/quality/accept-metric.ts` | 53 | ARCHIVED | `archive/unwired/quality/accept-metric.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/adversarial-corpus.ts` | 76 | ARCHIVED | `archive/unwired/quality/adversarial-corpus.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/adversarial-stress.ts` | 56 | ARCHIVED | `archive/unwired/quality/adversarial-stress.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/attack-vector.ts` | 58 | ARCHIVED | `archive/unwired/quality/attack-vector.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/attribution-feedback.ts` | 56 | ARCHIVED | `archive/unwired/quality/attribution-feedback.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/audit-report.ts` | 44 | ARCHIVED | `archive/unwired/quality/audit-report.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/auto-closeout.ts` | 70 | ARCHIVED | `archive/unwired/quality/auto-closeout.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/blind-recall.ts` | 68 | ARCHIVED | `archive/unwired/quality/blind-recall.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/blind-triple-edit.ts` | 70 | ARCHIVED | `archive/unwired/quality/blind-triple-edit.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/calibration-baseline.ts` | 124 | ARCHIVED | `archive/unwired/quality/calibration-baseline.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/chaos-platform.ts` | 66 | ARCHIVED | `archive/unwired/quality/chaos-platform.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/chaos-regression.ts` | 38 | ARCHIVED | `archive/unwired/quality/chaos-regression.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/closeout-finalize.ts` | 69 | ARCHIVED | `archive/unwired/quality/closeout-finalize.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/conformal-gate.ts` | 108 | ARCHIVED | `archive/unwired/quality/conformal-gate.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/consensus-rereview.ts` | 51 | ARCHIVED | `archive/unwired/quality/consensus-rereview.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/cross-dimension-gate.ts` | 73 | ARCHIVED | `archive/unwired/quality/cross-dimension-gate.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/cross-lang-f1.ts` | 55 | ARCHIVED | `archive/unwired/quality/cross-lang-f1.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/cross-model-bias.ts` | 82 | ARCHIVED | `archive/unwired/quality/cross-model-bias.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/d3-probe.ts` | 91 | ARCHIVED | `archive/unwired/quality/d3-probe.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/daily-regression.ts` | 62 | ARCHIVED | `archive/unwired/quality/daily-regression.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/decision-points.ts` | 107 | ARCHIVED | `archive/unwired/quality/decision-points.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/dimension-converge.ts` | 107 | ARCHIVED | `archive/unwired/quality/dimension-converge.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/dod-closeout.ts` | 46 | ARCHIVED | `archive/unwired/quality/dod-closeout.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/domain-drift-baseline.ts` | 91 | ARCHIVED | `archive/unwired/quality/domain-drift-baseline.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/draft-guard.ts` | 34 | ARCHIVED | `archive/unwired/quality/draft-guard.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/dual-gate-certify.ts` | 58 | ARCHIVED | `archive/unwired/quality/dual-gate-certify.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/fdr-monitor.ts` | 43 | ARCHIVED | `archive/unwired/quality/fdr-monitor.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/floor-gate.ts` | 98 | ARCHIVED | `archive/unwired/quality/floor-gate.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/foreshadow-diff.ts` | 83 | ARCHIVED | `archive/unwired/quality/foreshadow-diff.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/foreshadow-feedback.ts` | 65 | ARCHIVED | `archive/unwired/quality/foreshadow-feedback.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/foreshadow-tracker.ts` | 148 | ARCHIVED | `archive/unwired/quality/foreshadow-tracker.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/full-window-drift-gate.ts` | 75 | KEPT-WITH-REASON | `src/lib/quality/full-window-drift-gate.ts` | Active test dependency (`p1-perf-six-fixes.spec.ts`) |
| `src/lib/quality/gate-decoupling.ts` | 73 | ARCHIVED | `archive/unwired/quality/gate-decoupling.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/gate-invariant.ts` | 55 | ARCHIVED | `archive/unwired/quality/gate-invariant.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/gray-zone-review.ts` | 81 | ARCHIVED | `archive/unwired/quality/gray-zone-review.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/independent-reproduce.ts` | 49 | ARCHIVED | `archive/unwired/quality/independent-reproduce.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/informed-accept.ts` | 50 | ARCHIVED | `archive/unwired/quality/informed-accept.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/intent-injection.ts` | 103 | ARCHIVED | `archive/unwired/quality/intent-injection.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/joint-distribution.ts` | 85 | ARCHIVED | `archive/unwired/quality/joint-distribution.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/layered-baseline.ts` | 84 | ARCHIVED | `archive/unwired/quality/layered-baseline.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/memory-recall.ts` | 56 | ARCHIVED | `archive/unwired/quality/memory-recall.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/memory-rewrite.ts` | 76 | ARCHIVED | `archive/unwired/quality/memory-rewrite.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/model-switch-gate.ts` | 57 | ARCHIVED | `archive/unwired/quality/model-switch-gate.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/mutation-watershed.ts` | 44 | ARCHIVED | `archive/unwired/quality/mutation-watershed.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/p0-lock.ts` | 79 | ARCHIVED | `archive/unwired/quality/p0-lock.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/retro-reveal.ts` | 70 | ARCHIVED | `archive/unwired/quality/retro-reveal.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/rewrite-criteria.ts` | 96 | ARCHIVED | `archive/unwired/quality/rewrite-criteria.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/rewrite-gate.ts` | 48 | ARCHIVED | `archive/unwired/quality/rewrite-gate.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/rollback-trace.ts` | 53 | ARCHIVED | `archive/unwired/quality/rollback-trace.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/ruler-calibration.ts` | 83 | ARCHIVED | `archive/unwired/quality/ruler-calibration.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/self-heal-rollback.ts` | 131 | ARCHIVED | `archive/unwired/quality/self-heal-rollback.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/sign-off-table.ts` | 92 | ARCHIVED | `archive/unwired/quality/sign-off-table.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/soft-alert.ts` | 40 | ARCHIVED | `archive/unwired/quality/soft-alert.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/status-schema.ts` | 103 | ARCHIVED | `archive/unwired/quality/status-schema.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/style-factors.ts` | 51 | ARCHIVED | `archive/unwired/quality/style-factors.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/style-scaffold.ts` | 54 | ARCHIVED | `archive/unwired/quality/style-scaffold.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/style-template.ts` | 76 | ARCHIVED | `archive/unwired/quality/style-template.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/telemetry.ts` | 87 | ARCHIVED | `archive/unwired/quality/telemetry.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/value-reveal.ts` | 55 | ARCHIVED | `archive/unwired/quality/value-reveal.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/variance-gate.ts` | 86 | ARCHIVED | `archive/unwired/quality/variance-gate.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/variance-regression.ts` | 46 | ARCHIVED | `archive/unwired/quality/variance-regression.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/version-lock.ts` | 55 | ARCHIVED | `archive/unwired/quality/version-lock.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/w3-intervention.ts` | 60 | ARCHIVED | `archive/unwired/quality/w3-intervention.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/quality/weekly-cold-review.ts` | 44 | ARCHIVED | `archive/unwired/quality/weekly-cold-review.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/source-delete-decision.ts` | 57 | KEPT-WITH-REASON | `src/lib/source-delete-decision.ts` | Retained domain module with active spec or planned integration path |
| `src/lib/user-memory-learning/compiler.ts` | 31 | ARCHIVED | `archive/unwired/user-memory-learning/compiler.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/user-memory-learning/decision-trace.ts` | 53 | ARCHIVED | `archive/unwired/user-memory-learning/decision-trace.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/user-memory-learning/extractor.ts` | 97 | ARCHIVED | `archive/unwired/user-memory-learning/extractor.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/user-memory-learning/feedback-service.ts` | 11 | ARCHIVED | `archive/unwired/user-memory-learning/feedback-service.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/user-memory-learning/governance.ts` | 130 | ARCHIVED | `archive/unwired/user-memory-learning/governance.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/user-memory-learning/learning-budget.ts` | 61 | ARCHIVED | `archive/unwired/user-memory-learning/learning-budget.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/user-memory-learning/learning-service.ts` | 168 | ARCHIVED | `archive/unwired/user-memory-learning/learning-service.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/user-memory-learning/maintenance.ts` | 19 | ARCHIVED | `archive/unwired/user-memory-learning/maintenance.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/user-memory-learning/prefilter.ts` | 20 | ARCHIVED | `archive/unwired/user-memory-learning/prefilter.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/user-memory-learning/selector.ts` | 79 | ARCHIVED | `archive/unwired/user-memory-learning/selector.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/user-memory-learning/store.ts` | 423 | ARCHIVED | `archive/unwired/user-memory-learning/store.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/lib/user-memory-learning/types.ts` | 89 | ARCHIVED | `archive/unwired/user-memory-learning/types.ts` | Zero production runtime importers and zero external non-archived consumers; preserved under `archive/unwired/` |
| `src/stores/store-config-slices.ts` | 95 | KEPT-WITH-REASON | `src/stores/store-config-slices.ts` | CLI script / audit gate consumer (`scripts/check-boundaries.mjs`) |

> **W7-4 同步注记（`v2.41.0`）**：以上 217 项表格保留为 PR #44 裁决历史快照；现行 `module-atlas.generated.json` 与构建产物由 `npm run gen:atlas` / `npm run gen:check` 机械再生校验，并受 `eslint.config.js` C1–C16 依赖边界与 `scripts/size-ratchet-baseline.json` / `scripts/v8-ignore-baseline.json` 只降不升棘轮共同约束。

> **W7-4 补充归档记录**：`src/lib/novel/classification/index.ts` 由通配符 `export *` 收紧为显式具名类型导出后，机械图谱暴露 `classification-loader.ts`、`default-routes.ts`、`markdown-serializer.ts`、`route-applier.ts` 4 个未接线模块（其原唯一调用方 `build-context-pack-plugin.ts` 已在 PR #44 归档），现已连同 5 个配套 spec 一并归档至 `archive/unwired/novel-classification/`，活跃目录仅保留 `types.ts` 与 `index.ts` 的类型导出。
