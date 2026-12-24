// Before anything else: the review service reads its key as it is loaded, and
// for a long time that was before the .env file had been read.
require('dotenv').config();

const express = require('express');
const app = express();
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const collabSocket = require('./collab-socket');
const interviewRoutes = require('./interview-routes');
const accountRoutes = require('./account-routes');
const keptInterviews = require('./kept-interviews');
const keptRecordings = require('./kept-recordings');
const accounts = require('./accounts');
const reviewRoutes = require('./review-routes');
const hostCookie = require('./host-cookie');
const interviews = require('./interviews');
const pagePolicies = require('./page-policies');
const otRooms = require('./ot-rooms');
const metrics = require('./services/metrics');
metrics.init();

/**
 * Redis, if it is configured — or null.
 *
 * "Configured" means an explicit REDIS_URL or REDIS_HOST. Without one the
 * defaults point at localhost, and trying that on a host with no Redis produces
 * a connection error on every boot for a feature nobody asked for. That is the
 * shape of the MongoDB failure in the other repository: a hard-coded
 * 127.0.0.1 that could never work in production and logged a stack trace at
 * every start.
 *
 * Configured and not answering yet is still on. It used to be off for the life
 * of the process: every interview anybody had saved was then "does not exist",
 * and everything typed until the next restart was kept nowhere. The client
 * goes on trying to connect by itself; until it does, a room or an interview
 * that is not already in memory cannot be read, and says so.
 */
async function connectStore() {
  if (!process.env.REDIS_URL && !process.env.REDIS_HOST) {
    console.log('💾 Document persistence: off (set REDIS_URL or REDIS_HOST to enable). Interviews will not survive a restart.');
    return null;
  }
  try {
    const redisService = require('./services/redis');
    const connected = await redisService.connect();
    console.log(`💾 Document persistence: on${connected ? '' : ' (Redis is not answering yet; still trying)'}`);
    return redisService;
  } catch (error) {
    console.log(`💾 Document persistence: off (${error.message})`);
    return null;
  }
}

// Import AI and enhanced services (with fallbacks)
let aiCodeReviewService;
let logger = console; // Fallback to console if logger service not available

try {
  aiCodeReviewService = require('./services/aiCodeReview');
  console.log('✅ AI Code Review service loaded');
} catch (error) {
  console.log('⚠️ AI Code Review service not available:', error.message);
  // Create a mock service to prevent errors
  aiCodeReviewService = {
    initialize: () => {},
    getMetrics: () => ({ isEnabled: false, provider: 'none', isFree: false })
  };
}

try {
  logger = require('./services/logger');
  console.log('✅ Logger service loaded');
} catch (error) {
  console.log('⚠️ Logger service not available, using console');
}

// Initialize services
console.log('🤖 Initializing AI Code Review service...');
aiCodeReviewService.initialize();

// The review service keeps when each interview asked, to hold it to its
// allowance. Hourly, what is old is let go. Not a reason to keep the process alive.
setInterval(() => {
  try {
    aiCodeReviewService.cleanup();
  } catch (error) {
    console.error('AI Code Review cleanup failed:', error.message);
  }
}, 60 * 60 * 1000).unref();

/*
 * Whose address a request is from.
 *
 * This runs behind its host's proxy, and without being told so Express reads
 * the proxy's address as everybody's: every limit counted per address was one
 * count shared by all visitors, so a hundred and twenty interviews an hour was
 * the whole site's allowance and not one person's. Trusting one hop reads the
 * address that proxy saw. More than there are is how a client gets to state
 * its own address in a header, so the figure is the deployment's to raise
 * (TRUST_PROXY) and never guessed upward here.
 */
const hops = Number(process.env.TRUST_PROXY ?? (process.env.NODE_ENV === 'production' ? 1 : 0));
app.set('trust proxy', Number.isInteger(hops) && hops >= 0 ? hops : 0);

// Middleware setup
pagePolicies.attach(app);
const jsonBody = express.json({ limit: '1mb' });
app.use((req, res, next) =>
  interviewRoutes.readsOwnBody(req) || accountRoutes.readsOwnBody(req) ? next() : jsonBody(req, res, next)
);

const server = http.createServer(app);
/** Set once this process has been told to stop; see `stop`, at the end. */
let stopping = false;
/*
 * Which pages may open a socket here.
 *
 * The page is served by this process, so in production the answer is this
 * site and nothing else. It used to be any site at all, with cookies: `origin:
 * true` answers every origin with its own name. And CORS is only asked about
 * the polling transport; a WebSocket is not subject to it, so the same rule
 * is applied to the handshake itself, whichever transport it is for.
 *
 * A request with no Origin is not from a page: it is the test harnesses, and
 * anything else that is not a browser and so has no cookies to be tricked
 * out of. ALLOWED_ORIGINS, comma-separated, is for a deployment whose pages
 * really are served from somewhere else, and for the dev server on 3000.
 */
const otherOrigins = (process.env.ALLOWED_ORIGINS ?? (process.env.NODE_ENV === 'production' ? '' : 'http://localhost:3000'))
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);
// And nobody once this process has been told to stop: a browser it has just
// let go would otherwise come straight back, and type into rooms that have
// been written for the last time.
const mayConnect = ({ headers }) => !stopping && (hostCookie.fromThisSite(headers) || otherOrigins.includes(headers.origin));

const io = new Server(server, {
  cors: { origin: otherOrigins, methods: ['GET', 'POST'], credentials: true },
  allowRequest: (req, decide) => decide(null, mayConnect(req)),
  // The largest message taken, half the default. The biggest things a
  // browser sends are an edit as long as a document may be and a program's
  // output, and either fits several times over whatever it is written in.
  maxHttpBufferSize: 512 * 1024,
});

// Health check endpoints (required for Render deployment)
app.get('/health', (req, res) => {
  res.status(200).json({ 
    status: 'healthy',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    version: require('./package.json').version
  });
});

/** What a Prometheus scraper reads. See services/metrics.js. */
app.get('/metrics', async (req, res) => {
  if (!metrics.enabled()) {
    // Said plainly rather than returning an empty 200, which a scraper cannot
    // tell from an application that simply has nothing to report.
    return res.status(503).type('text/plain').send('# metrics unavailable: prom-client failed to load\n');
  }
  // Derived gauges are refreshed here rather than on every keystroke — and,
  // for the socket count, rather than on connect and disconnect. Engine.IO has
  // not decremented `clientsCount` yet when the `disconnect` event fires, so a
  // gauge maintained from those events climbs and never comes back down. Read
  // at scrape time it is simply correct.
  metrics.setSockets(io.engine.clientsCount);
  metrics.observeRooms(otRooms.stats());
  res.set('Content-Type', metrics.contentType());
  return res.send(await metrics.text());
});

app.get('/health/detailed', (req, res) => {
  const memUsage = process.memoryUsage();
  
  res.json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    version: require('./package.json').version,
    memory: {
      rss: Math.round(memUsage.rss / 1024 / 1024) + ' MB',
      heapUsed: Math.round(memUsage.heapUsed / 1024 / 1024) + ' MB',
      heapTotal: Math.round(memUsage.heapTotal / 1024 / 1024) + ' MB',
      external: Math.round(memUsage.external / 1024 / 1024) + ' MB'
    },
    environment: process.env.NODE_ENV || 'production',
    nodeVersion: process.version,
    platform: process.platform,
    features: {
      aiCodeReview: aiCodeReviewService.getMetrics().isEnabled,
      realTimeCollaboration: true
    },
    // Operational transform state, per room. `history` is the number of
    // operations still rebaseable; it is the figure that decides how expensive a
    // late operation is, so it is worth being able to see it from outside.
    // Without the rooms' names: this is answered to anybody, and an
    // interview's address is all it takes to walk into one.
    documents: otRooms.stats().map(({ roomId, ...figures }) => figures)
  });
});

// API routes
app.get('/api/status', (req, res) => {
  const aiMetrics = aiCodeReviewService.getMetrics();
  res.json({ 
    status: 'online', 
    mode: process.env.NODE_ENV || 'production', 
    timestamp: new Date().toISOString(),
    platform: 'Render',
    features: {
      aiCodeReview: aiMetrics.isEnabled,
      aiProvider: aiMetrics.provider || 'none',
      isFree: aiMetrics.isFree || false
    }
  });
});

reviewRoutes.attach(app, aiCodeReviewService);
interviewRoutes.attach(app);
accountRoutes.attach(app);

pagePolicies.serveBuild(app, path.join(__dirname, 'build'));

// The protocol itself lives in collab-socket.js, shared with the other
// server. It was duplicated in both for a long time and the copies drifted;
// that file says how.
collabSocket.attach(io);

const PORT = process.env.PORT || 5000;

// ot-core is an ES module and this file is CommonJS on Node 18, so it is
// loaded asynchronously. The port opens only once it has, because a room
// that accepts edits before it can order them is worse than one that is
// briefly unavailable.
// Redis is optional. If it is not configured, persistence stays off and
// everything else works as before. A store that cannot be reached never stops
// two people typing in a room that is open; it does stop a room being opened
// cold, because opening it empty is how the saved one gets written over.
connectStore()
  .then((redisStore) => {
    // The same optional store, for the same reason: with one, an interview
    // and its host survive a restart alongside the document.
    interviews.use(redisStore);
    return otRooms.init(redisStore);
  })
  // Accounts are optional too, but asked for and not to be had is a reason
  // not to start: see `accounts.start`.
  .then(() =>
    accounts.start(process.env, { forgotten: interviewRoutes.forgetHere }).catch((error) => {
      throw new Error(`accounts could not be started: ${error.message}`);
    })
  )
  // With accounts, an interview can be somebody's, and is then kept in the database.
  .then((withAccounts) => {
    if (!withAccounts) return;
    interviews.keepOn(keptInterviews);
    keptRecordings.start();
  })
  .then(() => {
  server.listen(PORT, '0.0.0.0', () => {
      console.log(`🚀 Server running on port ${PORT}`);
      console.log(`📡 Socket.IO server ready for connections`);
      console.log(`🌍 Environment: ${process.env.NODE_ENV || 'production'}`);
      console.log(`🤖 AI Code Review: ${aiCodeReviewService.getMetrics().isEnabled ? 'Enabled' : 'Disabled'}`);
  });
  })
  .catch((error) => {
    console.error('Refusing to start:', error);
    process.exit(1);
  });

/*
 * Being stopped.
 *
 * A deploy stops this process with SIGTERM, and until now that was the end of
 * it mid-sentence: a room is written to the store a couple of seconds after
 * its last edit, so whatever was typed in those seconds, in every open room,
 * was gone when the new process read the store. Now nobody new is let in,
 * the sockets are closed, which sends each browser to reconnect to the
 * process that replaces this one, and every room that has changed is written
 * before this one goes.
 */
const STOP_PATIENCE_MS = 8000;

async function stop(why, code = 0) {
  if (stopping) return;
  stopping = true;
  console.log(`🛑 ${why}: saving open rooms and stopping`);
  // A store that does not answer is not a reason never to exit.
  setTimeout(() => process.exit(code || 1), STOP_PATIENCE_MS).unref();
  try {
    // Sockets first, so that nothing typed arrives after the rooms are
    // written. Not `io.close`, which also waits for every idle HTTP
    // connection to go away, and on Node 18 they do not.
    server.close();
    io.disconnectSockets(true);
  } catch (error) {
    // Whatever went wrong letting people go, their rooms are still written.
    console.error('Closing the connections did not go cleanly:', error.message);
  }
  try {
    const saved = await otRooms.saveAll();
    console.log(`💾 ${saved} open room(s) saved`);
  } catch (error) {
    console.error('Saving the open rooms did not go cleanly:', error.message);
  }
  try {
    const kept = await keptRecordings.saveAll();
    if (kept) console.log(`💾 ${kept} recording(s) saved`);
    await accounts.stop();
  } catch (error) {
    console.error('Closing the database did not go cleanly:', error.message);
  } finally {
    process.exit(code);
  }
}

process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));

// A promise nobody was waiting on has failed. Node's answer is to end the
// process, and every interview in it; one stray failure is not worth that.
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection:', reason instanceof Error ? reason.stack : reason);
});

// After this the process cannot be trusted to carry on, so it does not: but
// it saves what people have typed before it goes.
process.on('uncaughtException', (error) => {
  console.error('Uncaught exception:', error.stack ?? error);
  stop('uncaught exception', 1);
});

module.exports = app;
