import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { HarnessError } from '../errors.js'
import { hashSpec } from '../util.js'
import { type BusyRetryOptions, withTransaction } from './database.js'
import { backfillTaskHistory } from './task-history.js'

type Migration = {
  readonly id: number
  readonly statements: readonly string[]
  readonly apply?: (db: DatabaseSync) => void
}

const BASELINE: Migration = {
  id: 1,
  statements: [
    `CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'in-progress', 'blocked', 'done', 'cancelled')),
      blocked_reason TEXT,
      spec TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE task_deps (
      task_id TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
      depends_on TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
      PRIMARY KEY (task_id, depends_on)
    )`,
    'CREATE INDEX idx_task_deps_depends_on ON task_deps (depends_on)',
    `CREATE TABLE session_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT NOT NULL,
      session TEXT NOT NULL,
      outcome TEXT NOT NULL,
      task_id TEXT
    )`,
    'CREATE INDEX idx_session_log_id ON session_log (id DESC)',
    `CREATE TABLE decisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ref TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      category TEXT,
      task_id TEXT,
      supersedes TEXT,
      created_at TEXT NOT NULL
    )`,
    'CREATE INDEX idx_decisions_id ON decisions (id DESC)',
    `CREATE TABLE handoff_sections (
      name TEXT PRIMARY KEY,
      body TEXT NOT NULL,
      position REAL NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE plan_sections (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      position REAL NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    'CREATE INDEX idx_plan_sections_position ON plan_sections (position)',
  ],
}

const KNOWLEDGE: Migration = {
  id: 2,
  statements: [
    `CREATE TABLE facts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ref TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL CHECK (kind IN ('gotcha', 'api-fact', 'insight', 'note')),
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      origin TEXT NOT NULL DEFAULT 'agent' CHECK (origin IN ('user', 'agent')),
      confidence REAL NOT NULL DEFAULT 1 CHECK (confidence >= 0 AND confidence <= 1),
      task_id TEXT,
      supersedes TEXT,
      valid_from TEXT,
      valid_to TEXT,
      created_at TEXT NOT NULL
    )`,
    'CREATE INDEX idx_facts_id ON facts (id DESC)',
    'CREATE INDEX idx_facts_kind ON facts (kind)',
    `CREATE VIRTUAL TABLE facts_fts USING fts5(
      title, body, content='facts', content_rowid='id', tokenize='porter unicode61'
    )`,
    `CREATE TRIGGER facts_ai AFTER INSERT ON facts BEGIN
      INSERT INTO facts_fts (rowid, title, body) VALUES (new.id, new.title, new.body);
    END`,
    `CREATE TRIGGER facts_ad AFTER DELETE ON facts BEGIN
      INSERT INTO facts_fts (facts_fts, rowid, title, body)
      VALUES ('delete', old.id, old.title, old.body);
    END`,
    `CREATE TRIGGER facts_au AFTER UPDATE ON facts BEGIN
      INSERT INTO facts_fts (facts_fts, rowid, title, body)
      VALUES ('delete', old.id, old.title, old.body);
      INSERT INTO facts_fts (rowid, title, body) VALUES (new.id, new.title, new.body);
    END`,
    `CREATE TABLE entities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL DEFAULT 'concept',
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE links (
      src_kind TEXT NOT NULL CHECK (src_kind IN ('fact', 'decision', 'task', 'plan', 'entity')),
      src_id TEXT NOT NULL,
      rel TEXT NOT NULL,
      dst_kind TEXT NOT NULL CHECK (dst_kind IN ('fact', 'decision', 'task', 'plan', 'entity')),
      dst_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (src_kind, src_id, rel, dst_kind, dst_id)
    )`,
    'CREATE INDEX idx_links_dst ON links (dst_kind, dst_id)',
    'CREATE INDEX idx_links_src ON links (src_kind, src_id)',
    `CREATE TRIGGER tasks_ad_links AFTER DELETE ON tasks BEGIN
      DELETE FROM links
      WHERE (src_kind = 'task' AND src_id = old.id) OR (dst_kind = 'task' AND dst_id = old.id);
    END`,
    `CREATE TRIGGER plan_sections_ad_links AFTER DELETE ON plan_sections BEGIN
      DELETE FROM links
      WHERE (src_kind = 'plan' AND src_id = old.id) OR (dst_kind = 'plan' AND dst_id = old.id);
    END`,
    `CREATE TRIGGER tasks_ad_facts_task AFTER DELETE ON tasks BEGIN
      UPDATE facts SET task_id = NULL WHERE task_id = old.id;
    END`,
  ],
}

const CONFIRMATIONS: Migration = {
  id: 3,
  statements: [
    `CREATE TABLE fact_confirmations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      fact_ref TEXT NOT NULL REFERENCES facts (ref) ON DELETE CASCADE,
      confirmed_at TEXT NOT NULL,
      note TEXT
    )`,
    'CREATE INDEX idx_fact_confirmations_ref ON fact_confirmations (fact_ref, confirmed_at)',
    `CREATE TRIGGER facts_ins_supersedes_format BEFORE INSERT ON facts
     WHEN new.supersedes IS NOT NULL
       AND (new.supersedes NOT GLOB 'F*' OR new.supersedes GLOB '*[^F0-9]*')
     BEGIN
       SELECT RAISE(ABORT, 'facts.supersedes must be an F-ref like F12');
     END`,
    `CREATE TRIGGER facts_upd_supersedes_format BEFORE UPDATE ON facts
     WHEN new.supersedes IS NOT NULL
       AND (new.supersedes NOT GLOB 'F*' OR new.supersedes GLOB '*[^F0-9]*')
     BEGIN
       SELECT RAISE(ABORT, 'facts.supersedes must be an F-ref like F12');
     END`,
  ],
}

const REVIEWS: Migration = {
  id: 4,
  statements: [
    `CREATE TABLE reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ref TEXT NOT NULL UNIQUE,
      task_id TEXT NOT NULL UNIQUE,
      round INTEGER NOT NULL DEFAULT 1,
      phase TEXT NOT NULL DEFAULT 'hunting' CHECK (phase IN ('hunting', 'refuting', 'fixing', 'verified', 'waived', 'escalated', 'abandoned')),
      risk TEXT NOT NULL DEFAULT 'medium' CHECK (risk IN ('low', 'medium', 'high', 'exempt')),
      base_ref TEXT,
      base_sha TEXT,
      head_sha TEXT,
      diff_hash TEXT,
      changed_paths TEXT NOT NULL DEFAULT '[]',
      oracle TEXT NOT NULL DEFAULT '',
      reviewer TEXT,
      fresh_context INTEGER NOT NULL DEFAULT 0,
      summary TEXT,
      verdict TEXT CHECK (verdict IS NULL OR verdict IN ('verified', 'verified-with-waivers', 'exempt', 'escalated')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      closed_at TEXT
    )`,
    'CREATE INDEX idx_reviews_task_id ON reviews (task_id)',
    `CREATE TABLE review_findings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      review_ref TEXT NOT NULL REFERENCES reviews (ref) ON DELETE CASCADE,
      round INTEGER NOT NULL,
      seq INTEGER NOT NULL,
      fingerprint TEXT NOT NULL,
      class_key TEXT,
      lens TEXT NOT NULL CHECK (lens IN ('correctness', 'security', 'data', 'tests', 'conventions', 'blast-radius', 'over-engineering', 'spec')),
      severity TEXT NOT NULL DEFAULT 'minor' CHECK (severity IN ('blocker', 'major', 'minor', 'nit')),
      status TEXT NOT NULL DEFAULT 'candidate' CHECK (status IN ('candidate', 'confirmed', 'refuted', 'plausible', 'fixed', 'waived', 'rejected', 'duplicate', 'pre-existing')),
      title TEXT NOT NULL,
      file TEXT NOT NULL,
      line INTEGER NOT NULL,
      claim TEXT NOT NULL,
      failure_mode TEXT NOT NULL,
      evidence TEXT NOT NULL,
      introduced_by_diff INTEGER NOT NULL DEFAULT 1,
      confidence REAL NOT NULL DEFAULT 0.5 CHECK (confidence >= 0 AND confidence <= 1),
      refuter TEXT,
      rebuttal TEXT,
      votes_for INTEGER NOT NULL DEFAULT 0,
      votes_against INTEGER NOT NULL DEFAULT 0,
      one_fact_that_would_overturn TEXT,
      class_scan TEXT,
      resolution TEXT,
      decision_ref TEXT,
      fixed_round INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      closed_at TEXT,
      UNIQUE (review_ref, fingerprint)
    )`,
    'CREATE INDEX idx_review_findings_review ON review_findings (review_ref, seq)',
    'CREATE INDEX idx_review_findings_status ON review_findings (review_ref, status)',
    `CREATE TABLE review_refutations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      review_ref TEXT NOT NULL REFERENCES reviews (ref) ON DELETE CASCADE,
      finding_id INTEGER NOT NULL REFERENCES review_findings (id) ON DELETE CASCADE,
      round INTEGER NOT NULL,
      refuter TEXT NOT NULL,
      verdict TEXT NOT NULL CHECK (verdict IN ('confirmed', 'refuted', 'plausible')),
      reasoning TEXT NOT NULL,
      kill_strategy TEXT NOT NULL,
      evidence TEXT NOT NULL,
      severity TEXT CHECK (severity IS NULL OR severity IN ('blocker', 'major', 'minor', 'nit')),
      one_fact_that_would_overturn TEXT,
      repro TEXT,
      created_at TEXT NOT NULL,
      UNIQUE (finding_id, refuter, round)
    )`,
    'CREATE INDEX idx_review_refutations_finding ON review_refutations (finding_id, round)',
    `CREATE TABLE review_checks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      review_ref TEXT NOT NULL REFERENCES reviews (ref) ON DELETE CASCADE,
      round INTEGER NOT NULL,
      name TEXT NOT NULL,
      command TEXT NOT NULL,
      exit_code INTEGER NOT NULL,
      output_digest TEXT,
      output_excerpt TEXT,
      created_at TEXT NOT NULL
    )`,
    'CREATE INDEX idx_review_checks_review ON review_checks (review_ref, round, name)',
    `CREATE TABLE review_coverage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      review_ref TEXT NOT NULL REFERENCES reviews (ref) ON DELETE CASCADE,
      round INTEGER NOT NULL,
      lens TEXT NOT NULL CHECK (lens IN ('correctness', 'security', 'data', 'tests', 'conventions', 'blast-radius', 'over-engineering', 'spec')),
      files_examined TEXT NOT NULL,
      result TEXT NOT NULL CHECK (result IN ('clean', 'findings')),
      evidence TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (review_ref, round, lens)
    )`,
    'CREATE INDEX idx_review_coverage_review ON review_coverage (review_ref, round)',
    `CREATE TRIGGER tasks_ad_reviews AFTER DELETE ON tasks BEGIN
      UPDATE reviews
      SET phase = 'abandoned', closed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE task_id = old.id AND phase NOT IN ('verified', 'waived', 'escalated', 'abandoned');
    END`,
  ],
}

const READINESS: Migration = {
  id: 5,
  statements: [
    `CREATE TABLE readiness_checks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
      revision INTEGER NOT NULL CHECK (typeof(revision) = 'integer' AND revision > 0),
      goal TEXT NOT NULL,
      acceptance TEXT NOT NULL,
      serves TEXT NOT NULL DEFAULT '[]',
      out_of_scope TEXT NOT NULL DEFAULT '[]',
      commands TEXT NOT NULL DEFAULT '[]',
      spec_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (task_id, revision)
    )`,
    'CREATE INDEX idx_readiness_task ON readiness_checks (task_id, revision DESC)',
  ],
}

const IDENTITY_AND_ARCHIVE: Migration = {
  id: 6,
  statements: [
    `CREATE TABLE project_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      project_id TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    'ALTER TABLE tasks ADD COLUMN archived_at TEXT',
    `CREATE TABLE task_tombstones (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE task_allocator (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      last_number INTEGER NOT NULL CHECK (typeof(last_number) = 'integer' AND last_number >= -1)
    )`,
    `CREATE TABLE task_dep_history (
      task_id TEXT NOT NULL,
      depends_on TEXT NOT NULL,
      released_at TEXT NOT NULL,
      reason TEXT NOT NULL,
      PRIMARY KEY (task_id, depends_on, released_at)
    )`,
    'CREATE INDEX idx_task_dep_history_depends_on ON task_dep_history (depends_on, task_id)',
    `CREATE TABLE task_id_anomalies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      source TEXT NOT NULL,
      detail TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (task_id, source, detail)
    )`,
  ],
  apply: (db) => {
    const at = new Date().toISOString()
    db.prepare(
      'INSERT INTO project_meta (id, project_id, name, created_at) VALUES (1, ?, ?, ?)',
    ).run(randomUUID(), 'default', at)
    db.prepare('INSERT INTO task_allocator (id, last_number) VALUES (1, -1)').run()
    backfillTaskHistory(db, at)
  },
}

const REVIEW_CYCLES_AND_SNAPSHOTS: Migration = {
  id: 7,
  statements: [
    `CREATE TABLE reviews_v7 (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ref TEXT NOT NULL UNIQUE,
      task_id TEXT NOT NULL,
      cycle INTEGER NOT NULL DEFAULT 1 CHECK (typeof(cycle) = 'integer' AND cycle >= 1),
      round INTEGER NOT NULL DEFAULT 1,
      phase TEXT NOT NULL DEFAULT 'hunting' CHECK (phase IN ('hunting', 'refuting', 'fixing', 'verified', 'waived', 'escalated', 'abandoned')),
      risk TEXT NOT NULL DEFAULT 'medium' CHECK (risk IN ('low', 'medium', 'high', 'exempt')),
      base_ref TEXT,
      base_sha TEXT,
      head_sha TEXT,
      diff_hash TEXT,
      changed_paths TEXT NOT NULL DEFAULT '[]',
      oracle TEXT NOT NULL DEFAULT '',
      reviewer TEXT,
      fresh_context INTEGER NOT NULL DEFAULT 0,
      summary TEXT,
      verdict TEXT CHECK (verdict IS NULL OR verdict IN ('verified', 'verified-with-waivers', 'exempt', 'escalated')),
      task_spec_hash TEXT,
      task_spec_snapshot TEXT,
      readiness_revision INTEGER CHECK (readiness_revision IS NULL OR (typeof(readiness_revision) = 'integer' AND readiness_revision >= 1)),
      lines_changed INTEGER CHECK (lines_changed IS NULL OR (typeof(lines_changed) = 'integer' AND lines_changed >= 0)),
      risk_justification TEXT,
      legacy INTEGER NOT NULL DEFAULT 0 CHECK (legacy IN (0, 1)),
      revoked_at TEXT,
      revoked_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      closed_at TEXT,
      CHECK (legacy = 1 OR (task_spec_hash IS NOT NULL AND task_spec_snapshot IS NOT NULL AND lines_changed IS NOT NULL))
    )`,
    `INSERT INTO reviews_v7
      (id, ref, task_id, cycle, round, phase, risk, base_ref, base_sha, head_sha, diff_hash, changed_paths, oracle, reviewer, fresh_context, summary, verdict, task_spec_hash, task_spec_snapshot, readiness_revision, lines_changed, risk_justification, legacy, revoked_at, revoked_reason, created_at, updated_at, closed_at)
     SELECT id, ref, task_id, 1, round, phase, risk, base_ref, base_sha, head_sha, diff_hash, changed_paths, oracle, reviewer, fresh_context, summary, verdict, NULL, NULL, NULL, NULL, NULL, 1, NULL, NULL, created_at, updated_at, closed_at
     FROM reviews`,
    'DROP TRIGGER tasks_ad_reviews',
    'DROP TABLE reviews',
    'ALTER TABLE reviews_v7 RENAME TO reviews',
    'CREATE INDEX idx_reviews_task_id ON reviews (task_id)',
    'CREATE UNIQUE INDEX idx_reviews_task_cycle ON reviews (task_id, cycle)',
    'CREATE UNIQUE INDEX idx_reviews_active_task ON reviews (task_id) WHERE revoked_at IS NULL',
    `CREATE TRIGGER tasks_ad_reviews AFTER DELETE ON tasks BEGIN
      UPDATE reviews
      SET phase = 'abandoned', closed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE task_id = old.id AND phase NOT IN ('verified', 'waived', 'escalated', 'abandoned');
    END`,
  ],
}

const REVIEW_CHECK_FRESHNESS: Migration = {
  id: 8,
  statements: [
    'ALTER TABLE review_checks ADD COLUMN head_sha TEXT',
    'ALTER TABLE review_checks ADD COLUMN diff_hash TEXT',
  ],
}

const REVIEW_EXEMPTION_DECISION: Migration = {
  id: 9,
  statements: ['ALTER TABLE reviews ADD COLUMN decision_ref TEXT'],
  apply: (db) => {
    const rows = db
      .prepare(
        `SELECT ref, summary FROM reviews
         WHERE decision_ref IS NULL AND verdict = 'exempt'
           AND (risk IN ('medium', 'high') OR summary LIKE 'Escalation waived by %')`,
      )
      .all() as unknown as { ref: string; summary: string | null }[]
    const update = db.prepare('UPDATE reviews SET decision_ref = ? WHERE ref = ?')
    const decisionExists = db.prepare('SELECT 1 AS present FROM decisions WHERE ref = ?')
    for (const row of rows) {
      const match = row.summary === null ? null : /\bD\d+\b/.exec(row.summary)
      if (match === null) continue
      if (decisionExists.get(match[0]) === undefined) continue
      update.run(match[0], row.ref)
    }
  },
}

const PLAN_HANDOFF_ORDER: Migration = {
  id: 10,
  statements: [
    'CREATE INDEX idx_plan_sections_order ON plan_sections (position, id)',
    'CREATE INDEX idx_handoff_sections_order ON handoff_sections (position, name)',
  ],
  apply: (db) => {
    const planTied = db
      .prepare('SELECT 1 FROM plan_sections GROUP BY position HAVING COUNT(*) > 1 LIMIT 1')
      .get()
    if (planTied !== undefined) {
      const planRows = db
        .prepare('SELECT id FROM plan_sections ORDER BY position ASC, id ASC')
        .all() as unknown as { id: string }[]
      const updatePlan = db.prepare('UPDATE plan_sections SET position = ? WHERE id = ?')
      for (const [index, row] of planRows.entries()) updatePlan.run(index + 1, row.id)
    }
    const handoffTied = db
      .prepare('SELECT 1 FROM handoff_sections GROUP BY position HAVING COUNT(*) > 1 LIMIT 1')
      .get()
    if (handoffTied !== undefined) {
      const handoffRows = db
        .prepare('SELECT name FROM handoff_sections ORDER BY position ASC, name ASC')
        .all() as unknown as { name: string }[]
      const updateHandoff = db.prepare('UPDATE handoff_sections SET position = ? WHERE name = ?')
      for (const [index, row] of handoffRows.entries()) updateHandoff.run(index + 1, row.name)
    }
  },
}

const FACT_SUPERSESSION_INDEX: Migration = {
  id: 11,
  statements: [
    'CREATE INDEX idx_facts_supersedes ON facts (supersedes) WHERE supersedes IS NOT NULL',
  ],
}

const TASK_SPEC_HASH: Migration = {
  id: 12,
  statements: ["ALTER TABLE tasks ADD COLUMN spec_hash TEXT NOT NULL DEFAULT ''"],
  apply: (db) => {
    const rows = db.prepare('SELECT id, spec FROM tasks').all() as unknown as {
      id: string
      spec: string
    }[]
    const update = db.prepare('UPDATE tasks SET spec_hash = ? WHERE id = ?')
    for (const row of rows) update.run(hashSpec(row.spec), row.id)
  },
}

const SESSION_IDENTITY_AND_CHECKPOINTS: Migration = {
  id: 13,
  statements: [
    `CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      task_id TEXT,
      workspace TEXT,
      branch TEXT,
      head TEXT,
      worktree TEXT,
      state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'interrupted', 'closed')),
      runtime_id TEXT,
      started_at TEXT NOT NULL,
      checkpointed_at TEXT,
      closed_at TEXT,
      outcome TEXT,
      interrupted_at TEXT,
      interrupt_reason TEXT,
      metadata TEXT NOT NULL DEFAULT '{}'
    )`,
    'CREATE INDEX idx_sessions_task ON sessions (task_id, started_at DESC, id DESC)',
    'CREATE INDEX idx_sessions_state ON sessions (state)',
    `CREATE TABLE session_checkpoints (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
      progress TEXT NOT NULL DEFAULT '',
      workspace TEXT,
      branch TEXT,
      head TEXT,
      worktree TEXT,
      metadata TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    )`,
    'CREATE INDEX idx_session_checkpoints_session ON session_checkpoints (session_id, id DESC)',
    'ALTER TABLE session_log ADD COLUMN session_id TEXT',
    'CREATE INDEX idx_session_log_session_id ON session_log (session_id)',
  ],
}

const SESSION_CLOSE_AND_REFS: Migration = {
  id: 14,
  statements: [
    `CREATE TABLE session_refs (
      session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
      ref TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (session_id, ref)
    )`,
    'CREATE INDEX idx_session_refs_ref ON session_refs (ref)',
    `CREATE TABLE session_close_requests (
      session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
      idempotency_key TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      response_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (session_id, idempotency_key)
    )`,
    'CREATE INDEX idx_session_close_requests_session ON session_close_requests (session_id)',
  ],
}

const REQUIREMENTS_AND_CRITERIA: Migration = {
  id: 15,
  statements: [
    `CREATE TABLE requirements (
      ref TEXT PRIMARY KEY,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE task_criteria (
      task_id TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
      ref TEXT NOT NULL,
      text TEXT NOT NULL,
      position INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (task_id, ref)
    )`,
    'CREATE INDEX idx_task_criteria_task ON task_criteria (task_id, position)',
    "ALTER TABLE tasks ADD COLUMN criteria_hash TEXT NOT NULL DEFAULT ''",
    'ALTER TABLE readiness_checks ADD COLUMN criteria TEXT',
    'ALTER TABLE readiness_checks ADD COLUMN criteria_hash TEXT',
    'ALTER TABLE readiness_checks ADD COLUMN requirements_hash TEXT',
    'ALTER TABLE reviews ADD COLUMN criteria_hash TEXT',
    'ALTER TABLE reviews ADD COLUMN requirements_hash TEXT',
    `CREATE TABLE review_criteria (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      review_ref TEXT NOT NULL REFERENCES reviews (ref) ON DELETE CASCADE,
      criterion_ref TEXT NOT NULL,
      round INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('verified', 'unverified')),
      evidence TEXT NOT NULL,
      decision_ref TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (review_ref, criterion_ref)
    )`,
    'CREATE INDEX idx_review_criteria_review ON review_criteria (review_ref)',
  ],
  apply: (db) => {
    const at = new Date().toISOString()
    backfillRequirements(db, at)
    backfillTaskCriteria(db, at)
    backfillReviewCriteriaHashes(db)
  },
}

const RISK_TIERS: Migration = {
  id: 16,
  statements: [
    `CREATE TABLE reviews_v16 (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ref TEXT NOT NULL UNIQUE,
      task_id TEXT NOT NULL,
      cycle INTEGER NOT NULL DEFAULT 1 CHECK (typeof(cycle) = 'integer' AND cycle >= 1),
      round INTEGER NOT NULL DEFAULT 1,
      phase TEXT NOT NULL DEFAULT 'hunting' CHECK (phase IN ('hunting', 'refuting', 'fixing', 'verified', 'waived', 'escalated', 'abandoned')),
      risk TEXT NOT NULL DEFAULT 'medium' CHECK (risk IN ('trivial', 'low', 'medium', 'high', 'critical', 'exempt')),
      base_ref TEXT,
      base_sha TEXT,
      head_sha TEXT,
      diff_hash TEXT,
      changed_paths TEXT NOT NULL DEFAULT '[]',
      oracle TEXT NOT NULL DEFAULT '',
      reviewer TEXT,
      reviewers TEXT NOT NULL DEFAULT '[]',
      fresh_context INTEGER NOT NULL DEFAULT 0,
      summary TEXT,
      verdict TEXT CHECK (verdict IS NULL OR verdict IN ('verified', 'verified-with-waivers', 'exempt', 'escalated')),
      task_spec_hash TEXT,
      task_spec_snapshot TEXT,
      readiness_revision INTEGER CHECK (readiness_revision IS NULL OR (typeof(readiness_revision) = 'integer' AND readiness_revision >= 1)),
      lines_changed INTEGER CHECK (lines_changed IS NULL OR (typeof(lines_changed) = 'integer' AND lines_changed >= 0)),
      risk_justification TEXT,
      decision_ref TEXT,
      criteria_hash TEXT,
      requirements_hash TEXT,
      legacy INTEGER NOT NULL DEFAULT 0 CHECK (legacy IN (0, 1)),
      revoked_at TEXT,
      revoked_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      closed_at TEXT,
      CHECK (legacy = 1 OR (task_spec_hash IS NOT NULL AND task_spec_snapshot IS NOT NULL AND lines_changed IS NOT NULL))
    )`,
    `INSERT INTO reviews_v16
      (id, ref, task_id, cycle, round, phase, risk, base_ref, base_sha, head_sha, diff_hash, changed_paths, oracle, reviewer, reviewers, fresh_context, summary, verdict, task_spec_hash, task_spec_snapshot, readiness_revision, lines_changed, risk_justification, decision_ref, criteria_hash, requirements_hash, legacy, revoked_at, revoked_reason, created_at, updated_at, closed_at)
     SELECT id, ref, task_id, cycle, round, phase, risk, base_ref, base_sha, head_sha, diff_hash, changed_paths, oracle, reviewer,
            CASE WHEN reviewer IS NULL THEN '[]' ELSE json_array(reviewer) END,
            fresh_context, summary, verdict, task_spec_hash, task_spec_snapshot, readiness_revision, lines_changed, risk_justification, decision_ref, criteria_hash, requirements_hash, legacy, revoked_at, revoked_reason, created_at, updated_at, closed_at
     FROM reviews`,
    'DROP TRIGGER IF EXISTS tasks_ad_reviews',
    'DROP TABLE reviews',
    'ALTER TABLE reviews_v16 RENAME TO reviews',
    'CREATE INDEX idx_reviews_task_id ON reviews (task_id)',
    'CREATE UNIQUE INDEX idx_reviews_task_cycle ON reviews (task_id, cycle)',
    'CREATE UNIQUE INDEX idx_reviews_active_task ON reviews (task_id) WHERE revoked_at IS NULL',
    `CREATE TRIGGER tasks_ad_reviews AFTER DELETE ON tasks BEGIN
      UPDATE reviews
      SET phase = 'abandoned', closed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE task_id = old.id AND phase NOT IN ('verified', 'waived', 'escalated', 'abandoned');
    END`,
  ],
}

const VERIFICATION_ONLY_PASS: Migration = {
  id: 17,
  statements: [
    'ALTER TABLE reviews ADD COLUMN verification_only INTEGER NOT NULL DEFAULT 0 CHECK (verification_only IN (0, 1))',
  ],
}

const CRITERIA_RETIREMENT_AND_READINESS_HASHES: Migration = {
  id: 18,
  statements: [
    'ALTER TABLE task_criteria ADD COLUMN retired_at TEXT',
    `CREATE TABLE readiness_requirement_snapshots (
      task_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      req_ref TEXT NOT NULL,
      req_text TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (task_id, revision, req_ref)
    )`,
    'CREATE INDEX idx_readiness_req_snapshots_task ON readiness_requirement_snapshots (task_id, revision)',
  ],
  apply: (db) => {
    const at = new Date().toISOString()
    backfillLegacyReferencedRequirements(db, at)
    backfillReadinessRequirementSnapshots(db, at)
    backfillReviewRequirementsHashes(db)
  },
}

const TASK_CLAIMS: Migration = {
  id: 19,
  statements: [
    `CREATE TABLE task_claims (
      task_id TEXT PRIMARY KEY REFERENCES tasks (id) ON DELETE CASCADE,
      owner TEXT NOT NULL,
      token TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'released', 'invalidated')),
      ttl_ms INTEGER NOT NULL CHECK (typeof(ttl_ms) = 'integer' AND ttl_ms > 0),
      claimed_at TEXT NOT NULL,
      renewed_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      released_at TEXT,
      invalidated_at TEXT,
      invalidated_reason TEXT
    )`,
    'CREATE INDEX idx_task_claims_state_expires ON task_claims (state, expires_at)',
  ],
}

const SCOPED_HANDOFF_SECTIONS: Migration = {
  id: 20,
  statements: [
    `CREATE TABLE handoff_sections_v20 (
      scope_kind TEXT NOT NULL DEFAULT 'global' CHECK (scope_kind IN ('global', 'project', 'task', 'worktree')),
      scope_id TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL,
      body TEXT NOT NULL,
      position REAL NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1 CHECK (typeof(revision) = 'integer' AND revision >= 1),
      deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
      deleted_reason TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (scope_kind, scope_id, name)
    )`,
    `INSERT INTO handoff_sections_v20
      (scope_kind, scope_id, name, body, position, revision, deleted, deleted_reason, updated_at)
     SELECT 'global', '', name, body, position, 1, 0, NULL, updated_at
     FROM handoff_sections`,
    'DROP TABLE handoff_sections',
    'ALTER TABLE handoff_sections_v20 RENAME TO handoff_sections',
    'CREATE INDEX idx_handoff_sections_order ON handoff_sections (scope_kind, scope_id, position, name)',
  ],
}

const FACT_CONFLICT_METADATA: Migration = {
  id: 21,
  statements: [
    'ALTER TABLE facts ADD COLUMN subject TEXT',
    'ALTER TABLE facts ADD COLUMN attribute TEXT',
    'ALTER TABLE facts ADD COLUMN value TEXT',
    'ALTER TABLE facts ADD COLUMN environment TEXT',
    `CREATE TABLE fact_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      fact_ref TEXT NOT NULL REFERENCES facts (ref) ON DELETE CASCADE,
      action TEXT NOT NULL CHECK (action IN ('dispute', 'qualify', 'supersede', 'resolve')),
      target_ref TEXT,
      environment TEXT,
      note TEXT NOT NULL,
      origin TEXT NOT NULL DEFAULT 'agent' CHECK (origin IN ('user', 'agent')),
      created_at TEXT NOT NULL
    )`,
    'CREATE INDEX idx_fact_events_fact ON fact_events (fact_ref, id)',
    'CREATE INDEX idx_fact_events_action ON fact_events (action, fact_ref)',
    'CREATE INDEX idx_facts_conflict_key ON facts (subject, attribute, environment)',
  ],
}

function criteriaDigest(rows: readonly { ref: string; text: string }[]): string {
  if (rows.length === 0) return ''
  const canonical = [...rows]
    .sort((left, right) => left.ref.localeCompare(right.ref))
    .map((row) => [row.ref, row.text])
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex')
}

function backfillRequirements(db: DatabaseSync, at: string): void {
  const sections = db
    .prepare('SELECT id, content FROM plan_sections ORDER BY position ASC, id ASC')
    .all() as unknown as { id: string; content: string }[]
  const textsByRef = new Map<string, Set<string>>()
  for (const section of sections) {
    for (const line of section.content.split(/\r?\n/)) {
      const table = /^\s*\|\s*(R\d{1,9})\s*\|\s*([^|]+?)\s*\|/.exec(line)
      let ref: string | null = null
      let text: string | null = null
      if (table !== null) {
        ref = (table[1] as string).toUpperCase()
        text = (table[2] as string).trim()
      } else {
        const inline = /^\s*(R\d{1,9})\s*[:.)]\s+(.+?)\s*$/.exec(line)
        if (inline !== null) {
          ref = (inline[1] as string).toUpperCase()
          text = (inline[2] as string).trim()
        }
      }
      if (ref === null || text === null || text.length === 0) continue
      if (!/^R(0|[1-9]\d{0,8})$/.test(ref)) continue
      const texts = textsByRef.get(ref) ?? new Set<string>()
      texts.add(text.replace(/\s+/g, ' ').trim())
      textsByRef.set(ref, texts)
    }
  }
  const insert = db.prepare(
    'INSERT INTO requirements (ref, text, created_at, updated_at) VALUES (?, ?, ?, ?)',
  )
  for (const [ref, texts] of [...textsByRef.entries()].sort(([left], [right]) =>
    left.localeCompare(right, undefined, { numeric: true }),
  )) {
    if (texts.size !== 1) continue
    const text = [...texts][0] as string
    if (text.length === 0) continue
    insert.run(ref, text, at, at)
  }
}

function backfillTaskCriteria(db: DatabaseSync, at: string): void {
  const tasks = db.prepare('SELECT id, spec FROM tasks ORDER BY id').all() as unknown as {
    id: string
    spec: string
  }[]
  const insert = db.prepare(
    `INSERT INTO task_criteria (task_id, ref, text, position, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
  const updateHash = db.prepare('UPDATE tasks SET criteria_hash = ? WHERE id = ?')
  for (const task of tasks) {
    const seen = new Map<string, string[]>()
    let ambiguous = false
    for (const line of task.spec.split(/\r?\n/)) {
      const match = /^\s*(?:[-*]\s*)?(AC\d{1,9})\s*[:.)-]\s+(.+?)\s*$/i.exec(line)
      if (match === null) continue
      const ref = (match[1] as string).toUpperCase()
      const text = (match[2] as string).trim()
      if (text.length === 0) continue
      if (!/^AC(0|[1-9]\d{0,8})$/.test(ref)) {
        ambiguous = true
        break
      }
      const list = seen.get(ref) ?? []
      list.push(text)
      if (list.length > 1) {
        ambiguous = true
        break
      }
      seen.set(ref, list)
    }
    if (ambiguous || seen.size === 0) continue
    const rows = [...seen.entries()].map(([ref, texts]) => ({ ref, text: texts[0] as string }))
    for (const [index, row] of rows.entries()) {
      insert.run(task.id, row.ref, row.text, index + 1, at, at)
    }
    updateHash.run(criteriaDigest(rows), task.id)
  }
}

function parseStoredStringArray(value: string | null): string[] {
  if (value === null) return []
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === 'string')
      : []
  } catch {
    return []
  }
}

function backfillLegacyReferencedRequirements(db: DatabaseSync, at: string): void {
  const rows = db.prepare('SELECT serves FROM readiness_checks').all() as unknown as {
    serves: string | null
  }[]
  const refs = new Set<string>()
  for (const row of rows) {
    for (const ref of parseStoredStringArray(row.serves)) {
      const normalized = ref.toUpperCase()
      if (/^R(0|[1-9]\d{0,8})$/.test(normalized)) refs.add(normalized)
    }
  }
  const exists = db.prepare('SELECT 1 FROM requirements WHERE ref = ?')
  const insert = db.prepare(
    'INSERT INTO requirements (ref, text, created_at, updated_at) VALUES (?, ?, ?, ?)',
  )
  for (const ref of [...refs].sort((left, right) =>
    left.localeCompare(right, undefined, { numeric: true }),
  )) {
    if (exists.get(ref) !== undefined) continue
    insert.run(
      ref,
      `Legacy requirement ${ref} (recovered from historical readiness citations; original text unavailable)`,
      at,
      at,
    )
  }
}

function backfillReadinessRequirementSnapshots(db: DatabaseSync, at: string): void {
  const rows = db
    .prepare(
      'SELECT task_id, revision, serves, requirements_hash FROM readiness_checks ORDER BY task_id, revision',
    )
    .all() as unknown as {
    task_id: string
    revision: number
    serves: string | null
    requirements_hash: string | null
  }[]
  const selectRequirement = db.prepare('SELECT text FROM requirements WHERE ref = ?')
  const insert = db.prepare(
    `INSERT OR IGNORE INTO readiness_requirement_snapshots
      (task_id, revision, req_ref, req_text, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  )
  const mismatchMarker = '[legacy requirement text snapshot unavailable after upgrade]'
  for (const row of rows) {
    const refs = parseStoredStringArray(row.serves)
      .map((ref) => ref.toUpperCase())
      .filter((ref) => /^R(0|[1-9]\d{0,8})$/.test(ref))
    if (refs.length === 0) continue
    const entries: { ref: string; text: string }[] = []
    for (const ref of refs) {
      const requirement = selectRequirement.get(ref) as unknown as { text: string } | undefined
      if (requirement === undefined) continue
      entries.push({ ref, text: requirement.text })
    }
    if (entries.length === 0) continue
    const digest = criteriaDigest(entries)
    const mismatched = row.requirements_hash !== null && row.requirements_hash !== digest
    for (const entry of entries) {
      insert.run(row.task_id, row.revision, entry.ref, mismatched ? mismatchMarker : entry.text, at)
    }
  }
}

function backfillReviewRequirementsHashes(db: DatabaseSync): void {
  const rows = db
    .prepare(
      `SELECT ref, task_id, readiness_revision FROM reviews
       WHERE legacy = 0 AND requirements_hash IS NULL AND readiness_revision IS NOT NULL
       ORDER BY id`,
    )
    .all() as unknown as { ref: string; task_id: string; readiness_revision: number }[]
  if (rows.length === 0) return
  const selectSnapshots = db.prepare(
    'SELECT req_ref, req_text FROM readiness_requirement_snapshots WHERE task_id = ? AND revision = ? ORDER BY req_ref',
  )
  const selectServes = db.prepare(
    'SELECT serves FROM readiness_checks WHERE task_id = ? AND revision = ? ORDER BY id DESC LIMIT 1',
  )
  const selectRequirement = db.prepare('SELECT text FROM requirements WHERE ref = ?')
  const update = db.prepare('UPDATE reviews SET requirements_hash = ? WHERE ref = ?')
  for (const row of rows) {
    const snapshots = selectSnapshots.all(row.task_id, row.readiness_revision) as unknown as {
      req_ref: string
      req_text: string
    }[]
    let entries: { ref: string; text: string }[] = snapshots.map((snapshot) => ({
      ref: snapshot.req_ref,
      text: snapshot.req_text,
    }))
    if (entries.length === 0) {
      const readiness = selectServes.get(row.task_id, row.readiness_revision) as unknown as
        | { serves: string | null }
        | undefined
      const refs = parseStoredStringArray(readiness?.serves ?? null)
        .map((ref) => ref.toUpperCase())
        .filter((ref) => /^R(0|[1-9]\d{0,8})$/.test(ref))
      entries = []
      for (const ref of refs) {
        const requirement = selectRequirement.get(ref) as unknown as { text: string } | undefined
        if (requirement !== undefined) entries.push({ ref, text: requirement.text })
      }
    }
    if (entries.length === 0) continue
    update.run(criteriaDigest(entries), row.ref)
  }
}

function backfillReviewCriteriaHashes(db: DatabaseSync): void {
  const rows = db
    .prepare(
      `SELECT r.ref AS review_ref, COALESCE(t.criteria_hash, '') AS criteria_hash
       FROM reviews r LEFT JOIN tasks t ON t.id = r.task_id
       WHERE r.legacy = 0 AND r.criteria_hash IS NULL`,
    )
    .all() as unknown as { review_ref: string; criteria_hash: string }[]
  const update = db.prepare('UPDATE reviews SET criteria_hash = ? WHERE ref = ?')
  for (const row of rows) update.run(row.criteria_hash, row.review_ref)
}

export const MIGRATIONS: readonly Migration[] = [
  BASELINE,
  KNOWLEDGE,
  CONFIRMATIONS,
  REVIEWS,
  READINESS,
  IDENTITY_AND_ARCHIVE,
  REVIEW_CYCLES_AND_SNAPSHOTS,
  REVIEW_CHECK_FRESHNESS,
  REVIEW_EXEMPTION_DECISION,
  PLAN_HANDOFF_ORDER,
  FACT_SUPERSESSION_INDEX,
  TASK_SPEC_HASH,
  SESSION_IDENTITY_AND_CHECKPOINTS,
  SESSION_CLOSE_AND_REFS,
  REQUIREMENTS_AND_CRITERIA,
  RISK_TIERS,
  VERIFICATION_ONLY_PASS,
  CRITERIA_RETIREMENT_AND_READINESS_HASHES,
  TASK_CLAIMS,
  SCOPED_HANDOFF_SECTIONS,
  FACT_CONFLICT_METADATA,
]

export function currentSchemaVersion(): number {
  const last = MIGRATIONS.at(-1)
  if (last === undefined) throw new HarnessError('invalid', 'no migrations defined')
  return last.id
}

const MIGRATION_IDS = new Set(MIGRATIONS.map((migration) => migration.id))
const LATEST_MIGRATION_ID = Math.max(...MIGRATION_IDS)
const FIRST_MIGRATION_ID = Math.min(...MIGRATION_IDS)

export type MigrateOptions = BusyRetryOptions & {
  afterLock?: () => void
}

function rejectUnknownVersions(unknown: readonly number[]): void {
  if (unknown.length === 0) return
  const label = unknown.length === 1 ? 'version' : 'versions'
  throw new HarnessError(
    'invalid',
    `database schema ${label} ${unknown.join(', ')} is newer than this server supports (migrations ${FIRST_MIGRATION_ID}-${LATEST_MIGRATION_ID}); unknown future schema — refusing to modify the database, upgrade the server or restore a pre-upgrade backup`,
  )
}

function unknownVersions(applied: Iterable<number>): number[] {
  return [...applied].filter((id) => !MIGRATION_IDS.has(id)).sort((left, right) => left - right)
}

export function assertSchemaSupported(db: DatabaseSync): void {
  const table = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
    .get()
  if (table === undefined) return
  const applied = (
    db.prepare('SELECT id FROM schema_migrations').all() as unknown as { id: number }[]
  ).map((row) => row.id)
  rejectUnknownVersions(unknownVersions(applied))
}

export function migrate(db: DatabaseSync, options: MigrateOptions = {}): void {
  if (db.isTransaction) {
    throw new HarnessError(
      'invalid',
      'cannot start a nested transaction: a transaction is already active on this connection',
    )
  }
  const fkRow = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number } | undefined
  const fkWasOn = fkRow?.foreign_keys === 1
  if (fkWasOn) db.exec('PRAGMA foreign_keys = OFF')
  try {
    withTransaction(
      db,
      () => {
        options.afterLock?.()
        db.exec(
          'CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)',
        )
        const appliedIds = (
          db.prepare('SELECT id FROM schema_migrations').all() as unknown as { id: number }[]
        ).map((row) => row.id)
        rejectUnknownVersions(unknownVersions(appliedIds))
        const applied = new Set(appliedIds)
        const pending = MIGRATIONS.filter((migration) => !applied.has(migration.id))
        if (pending.length === 0) return
        const record = db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)')
        for (const migration of pending) {
          for (const statement of migration.statements) db.exec(statement)
          migration.apply?.(db)
          record.run(migration.id, new Date().toISOString())
        }
        const violations = db.prepare('PRAGMA foreign_key_check').all() as unknown[]
        if (violations.length > 0) {
          throw new HarnessError(
            'invalid',
            `migration produced ${violations.length} foreign key violation(s); refusing to commit`,
          )
        }
      },
      options,
    )
  } finally {
    if (fkWasOn) db.exec('PRAGMA foreign_keys = ON')
  }
}
