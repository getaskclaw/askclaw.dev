#!/usr/bin/env node
// Generates public/leaderboard.json deterministically from src/data/*.json.
// Excludes lane-pages.json skipped_lanes (e.g. frozen crof) so machine consumers
// only see active, indexable lanes. Run with --check to verify freshness.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = resolve(root, 'src/data');
const outPath = resolve(root, 'public/leaderboard.json');
const checkOnly = process.argv.includes('--check');

// Must match MODEL_MERGE in src/utils/lane-pages.ts.
const MODEL_MERGE = {
  'deepseek-flash': 'deepseek',
  'deepseek-v4.1-flash': 'deepseek',
  'laguna-s-2.1-free-nous': 'laguna-s-2.1',
  'laguna-s-2.1-free-commandcode': 'laguna-s-2.1',
  'swe-2-max': 'swe-2',
};

const readJson = (name) => JSON.parse(readFileSync(resolve(dataDir, name), 'utf8'));

const axesLanes = readJson('axes.json');
const axesNew = readJson('axes-new.json');
const siteData = readJson('site-data.json');
const provenance = readJson('axes.provenance.json');
const lanePages = readJson('lane-pages.json');

const skipped = new Set(lanePages.skipped_lanes ?? []);
const siteBase = 'https://askclaw.dev';

function githubResultUrl(repo, file) {
  if (!repo) return null;
  if (file && file.includes('/')) {
    const rel = file.slice(file.indexOf('/') + 1);
    return `https://github.com/getaskclaw/${repo}/blob/main/${rel}`;
  }
  return `https://github.com/getaskclaw/${repo}`;
}

function buildAxesMap(axisObj, perfAx) {
  const out = {};
  for (const [axisId, val] of Object.entries(axisObj ?? {})) {
    const entry = { passed: val.p, total: val.n };
    if (val.na !== undefined) entry.na = val.na;
    const timing = perfAx?.[axisId];
    if (Array.isArray(timing) && timing.length === 2) {
      entry.time_s_total = timing[0];
      entry.time_n = timing[1];
    }
    out[axisId] = entry;
  }
  return out;
}

const lanes = axesLanes
  .filter((row) => !skipped.has(row.id))
  .map((row) => {
    const perf = siteData.lanes?.[row.id] ?? {};
    const rawSlug = lanePages.lanes?.[row.id]?.model_slug ?? null;
    const mergedSlug = rawSlug ? (MODEL_MERGE[rawSlug] ?? rawSlug) : null;
    return {
      lane_id: row.id,
      model: row.name,
      provider_lane: row.vendor,
      week: row.wk,
      score: row.total,
      denominator: row.n,
      cases: row.cases,
      median_time_s: perf.t_med ?? null,
      p90_time_s: perf.t_p90 ?? null,
      total_time_s: perf.t_total ?? null,
      time_n: perf.t_n ?? null,
      total_tokens: perf.tok ?? null,
      tokens_n: perf.tok_n ?? null,
      repo: row.repo ? `getaskclaw/${row.repo}` : null,
      source_result_url: githubResultUrl(row.repo, row.file),
      detail_page_url: mergedSlug ? `${siteBase}/en/${mergedSlug}/` : null,
      detail_page_url_zh: mergedSlug ? `${siteBase}/${mergedSlug}/` : null,
      axes: buildAxesMap(row.axis, perf.ax),
    };
  })
  .sort((a, b) => {
    if ((b.score ?? 0) !== (a.score ?? 0)) return (b.score ?? 0) - (a.score ?? 0);
    const ta = a.median_time_s ?? Number.MAX_SAFE_INTEGER;
    const tb = b.median_time_s ?? Number.MAX_SAFE_INTEGER;
    if (ta !== tb) return ta - tb;
    return a.lane_id.localeCompare(b.lane_id);
  });

const newBoard = axesNew.map((row) => ({
  lane_id: row.id,
  model: row.name,
  provider_lane: row.vendor,
  week: row.wk,
  board: row.board ?? 'new',
  score: row.total,
  denominator: row.n,
  score_label: `${row.total}\u2032/${row.n}`,
  cases: row.cases,
  repo: row.repo ? `getaskclaw/${row.repo}` : null,
  source_result_url: githubResultUrl(row.repo, row.file),
  axes: buildAxesMap(row.axis, null),
}));

const doc = {
  schema_version: 'amber-leaderboard-v1',
  benchmark: 'AMBER (sealed-in-amber historical replay evaluation)',
  publisher: 'AskClaw',
  source_url: `${siteBase}/en/`,
  source_schema: siteData.schema,
  rule_version: siteData.rule_version,
  snapshot_at: provenance.snapshot_created_at_utc,
  provenance: {
    amber_run_commit: provenance.amber_run_commit,
    axes_sha256: provenance.axes_sha256,
    axes_new_sha256: provenance.axes_new_sha256,
    site_data_sha256: provenance.site_data_sha256,
  },
  excluded_lanes: [...skipped].sort(),
  scoring_note:
    'Private real-event case library, public pre-registered scoring. Each lane is evaluated on up to 24 sealed historical replay cases across 10 axes (build + judge groups). new_board entries carry prime scores (e.g. 18\u2032/24) and are tracked separately from legacy lanes. Runtime sealing does not guarantee clean training data.',
  links: {
    llms_txt: `${siteBase}/llms.txt`,
    rank_page: `${siteBase}/en/rank/`,
    claim_consistency_page: `${siteBase}/en/claim/`,
    notes_page: `${siteBase}/en/notes/`,
    methodology_spec: 'https://github.com/getaskclaw/amber/blob/main/AMBER-Core-Specification.md',
    hash_index: 'https://github.com/getaskclaw/amber/blob/main/hash-index/v2026-09.md',
    github_org: 'https://github.com/getaskclaw',
  },
  groups: (siteData.groups ?? []).map((g) => ({
    id: g.id,
    name_en: g.name_en,
    name_zh: g.name_zh,
    hint_en: g.hint_en,
    hint_zh: g.hint_zh,
  })),
  axes: (siteData.axes ?? []).map((a) => ({
    id: a.id,
    group: a.grp,
    name_en: a.name_en,
    name_zh: a.name_zh,
    hint_en: a.hint_en,
    hint_zh: a.hint_zh,
  })),
  lane_count: lanes.length,
  lanes,
  new_board: newBoard,
};

const rendered = JSON.stringify(doc, null, 2) + '\n';

if (checkOnly) {
  if (!existsSync(outPath) || readFileSync(outPath, 'utf8') !== rendered) {
    console.error('public/leaderboard.json is out of date; run npm run leaderboard-json');
    process.exit(1);
  }
  console.log(`public/leaderboard.json OK (${lanes.length} lanes, ${newBoard.length} new_board)`);
} else {
  writeFileSync(outPath, rendered, 'utf8');
  console.log(`wrote public/leaderboard.json (${rendered.length} bytes, ${lanes.length} lanes, ${newBoard.length} new_board, excluded: ${doc.excluded_lanes.join(',') || 'none'})`);
}
