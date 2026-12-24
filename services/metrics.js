/**
 * The metrics a Prometheus scraper reads from `/metrics`.
 *
 * This repository once had a `prometheus.yml` that scraped `app:5000/metrics`
 * every fifteen seconds, a load test that hit the same path, and `prom-client`
 * as a dependency the whole time, with no route that served any of it. The
 * scrape target did not exist, so the dashboards had nothing behind them.
 * That file and the stack around it have since gone from here; the route
 * stayed, and whoever runs this points a scraper of their own at it.
 *
 * It mattered more here than it would elsewhere, because the write-up for
 * this project is *about* claims that outran what was actually checked. "The
 * stack ships with Prometheus and Grafana" was true of the configuration and
 * false of the application. This file was the cheaper of the two fixes: make
 * the sentence true rather than soften it.
 *
 * The route is not this file's, and it does not answer to everybody: the
 * scraper sends METRICS_TOKEN as a bearer token. See operator-only.js.
 *
 * ## What is measured, and why these
 *
 * Default process metrics, plus the five numbers that would actually tell you
 * something is wrong with a collaborative editor:
 *
 *   - **operations, by outcome.** A rising `rejected` rate means clients are
 *     falling too far behind to rebase — the failure that compaction causes if
 *     the retention window is too small.
 *   - **catch-ups, by outcome.** The same signal seen from the reconnect side.
 *     A client that asks what it missed and is told to take a whole snapshot
 *     instead has lost whatever it had in flight, and the usual reason is that
 *     the room compacted past the revision it was holding. `snapshot` rising
 *     against `caught-up` is the retention window being too small, measured
 *     where users actually feel it.
 *   - **how long an operation takes to order.** Rebasing is linear in how far
 *     behind an operation was written, so this is the number that grows when a
 *     room accumulates history.
 *   - **history depth per room.** The input to the one above, and the thing
 *     compaction is supposed to bound.
 *   - **connected sockets and live rooms.** Load, and whether rooms are being
 *     cleaned up when the last person leaves.
 *
 * Deliberately not a per-room label on the counters. Room ids are user-supplied
 * and unbounded, and a label with unbounded cardinality is how a Prometheus
 * server runs out of memory. The per-room gauges are set at scrape time from a
 * bounded snapshot instead.
 */

const { said } = require('../log-line');

let client = null;
let registry = null;

const metrics = {};

/**
 * Set up the registry. Returns false if `prom-client` is unavailable, in which
 * case every function here is inert and `/metrics` reports that plainly rather
 * than pretending.
 */
function init() {
  if (registry) return true;
  try {
    client = require('prom-client');
  } catch (error) {
    console.log(`📊 Metrics: off (${said(error)})`);
    return false;
  }

  registry = new client.Registry();
  registry.setDefaultLabels({ app: 'collab-editor' });
  client.collectDefaultMetrics({ register: registry });

  metrics.operations = new client.Counter({
    name: 'collab_operations_total',
    help: 'Edits received by the server, by what happened to them',
    labelNames: ['outcome'],
    registers: [registry],
  });

  // No label for the revision asked from, or the room: both are client-supplied
  // and unbounded, the same cardinality trap the note above describes.
  metrics.catchUps = new client.Counter({
    name: 'collab_catch_ups_total',
    help: 'Reconnects asking what they missed, by what the server could give them',
    labelNames: ['outcome'],
    registers: [registry],
  });

  metrics.operationSeconds = new client.Histogram({
    name: 'collab_operation_duration_seconds',
    help: 'Time to order one edit, including rebasing it past concurrent ones',
    // Rebasing is single-digit microseconds shallow and tens of microseconds a
    // hundred revisions deep, so the interesting range is well under a
    // millisecond. The default buckets start at 5ms and would put everything in
    // the first one.
    buckets: [0.00005, 0.0001, 0.00025, 0.0005, 0.001, 0.005, 0.025, 0.1],
    registers: [registry],
  });

  metrics.sockets = new client.Gauge({
    name: 'collab_socket_connections',
    help: 'Currently connected sockets',
    registers: [registry],
  });

  metrics.rooms = new client.Gauge({
    name: 'collab_rooms_active',
    help: 'Rooms held in memory',
    registers: [registry],
  });

  metrics.historyDepth = new client.Gauge({
    name: 'collab_room_history_depth',
    help: 'Rebaseable operations retained for the deepest room',
    registers: [registry],
  });

  metrics.documentBytes = new client.Gauge({
    name: 'collab_document_bytes',
    help: 'Total size of the documents held in memory',
    registers: [registry],
  });

  console.log('📊 Metrics: on');
  return true;
}

const enabled = () => registry !== null;

/** One edit, and what became of it. */
function recordOperation(outcome, seconds) {
  if (!registry) return;
  metrics.operations.inc({ outcome });
  if (typeof seconds === 'number') metrics.operationSeconds.observe(seconds);
}

/**
 * One reconnect asking what it missed.
 *
 * `caught-up` got the operations after its revision and kept what it was
 * holding; `snapshot` was sent the whole document instead and lost it;
 * `rejected` was refused outright, which is the rate limit or a revision this
 * server never issued.
 */
function recordCatchUp(outcome) {
  if (!registry) return;
  metrics.catchUps.inc({ outcome });
}

function setSockets(count) {
  if (registry) metrics.sockets.set(count);
}

/**
 * Refresh the per-room gauges from a snapshot.
 *
 * Called at scrape time rather than on every edit: these are derived numbers, a
 * scrape is every fifteen seconds, and recomputing them on each keystroke would
 * make the measurement more expensive than the thing measured.
 */
function observeRooms(rooms) {
  if (!registry) return;
  metrics.rooms.set(rooms.length);
  metrics.historyDepth.set(rooms.reduce((worst, r) => Math.max(worst, r.history ?? 0), 0));
  metrics.documentBytes.set(rooms.reduce((total, r) => total + (r.documentBytes ?? 0), 0));
}

/** The exposition text, or null when metrics are off. */
async function text() {
  if (!registry) return null;
  return registry.metrics();
}

const contentType = () => (registry ? registry.contentType : 'text/plain');

module.exports = {
  init,
  enabled,
  recordOperation,
  recordCatchUp,
  setSockets,
  observeRooms,
  text,
  contentType,
};
