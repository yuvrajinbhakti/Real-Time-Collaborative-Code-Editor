const Redis = require('ioredis');
const { said } = require('../log-line');

/**
 * Where Redis is, as the deployment said. Read when a connection is made
 * and not when this file is loaded, so that it is whatever the environment
 * holds by then.
 *
 * No default for the URL: one is only used when the deployment supplied it,
 * and a made-up localhost URL would be indistinguishable from a real one.
 */
const settings = () => ({
  URL: process.env.REDIS_URL || '',
  HOST: process.env.REDIS_HOST || 'localhost',
  PORT: parseInt(process.env.REDIS_PORT, 10) || 6379,
  PASSWORD: process.env.REDIS_PASSWORD || '',
  DB: parseInt(process.env.REDIS_DB, 10) || 0,
});

/** When somebody was last seen, from what was kept of them; nothing, if that cannot be read. */
function lastSeenIn(kept) {
  try {
    const seen = JSON.parse(kept)?.lastSeen;
    return typeof seen === 'string' ? seen : '';
  } catch {
    return '';
  }
}

class RedisService {
  constructor() {
    this.client = null;
    // null until the first connection has been made or has failed.
    this.isConnected = null;
  }

  /**
   * The arguments for `new Redis(...)`.
   *
   * REDIS_URL wins when it is set. It is what hosts hand out, and it carries
   * the password, the database and (as `rediss://`) TLS in one value. This
   * used to read REDIS_HOST only, while server.js treated either variable as
   * "Redis is configured": a deployment given just a URL was told persistence
   * was on and then dialled localhost.
   *
   * With a URL, the separate host, port, password and db settings are left
   * out, so there is exactly one answer to where this connects.
   */
  connectionArgs() {
    const where = settings();
    const options = {
      maxRetriesPerRequest: 3,
      lazyConnect: true,
      keepAlive: 30000,
      connectTimeout: 10000,
      commandTimeout: 5000,
    };

    if (where.URL) {
      return [where.URL, options];
    }

    return [{
      host: where.HOST,
      port: where.PORT,
      password: where.PASSWORD || undefined,
      db: where.DB,
      ...options,
    }];
  }

  async connect() {
    this.client = new Redis(...this.connectionArgs());

    this.client.on('ready', () => {
      console.log(this.isConnected === null ? 'Redis client connected' : 'Redis is answering again');
      this.isConnected = true;
    });
    // ioredis reconnects by itself, for as long as it takes, and says so
    // with an error each time it fails. This used to answer every one of
    // them by calling connect() again: three new clients each time, the old
    // ones left open and still reconnecting on their own. Now it is said once
    // when the connection goes, and once when it is back.
    //
    // Why, as well as that: the reason used to be handed to a logger as a
    // second argument, which that logger dropped, so every one of these lines
    // ended at its colon.
    const lost = (error) => {
      if (this.isConnected !== false) console.error(`Redis is not answering: ${error ? said(error) : 'connection closed'}`);
      this.isConnected = false;
    };
    this.client.on('error', lost);
    this.client.on('close', lost);

    try {
      await this.client.connect();
      console.log('Redis service initialized successfully');
      return true;
    } catch {
      // Not given up on: the client goes on trying, and `isConnected` says
      // when it has got through.
      return false;
    }
  }

  /**
   * Note that somebody used a room, and keep no more than `most` of them:
   * past that, whoever was seen longest ago goes first. With no limit the
   * list is one entry for every name anybody ever gave.
   */
  async addUserToRoom(roomId, userId, userData, most = Infinity) {
    if (!this.client) return false;

    try {
      const key = `room:${roomId}:users`;
      await this.client.hset(key, userId, JSON.stringify(userData));
      const over = (await this.client.hlen(key)) - most;
      if (over > 0) {
        const kept = Object.entries(await this.client.hgetall(key)).map(([name, data]) => [name, lastSeenIn(data)]);
        kept.sort((a, b) => a[1].localeCompare(b[1]));
        // Never the one just written, whatever the clocks say.
        const oldest = kept.map(([name]) => name).filter((name) => name !== userId).slice(0, over);
        if (oldest.length > 0) await this.client.hdel(key, ...oldest);
      }
      return true;
    } catch (error) {
      console.error(`Failed to add user to room: ${said(error)}`);
      return false;
    }
  }

  async getRoomUsers(roomId) {
    if (!this.client) return [];

    try {
      const users = await this.client.hgetall(`room:${roomId}:users`);
      // One that cannot be read is one name without a time, not a reason to show nobody.
      return Object.entries(users).map(([userId, userData]) => ({ userId, lastSeen: lastSeenIn(userData) || undefined }));
    } catch (error) {
      console.error(`Failed to get room users: ${said(error)}`);
      return [];
    }
  }

  // Set with expiration
  async setWithExpiration(key, value, expireInSeconds) {
    if (!this.client) return false;
    
    try {
      await this.client.setex(key, expireInSeconds, value);
      return true;
    } catch (error) {
      console.error(`Redis setWithExpiration failed: ${said(error)}`);
      return false;
    }
  }

  /**
   * The value at a key, or null when there is none, and an error when Redis
   * could not be asked.
   *
   * There was a `get` that answered null for all three, and it is how a
   * room that could not be read came to be opened empty and then saved over
   * what was there.
   */
  async read(key) {
    if (!this.client) throw new Error('Redis is not set up');
    return this.client.get(key);
  }

  /**
   * Delete what is at these keys. An error when Redis could not be asked to,
   * for the reason `read` gives one: whoever is told it was done goes on to
   * say that a copy is gone.
   */
  async forget(keys) {
    if (keys.length === 0) return;
    if (!this.client) throw new Error('Redis is not set up');
    await this.client.del(...keys);
  }
}

module.exports = new RedisService();
