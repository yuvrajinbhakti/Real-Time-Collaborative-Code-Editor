/**
 * Sending a message to an email address.
 *
 * There is one message this site sends: the link somebody signs in with. It
 * goes through a provider's HTTP API and not SMTP, because hosts of the kind
 * this runs on close the SMTP ports, and because an address put into a JSON
 * field cannot become a header the way one put into an SMTP conversation can.
 *
 * ## The outbox, for development
 *
 * With MAIL_OUTBOX set to a directory, a message is written there as a file
 * and sent to nobody. That is how sign-in is tried on a laptop and how the
 * tests read the link. It is a link that signs somebody in, lying in a
 * directory, so a server refuses to start with it set unless NODE_ENV says
 * `development` or `test`. Unset is not enough: this server takes unset to
 * mean production everywhere else, and a deployment is where it gets left
 * unset. It is a file and never a log line for the same reason: logs are
 * copied to places a directory on a laptop is not.
 *
 * Whatever goes wrong, what is said about it is that it went wrong. Not the
 * address, which is somebody's, and not the provider's reply, which may
 * repeat it.
 */

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const RESEND = 'https://api.resend.com/emails';
const SEND_PATIENCE_MS = 10 * 1000;

/** `Somebody <a@b.example>` or `a@b.example`, and nothing that could carry on into another field. */
const FROM = /^(?:[^<>\r\n"]{1,80} )?<?[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+>?$/;

function viaResend(key, from) {
  return async function send({ to, subject, text, html }) {
    let response;
    try {
      response = await fetch(RESEND, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from, to: [to], subject, text, html }),
        signal: AbortSignal.timeout(SEND_PATIENCE_MS),
      });
    } catch (error) {
      throw new Error(`the mail provider could not be reached (${error.name})`);
    }
    if (!response.ok) throw new Error(`the mail provider answered ${response.status}`);
  };
}

function intoOutbox(directory) {
  return async function send({ to, subject, text }) {
    await fs.mkdir(directory, { recursive: true });
    const name = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}.json`;
    await fs.writeFile(path.join(directory, name), JSON.stringify({ to, subject, text }), { mode: 0o600 });
  };
}

/**
 * How this deployment sends mail. Throws, naming what is missing, if it has
 * not been told how.
 *
 * @param {NodeJS.ProcessEnv} env
 * @returns {{send: (message: {to: string, subject: string, text: string, html: string}) => Promise<void>, how: string}}
 */
function configure(env) {
  if (env.MAIL_OUTBOX) {
    if (env.NODE_ENV !== 'development' && env.NODE_ENV !== 'test') {
      throw new Error(
        'MAIL_OUTBOX writes sign-in links to disk, so it is only for NODE_ENV=development or test; unset it and set RESEND_API_KEY'
      );
    }
    return { send: intoOutbox(path.resolve(env.MAIL_OUTBOX)), how: 'written to MAIL_OUTBOX, sent to nobody' };
  }
  if (!env.RESEND_API_KEY) throw new Error('RESEND_API_KEY is not set, so sign-in links cannot be sent');
  if (!env.MAIL_FROM || !FROM.test(env.MAIL_FROM)) {
    throw new Error('MAIL_FROM is not set to an address sign-in links can be sent from');
  }
  return { send: viaResend(env.RESEND_API_KEY, env.MAIL_FROM), how: 'sent through Resend' };
}

module.exports = { configure };
