# Chaos harness

Does this editor still converge when the network misbehaves?

`test-convergence.mjs` asks whether two well-behaved clients agree. This asks
the question production actually poses: many clients, typing at once, on
connections that drop, stall and come back — does every replica still end up
holding the same document as the server?

## Why a load test cannot answer that

A load test measures whether the server keeps up. It has
no idea what the right answer is. Two clients finishing a session with
different documents is not an error, a timeout or a dropped connection — it is
two successful requests. The graphs stay green while the text quietly rots.

That is not hypothetical here. The previous sync layer passed a 1,000-client
load test at 75ms p95 while **16.2% of concurrent edit pairs diverged**. The
load test was measuring throughput; nothing was measuring correctness.

So this is a correctness harness wearing a load test's clothes.

## Running it

```bash
node server.js              # in one shell
npm run chaos               # in another
```

Point it at `server.js`, which is what production runs (`startCommand` in
`render.yaml`). It needs no Redis; without `REDIS_URL` it keeps documents in
memory and everything the harness asserts still holds.

`dev-server.js` now gives the same answers, because both servers get their
protocol from `collab-socket.js` and there is only one copy of it to test. That
was not true until recently. `ot-resync` lived in `dev-server.js` alone for a
while, and a harness pointed there certified a catch-up rate production could
not deliver — a convergence test aimed at the wrong binary, which is the same
mistake as the load test it was built to replace. Prefer `server.js` anyway:
sharing the protocol does not make the two the same server. Only `server.js`
keeps rooms in Redis, decides which pages may open a socket, serves
`/metrics`, and writes every open room when it is told to stop, and those
are what a run that restarts something is really testing.

Knobs, all environment variables:

| var | default | meaning |
| --- | --- | --- |
| `CLIENTS` | 20 | concurrent participants |
| `DURATION_MS` | 20000 | how long chaos runs before settling |
| `LATENCY_MS` | 150 | upper bound on injected one-way delay |
| `DROP_RATE` | 0.06 | chance per client per second of being knocked offline |
| `EDIT_EVERY_MS` | 120 | how often each participant types |
| `SEED` | 1 | seeded RNG, so a failure reproduces |
| `URL` / `PORT` | `localhost:5000` | target server |
| `ROOM` | a new interview | the room to type in, if it should be one that exists |
| `CATCHUP` | on | `0` forces the old path; see [What catch-up is worth](#what-catch-up-is-worth) |
| `SELFTEST` | off | `1` breaks one replica on purpose; see [Proving the check can fail](#proving-the-check-can-fail) |

```bash
CLIENTS=40 DURATION_MS=25000 LATENCY_MS=400 DROP_RATE=0.12 SEED=7 npm run chaos
```

Exit code is 0 on convergence and 1 on divergence, so it could be a step in
CI. It is not one: `.github/workflows/ci.yml` runs the server tests and the
build, and a deploy now waits for that run, so nothing goes in there until it
has been shown to pass every time on a CI machine. This has only ever been
run by hand.

## What it asserts

After the chaos window it restores every client, waits for all of them to
report `synchronized` (real quiescence, not a guessed sleep), then connects a
fresh observer that took no part in the run. That observer's `ot-init` **is**
the server's authoritative document — it is what the server hands anyone who
asks. Every replica must match it exactly.

It also fails if any client never reaches `synchronized`, and if edits go
missing with no disconnections to explain them.

## Proving the check can fail

A convergence test that only ever passes is indistinguishable from one that
looks at nothing, and this one spends most of its life passing.

```bash
SELFTEST=1 npm run chaos    # must exit 1
```

`SELFTEST=1` corrupts one replica by a single character immediately before the
comparison. If the run still reports success, the comparison is broken and
every green result it ever produced was worthless. Same reasoning as `ot-core`
shipping a deliberately broken transform beside its fuzzer: the red run is what
makes the green one mean anything.

## What catch-up is worth

The server answers `ot-resync` now: a client says where it got to and gets the
operations after it, so `Client.reconnect(missed)` can rebase what it was
holding and re-send what was in flight. `CATCHUP=0` forces the old path — a
whole fresh snapshot, everything unconfirmed discarded — which is what makes
the difference measurable rather than asserted.

Against `server.js`, 16 clients, 10s, latency to 200ms, 12% drop per client per
second, `SEED=3`:

```
catch-up OFF (snapshot only)        catch-up ON (ot-resync)
  9 drops, 0 caught up               17 drops, 17 caught up
  566 typed / 560 survived           574 typed / 574 survived
  6 lost  (1.1%)                      0 lost  (0.0%)
  all 16 replicas match the server   all 16 replicas match the server
```

Both converge — that was never the question. What changes is whether the work a
client was holding when its socket died still exists afterwards.

The two columns are not one experiment run twice. Dropping is sampled per client
per second, so the runs diverge in timing the moment their reconnect costs
differ, and drop and edit counts diverge with them. The loss *rate* is the
comparable number.

## Known limits

Past roughly 400ms of injected latency combined with a drop rate near 0.25, a
run becomes unreliable in a way that is not yet understood: the main loop
stalls, clients sit in `awaiting-with-buffer`, and the room comes back at
revision 0 with the document gone. Part of it was understood when this was
written — a room lived only while a socket was in it, and with no `REDIS_URL`
set there was no store to read it back from, so a moment with nobody connected
destroyed the document. Participant 0 never drops in order to hold the room
open, which removed that cause, and the failure still appeared at extreme
settings. The numbers above are from settings that reproduce; harsher ones are
measuring the harness as much as the server, and are not quoted.

Since then the server keeps an emptied room for ten minutes (`lingerMs` in
`ot-rooms.js`), which is the grace period this section used to ask for. The
extreme settings have not been run again since, so whether the remaining
failure is still there is not known.

## Infrastructure chaos

The harness breaks the network. To break the infrastructure underneath it,
restart Redis or the server from a third shell while a long run is in flight —
clients treat it as a disconnection and rejoin. The server needs `REDIS_URL`
for this: without a store the room goes when the server does.
`restart.test.js` does a small version of it in the server tests, wherever
`redis-server` is installed; without it those two tests skip themselves. CI
installs it, and fails if they skip.

The assertion does not change: when it settles, everyone agrees with the
server.
