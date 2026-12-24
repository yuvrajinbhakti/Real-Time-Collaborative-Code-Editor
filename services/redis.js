const Redis = require('ioredis');
const config = require('../config/environment');
const logger = require('./logger');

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
    const options = {
      retryDelayOnFailover: 100,
      maxRetriesPerRequest: 3,
      lazyConnect: true,
      keepAlive: 30000,
      connectTimeout: 10000,
      commandTimeout: 5000,
    };

    if (config.REDIS.URL) {
      return [config.REDIS.URL, options];
    }

    return [{
      host: config.REDIS.HOST,
      port: config.REDIS.PORT,
      password: config.REDIS.PASSWORD || undefined,
      db: config.REDIS.DB,
      ...options,
    }];
  }

  async connect() {
    this.client = new Redis(...this.connectionArgs());

    this.client.on('ready', () => {
      logger.info(this.isConnected === null ? 'Redis client connected' : 'Redis is answering again');
      this.isConnected = true;
    });
    // ioredis reconnects by itself, for as long as it takes, and says so
    // with an error each time it fails. This used to answer every one of
    // them by calling connect() again: three new clients each time, the old
    // ones left open and still reconnecting on their own. Now it is said once
    // when the connection goes, and once when it is back.
    const lost = (error) => {
      if (this.isConnected !== false) logger.error('Redis is not answering:', error?.message ?? 'connection closed');
      this.isConnected = false;
    };
    this.client.on('error', lost);
    this.client.on('close', lost);

    try {
      await this.client.connect();
      logger.info('Redis service initialized successfully');
      return true;
    } catch {
      // Not given up on: the client goes on trying, and `isConnected` says
      // when it has got through.
      return false;
    }
  }

  // Room management
  async addUserToRoom(roomId, userId, userData) {
    if (!this.client) return false;

    try {
      await this.client.hset(`room:${roomId}:users`, userId, JSON.stringify(userData));
      return true;
    } catch (error) {
      logger.error('Failed to add user to room:', error.message);
      return false;
    }
  }

  async getRoomUsers(roomId) {
    if (!this.client) return [];

    try {
      const users = await this.client.hgetall(`room:${roomId}:users`);
      return Object.entries(users).map(([userId, userData]) => ({
        userId,
        ...JSON.parse(userData)
      }));
    } catch (error) {
      logger.error('Failed to get room users:', error.message);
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
      logger.error('Redis setWithExpiration failed:', error.message);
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
