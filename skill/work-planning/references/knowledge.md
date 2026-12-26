# Knowledge reference

The store keeps append-only **facts** in a graph alongside the plan and board. Populate
it one small call at the moment of discovery — not batch-written at the end. Decisions
and facts are different: a decision is a binding rule/choice with rationale and a
rejected alternative (`decision_append`, `D` refs); a fact is an observation — gotcha,
measured API behavior, insight or note (`fact_add`, `F` refs). Link a fact to the
decision it supports rather than duplicating it.

## Route and record

1. **Route correctly.** Binding rules/choices → `decision_append`; observations/quirks →
   `fact_add` (`kind`: `gotcha|api-fact|insight|note`). Never duplicate a decision as a
   fact; link them (`fact:F1 —recorded-as→ decision:D5`).
2. **Link at write time.** Pass `links` to `fact_add` so the fact is connected
   immediately: `{rel:"affects", dst:"entity:storage-layer"}`,
   `{rel:"discovered-in", dst:"task:T3"}`. Entities (components, files, technologies) are
   auto-created; unlinked facts are hard to find again. Use `fact_link` to add edges and
   `fact_neighbourhood` to walk them.
3. **Provenance and certainty.** `origin:"user"` for human-stated knowledge (ranks
   higher), `origin:"agent"` for inferences; lower `confidence` for uncertain guesses.
   User facts and high-confidence facts rank above uncertain agent inferences.
4. **Retire, never rewrite.** When a fact stops being true, `fact_add` a corrected fact
   with `supersedes:"F<n>"` or bound it with `validFrom`/`validTo`. A successor hides a
   predecessor only while the successor is currently date-valid; chains and duplicate
   successors resolve deterministically. Exact refs and `includeSuperseded` preserve
   originals; stale facts remain visible with a `stale`/`needsVerification` marker.
5. **Check before duplicating.** `fact_add` returns `similar` existing facts — read them
   and supersede or link rather than recording the same quirk twice.
6. **Retrieve by walking.** `fact_search` is ranked FTS5/bm25 with porter stemming and
   Unicode terms (lexical morphology, not semantic synonyms/embeddings). Filters cover
   kind, origin, task and entity; results are bounded previews with cursors — use
   `fact_get` for full bodies/confirmations. `fact_neighbourhood` starts from
   `entity:<component>` or a ref and returns typed links.
7. **Re-confirm what you re-verify.** `fact_confirm(ref, note)` appends a confirmation
   instead of editing; confirmation history drives staleness (90+ days).
8. **Clean when noisy.** `fact_health` reports orphans, duplicate-title pairs, unused
   entities and stale facts. Supersede duplicates, confirm/retire stale facts. Admin-only
   cleanup (`entity_merge` alias folding, `fact_unlink` edge removal) is advertised by
   the `admin`/`all` profiles only; `core`, `memory`, and `development` sessions should
   record links and corrections instead of calling them.
9. **Assemble bounded context.** `context_for_task` (read-only) combines graph links,
   dependencies, task-linked facts/decisions, readiness-served refs, past review findings
   and component/path/keyword matches under a UTF-8 byte budget with detail handles.

## Visibility and drift

- Ordinary search/resources/health hide facts superseded by a currently valid successor
  and expired/future facts; decisions hidden by a current successor are excluded from
  ordinary retrieval (`decision_list includeSuperseded` and `harness://decisions/history`
  preserve history).
- `fact_search` and `decision_list` return bounded projections with `total`,
  `nextCursor` and `truncated`; continue pagination with the supplied cursor.
- Use the `drift-report` prompt (optionally scoped with `focus`) to re-verify stale
  facts against the live code, and `fact_confirm` / `fact_add(supersedes)` to resolve.
- Hand-authoring a code-structure graph is an anti-pattern: derive code structure with
  tree-sitter/LSP or delegate it; the knowledge graph links knowledge to entities.
