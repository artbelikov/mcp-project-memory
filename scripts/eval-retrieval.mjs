import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { tsImport } from 'tsx/esm/api'

const database = await tsImport('../src/db/database.ts', import.meta.url)
const storeModule = await tsImport('../src/store.ts', import.meta.url)
const evaluationModule = await tsImport('../src/evaluation/retrieval.ts', import.meta.url)

const dir = await mkdtemp(path.join(tmpdir(), 'mcp-project-memory-eval-'))
const dbPath = path.join(dir, 'harness.db')
const db = database.openDatabase(dbPath)
try {
  const store = storeModule.createHarnessStore(db, { reviewGate: 'off', readinessGate: 'off' })
  const evaluation = evaluationModule.evaluateRetrieval(store)
  const report = {
    corpusVersion: evaluation.corpusVersion,
    splits: {
      tune: evaluation.candidate.tune.queryCount,
      heldout: evaluation.candidate.heldout.queryCount,
    },
    baseline: {
      overall: evaluation.baseline.overall,
      tune: evaluation.baseline.tune,
      heldout: evaluation.baseline.heldout,
    },
    candidate: {
      overall: evaluation.candidate.overall,
      tune: evaluation.candidate.tune,
      heldout: evaluation.candidate.heldout,
      byCategory: evaluation.candidate.byCategory,
    },
    gates: evaluation.gates,
    misses: evaluation.misses,
    t40Recommendation: evaluation.t40Recommendation,
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  if (!evaluation.gates.keptOnlyGains) process.exitCode = 1
} finally {
  database.closeDatabase(db)
  await rm(dir, { recursive: true, force: true })
}
