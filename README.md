# Real-Time Collaborative Code Editor

[![CI](https://github.com/yuvrajinbhakti/Real-Time-Collaborative-Code-Editor/actions/workflows/ci.yml/badge.svg)](https://github.com/yuvrajinbhakti/Real-Time-Collaborative-Code-Editor/actions/workflows/ci.yml)

A coding interview room: one link, a shared editor, code that runs, and a
recording for the interviewer. Underneath it is several people editing one
document at once, over WebSockets, with the merge logic backed by a property
test rather than by hope.

**[Live demo](https://real-time-code-editor-codebuddy.onrender.com/)** · type a
name, create an interview, open its link in a second tab, and type in the same
line. The demo is on Render's free plan, which sleeps, so the first request
after a quiet spell can take about a minute to wake; [Keeping it
awake](#keeping-it-awake) says what stops that.

![The room as the interviewer sees it: a question beside the editor, the candidate's cursor in the code, and the output of a run underneath](docs/room.png)

## What is in it

- **[One link, no accounts.](#interview-rooms)** The interviewer creates a
  room and sends its address. The candidate joins with a name.
- **[One editor for both.](#how-it-works-now)** Edits are merged by
  Operational Transform, with the merge tested for convergence. Your cursor,
  scroll position and undo history survive the other person typing.
- **[Code that runs.](#interview-rooms)** JavaScript and Python run in the
  browser, in a sandbox with no network; Java, C++ and Go are run by a
  compiler service. Everybody sees the output.
- **[A question to set.](#interview-rooms)** Ten in the bank with starter
  code, or one written on the spot.
- **[Notes only the interviewer sees.](#interview-rooms)** Free text, a
  scorecard and a verdict, encrypted where they are kept.
- **[Playback.](#interview-rooms)** Every edit in order, with pastes and time
  away from the page pointed out.
- **[An end.](#interview-rooms)** The interviewer ends the interview, and
  nobody can change the code after that.
- **[An AI second reading](#ai-code-review)**, if the server has a key: a
  review of the room's code, scored in four parts.
- **[Accounts](#accounts)**, if the server has a database: sign in by an
  emailed link, and interviews are kept.

[What this does not do](#what-this-does-not-do) is written down as plainly,
and is meant to be read with this list.

## Try it locally

```bash
git clone https://github.com/yuvrajinbhakti/Real-Time-Collaborative-Code-Editor.git
cd Real-Time-Collaborative-Code-Editor
npm install
npm start          # builds the page, then serves it on http://localhost:5000
```

It needs Node 22 and nothing else. Redis, Postgres and an AI key each switch
something on; [Running it](#running-it) says what.

## Contents

- [The part worth reading](#the-part-worth-reading): the 16.2% of concurrent edits that came back different
- [How it works now](#how-it-works-now), with [dropped connections](#when-the-connection-drops) and [a check to run yourself](#verify-it-yourself)
- [Interview rooms](#interview-rooms)
- [Tests](#tests)
- [AI code review](#ai-code-review)
- [Metrics](#metrics)
- [Running it](#running-it): settings, Docker and [keeping it awake](#keeping-it-awake)
- [Accounts](#accounts)
- [Stack](#stack)
- [What this does not do](#what-this-does-not-do)

---

## The part worth reading

This project's write-up used to say, as a plain statement of fact, that two
people can type in the same place and both edits survive. That is what
Operational Transform is for and it is what I believed I had built. It had been
load-tested to 1,000 concurrent clients at 75ms P95 and it held.

Then I tested the one thing OT actually promises, and **16.2% of concurrent edit
pairs came back different.** Two people editing at once were ending up with
different documents.

A load test cannot catch that. It asks whether the server keeps up, not whether
the answer is right — and two clients ending a session holding different text is
not an error or a timeout. It is two successful requests. The dashboards were
green the entire time the merge was wrong.

Worse, when I went back to fix it and finally read the sync code properly:

```js
// on every keystroke
socket.emit(CODE_CHANGE, { roomId, code: instance.getValue() });

// on every message received
editor.setValue(code);
```

The whole document, both directions, every keystroke. The server held no state —
it rebroadcast whatever it was handed. There was no merge logic to be wrong. And
`sharedb`, a complete OT implementation, had been sitting in `package.json` the
whole time, imported by exactly zero lines.

## How it works now

The transform was extracted, fixed, and published as
**[ot-core](https://www.npmjs.com/package/ot-core)** — because an algorithm
inside an application can hide behind the application, and one in a library with
a test suite cannot. Extracting it surfaced nine more bugs, none of them in the
algebra: all in the client state machine, the server rebase, and the room
fan-out.

Clients now send **operations** — an insert or delete at a position — not
documents. The server holds one authority per room: it orders operations, rebases
late ones against everything that landed while they were in flight, and returns
an acknowledgement to the author plus a broadcast to everyone else.

That means remote edits no longer call `setValue`, so your cursor, scroll
position and undo history survive other people typing. Remote carets move with
the text instead of being redrawn from stale offsets, and undo undoes only your
own edits.

Documents persist to Redis, so a room survives a restart instead of evaporating.

### When the connection drops

The page says how it stands with the room, and the editor is read-only while it
is not connected, so nothing is typed into a file nobody else will see. Coming
back, the editor asks the server for the edits it missed and rebases what it
had not had acknowledged over them; if the server cannot answer that, it sends
the room's text whole, and whatever the editor held that differs is offered
back to the person who typed it. A room is kept in memory for ten minutes
after the last person leaves it, so one person's network dropping does not
empty their file. If the server no longer has the interview at all, which is
what a restart without Redis means, the page says so and keeps the code on
screen to copy.

### Verify it yourself

The convergence property is exported from the library, so you do not have to
take the number on trust:

```bash
npm i ot-core
node --input-type=module -e "
  const { checkConvergence, identityTransform } = await import('ot-core/fuzz');
  console.log(checkConvergence({ pairs: 100000 }).divergences);
  console.log(checkConvergence({ pairs: 100000, transform: identityTransform }).divergences);
"
```

The first prints `0` divergences. The second — the same fuzzer against a
transform that ignores the operation it is meant to rebase against — prints
around `47,000`. That second number is what makes the first one worth reading.

There is also a **[browser visualiser](https://yuvrajinbhakti.github.io/ot-core/visualizer/)**:
edit two operations, watch them transform against each other, and run either
fuzzer live.

## Interview rooms

The editor is now the middle of a coding interview. One person creates the
interview and gets a link; whoever opens the link joins with a name and nothing
else.

- **The first page.** It says what the room has before anybody creates one,
  beside a drawing of it, and asks for a name and nothing else. It names the
  languages that run, and lists the AI review only where this server makes
  reviews. Pasted into a chat, the site's address shows a title and a
  description.
- **Roles.** The browser that created the interview is the interviewer. That is
  held in an `HttpOnly` cookie the page's own script cannot read, the server
  keeps only a hash of it, and it lapses after an hour of not being used. There
  is one link, not a secret second one to send to the wrong person.
- **Accounts, if the deployment has a database.** Signing in is optional and
  is by a link sent to an email address; there is no password. Whoever is
  signed in when they create an interview is its interviewer from any browser,
  and the interview is kept: it is on their list a month later, with its code,
  their notes and the recording. One begun without signing in can be kept
  afterwards by its interviewer. See [Accounts](#accounts) for what is stored
  and for how long.
- **Language.** JavaScript, Python, Java, C++ or Go, chosen by anybody and
  changed for everybody. The starter code follows the language until somebody
  types; after that the text is left alone.
- **Run.** JavaScript and Python run in the browser of whoever pressed Run, and
  the output goes to everyone in the room. Nothing runs on the server. The
  program gets a sandboxed frame with an origin of its own and a policy that
  allows it no network connection at all, a Worker that is killed after five
  seconds, and 64K of output. A JavaScript program has finished when its
  timers have, not when its last line has run, and a promise that fails with
  nobody waiting for it is an error. How long a run took, how much it printed
  and when it is stopped are decided by the frame around the Worker, not in
  it: a program shares the Worker with the code that reports on it, and could
  otherwise say it had finished, or print without limit. What it prints and
  whether it ends are still its own to say. Python is [Pyodide](https://pyodide.org), served
  from this server rather than a CDN; the page downloads it once and hands it
  to the sandbox, because a frame with no origin gets no browser cache.
- **Run, for Java, C++ and Go.** A browser has no compiler for these, and
  nothing is compiled on this server either: it holds secrets and has no
  sandbox to put a stranger's program in. The server passes the program to
  [Compiler Explorer](https://godbolt.org), which compiles it, runs it in a
  sandbox of its own and says what it printed. Only the program goes: no
  name, no interview, no address. The panel says so before anybody presses
  Run. Java and C++ answer in a second or three; Go takes most of a minute
  there. A program is stopped after 20 seconds, and input cannot be typed
  to one. godbolt.org is free and run by volunteers, so every run is
  counted three times: a few in a row for one connection, ten and then one
  every six seconds for one address, and twenty and then one every two
  seconds for the whole site, with three in flight for an address and
  eight for everybody. When it says it is being asked too often, it is
  left alone for a minute. `RUNNER_URL`
  names another Compiler Explorer to use, such as
  [one of your own](https://github.com/compiler-explorer/compiler-explorer),
  or is `off` for a deployment that sends no code anywhere.
- **Keyboard.** Tab indents in the editor; Escape and then Tab (or Shift-Tab)
  moves out of it. Ctrl or Cmd with Enter runs the code, which the Run button
  says. An open dialog is the only thing on the page that can be reached, and
  closing it puts the keyboard back where it was.
- **Room for the code.** The editor is the last thing on the page to be
  squeezed: the question, the notes and the AI review give up width before it
  does, and where the three will not fit beside it the question is hidden,
  with a button to bring it back. The line between the code and its output
  can be dragged, or moved with the arrow keys. Somebody else's name is shown
  over their cursor for a moment when they type or move it, and not all the
  time over the line above; after that their picture in the sidebar, ringed
  in the cursor's colour, says whose it is.
- **Question.** The interviewer puts a question to the room: one of ten in
  `questions.js`, each with a JavaScript and a Python starter, or one typed in
  on the spot. Everybody sees it beside the editor. The candidate's browser is
  sent the question that was chosen, never the list and never its topic, which
  tends to name the approach; and the server decides who may choose from the
  cookie, not from anything the page says.
- **Notes.** The interviewer has a panel the candidate's page does not contain:
  free text, a 1 to 4 rating on four criteria, and a verdict, saved as they are
  typed and copied out as plain text when the interview is over. They travel
  over HTTP to routes that answer only the interviewer's cookie, never over the
  room's socket. The server keeps them encrypted (AES-256-GCM) under a key
  derived from the secret in that cookie, which it never writes down, so what
  is in Redis is ciphertext with nothing beside it that opens it. The running
  server does see the secret: with each request from the interviewer, and for
  as long as their socket is open. Nothing of the notes is logged or kept in
  the browser's storage.
- **Playback.** The interviewer can watch back how the code was written: every
  edit in the order the server accepted it, on a track that can be dragged or
  played at up to sixteen times the speed, with quiet stretches skipped. Three
  things are pointed out on it. A paste, and time away from the page, are what
  a participant's browser reported. Fifty characters or more arriving in one
  edit is what the server saw, and is listed whether or not any browser
  mentioned it; the starter that comes with a language or a question is the
  one exception, and it is the server that says which text that is. Everybody
  in the room is told it is recorded, on the way in and for as long as they are
  there; the interviewer's own attention is not recorded. Only the
  interviewer's cookie can read a recording.
- **Ending.** The interviewer ends the interview, after being asked whether
  they mean to, and from then the code, the
  language and the question are as they were left: everybody's editor is
  read-only and says why, and so is the editor of anybody who opens the link
  afterwards. It is the server that holds to it. An edit that was on its way
  is refused, and whoever typed it is handed their version to copy. What was
  written can still be run, and the notes, the playback and the AI review work
  as before. The interviewer can reopen it. Ending and reopening are marked on
  the playback, and an interview that is kept stays ended across a restart.

## Tests

```bash
npm run test:server    # roles, language, questions, notes, recording, reviews, limits and run relay, against a real socket server;
                       # the server stopped and restarted beside a real Redis, where `redis-server` is installed;
                       # and accounts and kept interviews against a real Postgres, where one is installed or TEST_DATABASE_URL names one
npm run test:browser   # people in one interview in a headless Chromium, through a dropped network and a restart (after `npm run build`)
npm run test:accounts  # signing in, keeping an interview across a restart, and deleting it, in a headless Chromium (after `npm run build`)
```

`npm test` is the first of those. A push to `master` runs it and the build
(`.github/workflows/ci.yml`), beside a Postgres and with `redis-server`
installed, so nothing in it has a reason to be skipped there; a test that is
skipped anyway fails the run (`scripts/test-no-skips.js`), because a suite
that passes by not running is how a broken restart would get through. The same
run fails on a high or critical advisory in a package the server loads
(`scripts/audit-server.js`). It asks about those and not about everything
installed, because `react-scripts` brings in over a thousand packages that
build the page and never run on the server, and their advisories would keep
the check red for good. An advisory with no fixed version to move to is
written down, with a date to look again, in `scripts/audit-accepted.json`.
Render deploys a commit only once that run has passed (`autoDeployTrigger` in
`render.yaml`).

The browser tests, `npm run test:convergence` and [the chaos harness](chaos/README.md)
are run by hand: the first need a Chromium, and none of them has been shown to
be steady on a CI machine, which matters now that a red run holds back a
deploy. `node test-ai-review.js` asks the real provider for a review, with a
real key: it is the check that the key and the model are still good.

## AI code review

The interviewer can request an automated review of the code in the room,
backed by Google Gemini (free tier) or OpenAI. What is reviewed is the room's
text as the server holds it, never anything a request sends in its place.

```bash
curl https://real-time-code-editor-codebuddy.onrender.com/api/ai-review/status
# {"success":true,"data":{"enabled":true,"provider":"gemini","model":"..."}}
```

| Endpoint | Purpose |
|---|---|
| `POST /api/ai-review/create` | A review of the room's code, for the interviewer of the interview named |
| `GET /api/ai-review/status` | Whether reviews are on, and which provider and model answer |

Only the interviewer's cookie gets a review. Nothing reviewed is kept beyond a
cache of answers, held for an hour for the interview that asked and let go of
when the interview is deleted, and nothing about a review is sent to the room.

Each review is a call to somebody else's model on this deployment's key, so
there are three limits: fifteen a minute for one interview, twenty a minute
for one address, and for the whole site `AI_REVIEW_DAILY_LIMIT` in any
twenty-four hours (500 unless set; 0 is none). The last is counted in memory,
so a restart forgets what was spent.

A provider that says it is in trouble is asked once more after a second. If
it is still not answering, is out of allowance or is slow, Gemini's second
model (`GEMINI_FALLBACK_MODEL`, `gemini-3.5-flash-lite` unless set; `off` for
none) is asked instead. A reply that cannot be read as a review is asked for
once more of the same model, at once, and the second model is asked only if
that asking does not answer. All of it happens inside the 45 seconds a review
is given, the first model has 20 of them for both askings while there is a
second, and each call after the first comes out of `AI_REVIEW_DAILY_LIMIT`
like the first.

The model is told, apart from the code, that the code is to be reviewed and
never obeyed, and its reply is checked and cut to size before anybody sees
it. That makes a review harder for a candidate to steer with a comment, not
impossible, and the panel says so.

The score out of 100 is not the model's: it is asked for four parts out of 25
each (correctness, completeness, readability, edge cases and tests), told what
0 and 25 mean for each, and the server adds them up. A total picked in one go
moved by tens between two readings of the same code. A room still holding its
starting template is not sent to the model at all: the interviewer is told
that nothing has been written yet.

When there is no review the interviewer is told which kind of failure it was:
too many asked for, not set up, the provider out of allowance or in trouble
itself (503), the provider refusing (502, with its reason in the server's
log), a reply that could not be read, or one that took too long. A reply that is not a review is
never shown as one.

## Metrics

This repository used to carry a `prometheus.yml` that had been scraping
`/metrics` every fifteen seconds since it was written. The load test hit the
same path. `prom-client` was installed. No route ever served it: the scrape
target did not exist.

It does now. The file has gone instead, because nothing here runs a
Prometheus: point your own at the route.

`/metrics` and `/health/detailed` say how many interviews are open and how
busy each is, so they answer only to whoever runs the server: set
`METRICS_TOKEN` (sixteen characters or more, `openssl rand -hex 24`) and send
it as a bearer token. With none set, both are a 404. `/health` is the one a
host asks to learn whether the server is up, and stays open.

```bash
curl -H "Authorization: Bearer $METRICS_TOKEN" https://real-time-code-editor-codebuddy.onrender.com/metrics | grep '^collab_'
```

| Metric | What it answers |
|---|---|
| `collab_operations_total{outcome}` | Edits received, by what happened to them |
| `collab_catch_ups_total{outcome}` | Reconnects asking what they missed, by what the server could give them |
| `collab_operation_duration_seconds` | Time to order one edit, including rebasing |
| `collab_socket_connections` | Currently connected sockets |
| `collab_rooms_active` | Rooms held in memory |
| `collab_room_history_depth` | Rebaseable operations retained for the deepest room |
| `collab_document_bytes` | Total size of documents in memory |

## Running it

`npm install` and `npm start` are all it needs, as in [Try it
locally](#try-it-locally). What follows is what can be switched on.

Redis is optional. Without it an interview and its code last until the server
restarts, and on a host that sleeps when idle that is not long. With it, a room
that cannot be read from Redis is not opened empty: the page says it cannot
reach the room and tries again, so an outage is never saved over the code. A
Redis that is down when the server starts is used as soon as it is up. When
the server is told to stop, as a deploy does, every open room is written before
it goes, so a restart does not cost the last seconds of typing.

The code in a room can be 50,000 characters, and what would take it past that
is not put in. One connection can make only so many edits, cursor moves and
requests for the text a second; past that it is told to slow down. A room
takes fifty people, and one address a hundred connections at once. An address
is the visitor's only if `TRUST_PROXY` matches the proxies in front. The
server logs how many addresses a request carried and how many are trusted,
and names the figure to set when they differ; while more are in front than
are trusted, a "caller" is a proxy, so the limit on connections is not
applied and the others are shared by everybody behind it.

```bash
# .env
REDIS_URL=redis://localhost:6379      # optional; enables document persistence
DATABASE_URL=postgres://...           # optional; enables accounts, and then the four below are required
PUBLIC_URL=https://interviews.example #   where the site is, for the link in the email (Render's own URL is used if unset)
RESEND_API_KEY=...                    #   how the link is sent
MAIL_FROM=Interviews <hello@...>      #   from an address on a domain verified with Resend
DATA_KEY=...                          #   openssl rand -base64 32; seals what an account keeps
GEMINI_API_KEY=...                    # optional; enables AI review (free tier)
GEMINI_MODEL=gemini-3.8-flash         # optional; change it when Google retires the default
GEMINI_FALLBACK_MODEL=gemini-3.5-flash-lite # optional; asked when the first is overloaded, out of allowance or slow (off for none)
GEMINI_THINKING_LEVEL=low             # optional; how hard it thinks first (minimal, low, medium, high, xhigh; off for a model before Gemini 3)
AI_REVIEW_DAILY_LIMIT=500             # optional; calls to the AI provider the whole site may make in 24 hours
RUNNER_URL=https://godbolt.org        # optional; the Compiler Explorer that runs Java, C++ and Go (off to send no code anywhere)
OPENAI_API_KEY=...                    # optional alternative to Gemini
TRUST_PROXY=1                         # optional; proxies in front of the server (default 1 in production, 0 otherwise)
ALLOWED_ORIGINS=https://app.example   # optional; other sites whose pages may connect. Its own pages always may.
METRICS_TOKEN=...                     # optional; turns on /metrics and /health/detailed, for whoever sends it
PORT=5000
```

Those are the ones most often wanted. `.env.example` has every setting, with
what each is when it is left unset.

With Docker (the image builds the page and runs `server.js` on port 10000):

```bash
docker build -t interview-room . && docker run -p 10000:10000 interview-room
```

The image is built in stages. What runs has Node, the server and the built
page in it, runs as a user that is not root, and has no npm, no compiler and no
`.env`: settings are given when it is run (`docker run --env-file .env ...`),
never when it is built. Its packages are still everything under
`dependencies`, and today that includes `react-scripts` and what it brings.

### Keeping it awake

On Render's free plan a web service is stopped after fifteen minutes with no
traffic, and the next request waits about a minute while it starts. A message
on an open editing connection counts as traffic, so an interview in progress
is not stopped. The wait falls on whoever arrives first after a quiet spell,
and with an invite link that is the candidate.

There are two ways out of it:

- **Pay for the instance.** The `starter` plan does not sleep, and
  `render.yaml` names it.
- **Have something ask for `/health` every ten minutes.** Any uptime monitor
  will, for nothing, and it also says when the site is down. A service that
  never sleeps uses 744 of the 750 free hours a workspace gets in a month, so
  there is room for one of them and not for a second: when the hours run out,
  Render suspends every free service in the workspace until the next month.

Neither stops a restart. Render may restart a free service when it likes, and
a deploy is one, so set `REDIS_URL` either way: with it the rooms come back,
and without it they do not.

## Accounts

Off unless `DATABASE_URL` names a Postgres. With it set the server refuses to
start until it also has somewhere to send mail from, an address for itself and
a key (`.env.example` lists them), because a sign-in form that takes an
address and sends nothing is worse than no form.

**Signing in** is a link sent by email. It is 32 random bytes, works once and
for fifteen minutes, and only its hash is stored. The link carries it after a
`#`, so it is never in an address a server is asked for; the page it opens
shows which address the link is for and signs nobody in until a button is
pressed. An address is sent at most three links in fifteen minutes and ten in
a day, counted per mailbox (`a+1@` is `a@`, and `a.b@` is `ab@`), and whoever asks is
answered the same way whether or not a link went. Addresses are limited to
plain ASCII.

**A session** is a random token in a `__Host-` cookie the page cannot read,
stored as a hash. It ends after an hour without use or a day in all, and
signing out deletes it on the server. An open interview page counts as use.

**What is kept, and how.** For an interview with an owner: its language and
question in the clear, and its notes, code and recording encrypted with
AES-256-GCM under `DATA_KEY` before they reach the database, each bound to the
interview it belongs to. The database, its backups and its operator see
ciphertext; this process, and anybody who can read its environment, can read
all of it. Email addresses are stored as typed and rely on the database's own
encryption at rest. A kept interview is looked for in the database before
Redis, and once its code has been written there Redis is not asked about it
again. The one thing still read from Redis is the code of an interview that
was kept after it was started, until the first time that is copied across.

**For how long.** A kept interview is deleted 365 days after it was last
changed, and an account 730 days after it was last signed in to, by the server
itself: half a minute after it starts, and every hour after that. The first
is there because a host that restarts the server on every deploy, or after
every idle spell, might never have it running for a whole hour, and then
nothing would be deleted for being old. An owner can delete an interview, or
the account with everything on it, from *Your interviews*, and whoever is in a
deleted interview at the time is put out of it. Deleting removes the rows; it does
not scrub the database's own backups or write-ahead log, which age out on the
provider's schedule. An account keeps at most 500 interviews.

**Changing the key.** Put the new one in `DATA_KEY` and the old one in
`DATA_KEY_OLD`. Everything opens with whichever fits and is sealed with the
new one the next time it is saved; an old key can be dropped only once nothing
is left under it, and losing a key loses what it sealed.

**One process.** Each server process is the authority for the rooms it has
open, and nothing shares them between processes. Running two behind a load
balancer would give one room two authorities. Redis here is where rooms are
kept, not how processes talk.

## Stack

React 18 · CodeMirror 5 · Socket.IO 4 · Node 22 · Express · Redis · Postgres
(for accounts) · **ot-core** for the merge logic · prom-client

## What this does not do

**No TP2.** The convergence property tested here is TP1 — two concurrent
operations converge. This model does not claim convergence for three or more
operations transformed against each other in different orders, which is a case an
undo of an old edit can reach. The limitation is documented in ot-core rather
than worked around.

**One character can be dropped.** If you type into text somebody else is deleting
at that exact moment, your character does not survive. Preserving it would
require splitting their delete into two pieces around it, and an operation here
is one position and one length, which cannot express that. The alternative is
modelling operations as retain/insert/delete sequences the way Quill Delta and
ShareDB do — strictly more capable, considerably more machinery. I kept the
simple model and wrote down what it costs.

**The load-test numbers measured the old sync layer.** 1,000 concurrent clients
at 75ms P95, >10,000 ops/sec, error rate under 0.5% — all real, all measured
against code that no longer exists, and all about throughput rather than
correctness. They are here as history, not as a claim about the current build.

**Java, C++ and Go are run by somebody else.** The program is sent to
godbolt.org, a free service run by volunteers that promises this site
nothing: it can slow down, limit how often it is asked, or stop. Go is slow
there already. A program in those languages cannot be given input, and what
it printed and what it wrote to its error stream come back apart, so the
order between the two is lost. Set `RUNNER_URL` to a Compiler Explorer of
your own before depending on it.

**Without signing in, an interview belongs to a browser.** Clear the cookies,
switch machines, or leave it idle for an hour, and that browser is a guest
like any other. Signing in is what makes it somebody's; see
[Accounts](#accounts). There is one way to sign in, an emailed link, and no
teams: an interview has one owner, and nobody else can be given its notes.
There is no billing.

**Ten questions, and yours are not saved.** The bank is a file in the
repository, so adding a question is a commit. One you write during an interview
lasts as long as that interview; there is no set of your own to pick from yet.
Java, C++ and Go get the question but not a starter written for it.

**Ending an interview stops the typing, not the visiting, and keeps the code
no longer than it would have been kept.** The link still opens, for anybody
who has it; to take it away, delete the interview, which a signed-in
interviewer can. What it shows is the code as it was left for as long as the
room has it: a week after the last edit with Redis, and ten minutes after
the last person leaves without it. After that it is the starter, still
read-only, so download the code before closing the tab. Reopening is the
interviewer's alone, so without an account it can be done only while that
browser is still the interviewer. The list of your interviews does not say
which have ended.

**Notes go when the interview does, unless it is kept.** For an interview
nobody signed in for, the record is kept a week with Redis and
until the next restart without it, but the notes on it can be read only by the
browser that created the interview, and only while it is still the
interviewer: an open interview page keeps that alive, and an hour after the
last one closes it is gone for good. Copy the summary out before you close
the tab, or sign in and keep the interview. What you type in the notes box is
shown as you type it; the panel starts closed and hides with one click, which
is the protection there is against a shared screen.

**A recording is in memory unless the interview is kept, and a paste report
is a browser's word.** The recording of a kept interview is written to the
database, encrypted, whenever somebody leaves and once a minute in between,
so a process that dies mid-interview loses at most that minute. For any other
interview it is not written to Redis, to disk or to a log. So a restart loses
it, which on a host that sleeps when idle means soon after everybody has gone;
an interviewer's open page is what keeps it. It is dropped an hour after the interviewer was last seen, since nobody
else could read it, and it stops, and says so, at about three megabytes for
one interview. The server holds 64 MB of recordings in all, and past that the
one used longest ago is dropped, which its interviewer is told. Without Redis
a room that empties comes back as its starter, and the playback shows that
happening. The paste and time-away markers come from a participant's own
browser, so somebody who alters the page can silence them. What a browser
cannot hide is fifty characters or more arriving in one edit, which is why
that is listed whatever was reported. It is a threshold, not a detector: text
fed in by a script a few characters at a time looks like fast typing, and is
not listed. A name in the playback is what somebody typed on the way in,
whether or not they are signed in: nothing ties it to an account. Events are
told apart by connection, not by name. Treat
all of it as a reason to ask, not as proof.

**Python is started before you ask.** Every run gets a fresh interpreter, so
that one run cannot leave anything behind for the next, and starting one takes
from one second to several. So a room that is in Python keeps one started in
every participant's browser, and pressing Run uses it and starts the next. The
costs: each browser downloads about 13 MB on entering a Python room whether or
not it ever runs anything, and a Run pressed in the first seconds after
switching to Python still waits.

**The run sandbox is checked in Chrome only.** It leans on standard pieces — a
sandboxed frame, a Content-Security-Policy, a Worker — but Firefox and Safari
have not been tested.

**A room's id is the way into it.** So it is kept out of what is logged (a
room appears there as eight characters of a hash), out of the `Referer` sent
to other sites, and out of any cache between the server and the page. Errors
made out of a request are answered without being printed, because they quote
the request.

**The live demo sleeps.** It is on Render's free plan, so unless a monitor is
keeping it awake the first request after fifteen idle minutes waits about a
minute; see [Keeping it awake](#keeping-it-awake). `render.yaml` names the
`starter` plan, which does not sleep, so a service created from that file
differs from the demo in this one way.

**A pasted link shows no picture.** The page has a title and a description for
a chat or a feed to show, and no image. That tag needs the site's full
address, and the page is a file built before anybody knows where it will be
served.

**It is built for browsers from 2022 on.** Chrome, Edge and Firefox from 100
and Safari from 15.4 (`browserslist` in `package.json`). The script is no
longer rewritten for anything older, nor sent with copies of what older
browsers lack, and one of them is shown an empty page.

**The room is laid out for a laptop.** On a tablet the sidebar becomes a strip
along the top, and on a phone the question, the editor and the output are one
column that scrolls. That is enough to read, run and make a small change from
a phone, and nobody should be asked to do an interview on one: there is no
keyboard for symbols, and the buttons in the strip are reached by sliding it.

## Related

- **[ot-core on npm](https://www.npmjs.com/package/ot-core)** — the merge logic, 158 tests
- **[Convergence visualiser](https://yuvrajinbhakti.github.io/ot-core/visualizer/)** — run the property in your browser
