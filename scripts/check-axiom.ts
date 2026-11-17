import { readFileSync } from 'node:fs';
import path from 'node:path';

import { EDGE_SPAN_ATTRIBUTE_KEYS, SPAN_ATTRIBUTE_KEYS } from '@merkur/shared';
import { Glob } from 'bun';
import { Cause, Exit, Metric, Schema } from 'effect';

import * as serverMetrics from '../apps/server/src/observability/metrics';
import { PERF_ROW_FIELD_NAMES } from '../apps/web/src/perf/perf-row';

/**
 * `check:axiom`: the Axiom organization in `infra/axiom/` against what the code emits.
 *
 * A monitor or chart query names spans, attributes, profiling fields and metrics by string,
 * and Axiom answers a query on a removed name with nothing at all: a threshold monitor on
 * nothing stays silent. So this gate reads the producers' own declarations (the server's
 * Effect metrics, the edge's Rust registrations, the span attribute keys and the profiling
 * row schema, including metrics that have never fired) and fails when a query names one
 * that no longer exists, reads a metric the wrong way for its kind, or reads a dataset or
 * view that is not there. Every metric a producer declares needs a chart that reads it or a
 * reason in `infra/axiom/metric-coverage.json` why a related chart stands in.
 *
 * It does not parse all of APL or MPL or run a query; `bash scripts/tofu.sh plan` and
 * Axiom's own validation do that on apply (`infra/README.md`).
 */

const ROOT = path.resolve(import.meta.dir, '..');
const AXIOM = path.join(ROOT, 'infra/axiom');
const DATASETS = new Map([
  ['mercury', 'events'],
  ['mercury-perf', 'perf'],
  ['mercury-metrics', 'metrics'],
]);
const PRODUCTION_VIEWS = new Set([
  'mercury-production',
  'mercury-production-server',
  'mercury-production-edge',
]);

// Every file is decoded where it enters; one that does not decode fails the gate by name.
const View = Schema.Struct({ description: Schema.String, apl: Schema.String });
const Monitor = Schema.Struct({
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  interval_minutes: Schema.Number,
  range_minutes: Schema.Number,
  operator: Schema.Literals(['Above', 'AboveOrEqual', 'Below', 'BelowOrEqual']),
  threshold: Schema.Number,
  all_environments: Schema.optionalKey(Schema.NonEmptyString),
  apl: Schema.optionalKey(Schema.String),
  mpl: Schema.optionalKey(Schema.String),
});
const Dashboard = Schema.Struct({
  description: Schema.optionalKey(Schema.String),
  sections: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Schema.String }))),
  charts: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      sectionId: Schema.optionalKey(Schema.String),
      query: Schema.Struct({
        apl: Schema.optionalKey(Schema.String),
        mpl: Schema.optionalKey(Schema.String),
      }),
    }),
  ),
  layout: Schema.Array(Schema.Struct({ i: Schema.String })),
});
const Coverage = Schema.Record(
  Schema.String,
  Schema.Struct({ charts: Schema.Array(Schema.String), reason: Schema.NonEmptyString }),
);

const failures: string[] = [];
const read = (file: string) => readFileSync(file, 'utf8');
const files = (pattern: string) =>
  [...new Glob(pattern).scanSync({ cwd: AXIOM })].sort().map((file) => path.join(AXIOM, file));
const name = (file: string) => path.basename(file).replace(/\.(json|yaml)$/, '');
const yaml = (file: string) => Bun.YAML.parse(read(file));
const json = (file: string) => JSON.parse(read(file));
const undecodable = (label: string, cause: Cause.Cause<Schema.SchemaError>) =>
  failures.push(`${label}: ${Cause.pretty(cause).split('\n').slice(0, 2).join(' ')}`);
const decodeView = Schema.decodeUnknownExit(View);
const decodeMonitor = Schema.decodeUnknownExit(Monitor);
const decodeDashboard = Schema.decodeUnknownExit(Dashboard);
const decodeCoverage = Schema.decodeUnknownExit(Coverage);

// Producers. A metric that has never fired is still declared here, which the live catalog
// cannot show: it keeps retired fields and lacks unborn ones.
const metricKinds = new Map<string, string>();
for (const metric of Object.values(serverMetrics)) {
  if (Metric.isMetric(metric)) metricKinds.set(metric.id, metric.type);
}
const edgeSource = read(path.join(ROOT, 'apps/edge/src/metrics.rs'));
for (const [, builder, metric] of edgeSource.matchAll(
  /\.([ifu][0-9]+_(?:counter|histogram|observable_gauge|observable_counter))\("([^"]+)"\)/g,
)) {
  if (builder === undefined || metric === undefined) continue;
  const kind = builder.includes('histogram')
    ? 'Histogram'
    : builder.includes('gauge')
      ? 'Gauge'
      : 'Counter';
  metricKinds.set(metric, kind);
}
for (const [, metric] of edgeSource.matchAll(/\("(merkur_edge_[^"]+)", &EGRESS_[A-Z_]+\)/g)) {
  if (metric !== undefined) metricKinds.set(metric, 'Gauge');
}
// Fail closed when the Rust registration shapes change: every edge metric literal must
// resolve to a kind above, or the coverage check below would pass on a partial list.
for (const [, metric] of edgeSource.matchAll(/"(merkur_edge_[a-z0-9_]+)"/g)) {
  if (metric !== undefined && !metricKinds.has(metric)) {
    failures.push(`apps/edge/src/metrics.rs: ${metric} has an unrecognized registration`);
  }
}
const spanKeys = new Set<string>([...SPAN_ATTRIBUTE_KEYS, ...EDGE_SPAN_ATTRIBUTE_KEYS]);
const perfFields = new Set<string>(PERF_ROW_FIELD_NAMES);

const views = new Map<string, { apl: string; dataset: string | undefined }>();
for (const file of files('views/*.yaml')) {
  const view = decodeView(yaml(file));
  if (Exit.isFailure(view)) undecodable(`views/${name(file)}`, view.cause);
  else views.set(name(file), { apl: view.value.apl, dataset: undefined });
}

// A query's sources: `['name']` at its start or opening a parenthesised subquery, followed by
// a pipe. Field references inside function calls are never followed by one.
const sources = (query: string) =>
  [...query.matchAll(/(?:^|\()\s*\['([^']+)'\]\s*(?=\|)/g)].map((match) => match[1] ?? '');

const usedMetrics = new Set<string>();
function checkApl(label: string, query: string, inView: boolean) {
  const read = sources(query);
  if (read.length === 0) failures.push(`${label}: no dataset or view at the start of the query`);
  let perf = false;
  for (const source of read) {
    const dataset = DATASETS.get(source);
    const view = views.get(source);
    if (dataset === 'metrics') failures.push(`${label}: APL over the metrics dataset`);
    else if (dataset === undefined && view === undefined) {
      failures.push(`${label}: reads ${source}, which is no dataset or view in infra/axiom`);
    } else if (view !== undefined && inView) {
      failures.push(`${label}: a view cannot read another view (${source})`);
    }
    if (source === 'mercury-perf' || view?.dataset === 'mercury-perf') perf = true;
  }
  if (/mercury_|mercury\.|mercury-(server|edge|browser|daemon)\b/.test(query)) {
    failures.push(`${label}: names a producer from before the merkur rename`);
  }
  for (const [, key] of query.matchAll(/\['attributes\.custom'\]\['([^']+)'\]/g)) {
    if (key?.startsWith('merkur.') && !spanKeys.has(key)) {
      failures.push(`${label}: no producer sets span attribute ${key}`);
    }
  }
  if (perf) {
    for (const field of query.match(/\bmerkur_[a-z_]+\b/g) ?? []) {
      if (!perfFields.has(field)) failures.push(`${label}: no profiling row has field ${field}`);
    }
  }
}

function checkMpl(label: string, query: string) {
  const head = query.split('|')[0]?.trim() ?? '';
  const prefix = '`mercury-metrics`:';
  if (!head.startsWith(prefix)) {
    failures.push(`${label}: MPL must select from mercury-metrics, not ${head}`);
    return;
  }
  const metric = head.slice(prefix.length).replaceAll('`', '');
  usedMetrics.add(metric);
  const kind = metricKinds.get(metric);
  if (kind === undefined) {
    failures.push(`${label}: no producer declares metric ${metric}`);
    return;
  }
  const increase = query.indexOf('| map increase');
  if (increase >= 0) {
    if (kind !== 'Counter' && kind !== 'Frequency') {
      failures.push(`${label}: map increase over a ${kind}`);
    }
    for (const stage of ['| align', '| group']) {
      const at = query.indexOf(stage);
      if (at >= 0 && at < increase) {
        failures.push(`${label}: aggregates before each series' increase`);
      }
    }
  }
  if (kind === 'Histogram' && !query.includes('interpolate_cumulative_histogram')) {
    failures.push(`${label}: a cumulative histogram read without interpolate_cumulative_histogram`);
  }
}

for (const [view, { apl }] of views) {
  const [source] = sources(apl);
  const entry = views.get(view);
  if (entry !== undefined && source !== undefined) entry.dataset = source;
  checkApl(`views/${view}`, apl, true);
}
// The production views are the contract monitors start from, so neither may disappear.
for (const view of PRODUCTION_VIEWS) {
  if (!views.has(view)) failures.push(`views/${view}: the production view is missing`);
}

for (const file of files('monitors/*.yaml')) {
  const label = `monitors/${name(file)}`;
  const decoded = decodeMonitor(yaml(file));
  if (Exit.isFailure(decoded)) {
    undecodable(label, decoded.cause);
    continue;
  }
  const monitor = decoded.value;
  const { apl, mpl } = monitor;
  if ((apl === undefined) === (mpl === undefined)) {
    failures.push(`${label}: needs exactly one of apl and mpl`);
  } else if (mpl !== undefined) checkMpl(label, mpl);
  else if (apl !== undefined) {
    checkApl(label, apl, false);
    // Production views hold the environment filter; a monitor over the events dataset that
    // reads past them must say why every environment belongs in its count.
    const direct = sources(apl).some((source) => source === 'mercury');
    if (direct && monitor.all_environments === undefined) {
      failures.push(`${label}: reads mercury directly; start from a production view`);
    }
    if (!direct && monitor.all_environments !== undefined) {
      failures.push(`${label}: all_environments on a monitor that reads a production view`);
    }
  }
}

const keyed = new Set(
  [
    ...read(path.join(ROOT, 'infra/axiom-dashboards.tf')).matchAll(/^\s+"([a-z0-9-]+)"\s+=\s+"/gm),
  ].map((match) => match[1]),
);
const chartIds = new Set<string>();
let charts = 0;
for (const file of files('dashboards/*.json')) {
  const label = `dashboards/${name(file)}`;
  if (!keyed.has(name(file))) failures.push(`${label}: no uid in infra/axiom-dashboards.tf`);
  keyed.delete(name(file));
  const decoded = decodeDashboard(json(file));
  if (Exit.isFailure(decoded)) {
    undecodable(label, decoded.cause);
    continue;
  }
  const dashboard = decoded.value;
  if ((dashboard.description ?? '').length > 1000) {
    failures.push(`${label}: description exceeds Axiom's 1000 characters`);
  }
  const sections = new Set((dashboard.sections ?? []).map((section) => section.id));
  const ids = new Set<string>();
  for (const chart of dashboard.charts) {
    charts++;
    if (ids.has(chart.id) || chartIds.has(chart.id))
      failures.push(`${label}: chart id ${chart.id} repeats`);
    ids.add(chart.id);
    chartIds.add(chart.id);
    if (chart.sectionId !== undefined && !sections.has(chart.sectionId)) {
      failures.push(`${label}/${chart.id}: unknown section ${chart.sectionId}`);
    }
    const { apl, mpl } = chart.query;
    if ((apl === undefined) === (mpl === undefined)) {
      failures.push(`${label}/${chart.id}: needs exactly one of apl and mpl`);
    } else if (mpl !== undefined) checkMpl(`${label}/${chart.id}`, mpl);
    else if (apl !== undefined) checkApl(`${label}/${chart.id}`, apl, false);
  }
  const placed = new Set<string>();
  for (const item of dashboard.layout) {
    if (!ids.has(item.i) || placed.has(item.i)) failures.push(`${label}: layout entry ${item.i}`);
    placed.add(item.i);
  }
  if (placed.size !== ids.size) failures.push(`${label}: a chart has no layout entry`);
}
for (const missing of keyed)
  failures.push(`infra/axiom-dashboards.tf: ${missing} has no JSON file`);

const decodedCoverage = decodeCoverage(json(path.join(AXIOM, 'metric-coverage.json')));
if (Exit.isFailure(decodedCoverage)) undecodable('metric-coverage.json', decodedCoverage.cause);
const coverage = Exit.isSuccess(decodedCoverage) ? decodedCoverage.value : {};
for (const metric of metricKinds.keys()) {
  if (usedMetrics.has(metric)) continue;
  const disposition = coverage[metric];
  if (disposition === undefined || disposition.charts.length === 0) {
    failures.push(`${metric}: no chart reads it and metric-coverage.json gives no reason`);
  } else if (disposition.charts.some((id) => !chartIds.has(id))) {
    failures.push(`${metric}: metric-coverage.json names a chart that no longer exists`);
  }
}
for (const metric of Object.keys(coverage)) {
  if (!metricKinds.has(metric))
    failures.push(`${metric}: metric-coverage.json names a removed metric`);
  else if (usedMetrics.has(metric)) {
    failures.push(`${metric}: metric-coverage.json explains a metric a chart already reads`);
  }
}

process.stdout.write(
  `check:axiom: ${views.size} views, ${files('monitors/*.yaml').length} monitors, ` +
    `${charts} charts; ${metricKinds.size} declared metrics, ${usedMetrics.size} read directly\n`,
);
for (const failure of failures) process.stdout.write(`  ${failure}\n`);
if (failures.length > 0) process.exitCode = 1;
