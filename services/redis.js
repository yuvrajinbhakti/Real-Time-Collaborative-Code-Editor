const Redis = require('ioredis');
const config = require('../config/environment');
const logger = require('./logger');

class RedisService {
  constructor() {
    this.publisher = null;
    this.subscriber = null;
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

  /**
   * A connection of its own for publishing or for subscribing, made when it is
   * first wanted. Nothing the server runs wants either, and each used to be
   * opened at the start and kept reconnecting through an outage for nobody.
   */
  another(name) {
    if (!this[name]) {
      this[name] = new Redis(...this.connectionArgs());
      this[name].on('error', (error) => logger.error(`Redis ${name} error:`, error.message));
    }
    return this[name];
  }

  // Pub/Sub methods for room-based messaging
  async publishToRoom(roomId, event, data) {
    if (!this.isConnected) {
      logger.warn('Redis not connected, skipping publish');
      return false;
    }

    try {
      const message = JSON.stringify({
        event,
        data,
        timestamp: Date.now(),
        roomId
      });

      await this.another('publisher').publish(`room:${roomId}`, message);
      logger.debug(`Published to room:${roomId}`, { event, data });
      return true;
    } catch (error) {
      logger.error('Failed to publish message:', error);
      return false;
    }
  }

  async subscribeToRoom(roomId, callback) {
    if (!this.isConnected) {
      logger.warn('Redis not connected, cannot subscribe');
      return false;
    }

    try {
      await this.another('subscriber').subscribe(`room:${roomId}`);
      
      this.subscriber.on('message', (channel, message) => {
        if (channel === `room:${roomId}`) {
          try {
            const parsedMessage = JSON.parse(message);
            callback(parsedMessage);
          } catch (error) {
            logger.error('Failed to parse Redis message:', error);
          }
        }
      });

      logger.debug(`Subscribed to room:${roomId}`);
      return true;
    } catch (error) {
      logger.error('Failed to subscribe to room:', error);
      return false;
    }
  }

  async unsubscribeFromRoom(roomId) {
    if (!this.subscriber) return false;

    try {
      await this.subscriber.unsubscribe(`room:${roomId}`);
      logger.debug(`Unsubscribed from room:${roomId}`);
      return true;
    } catch (error) {
      logger.error('Failed to unsubscribe from room:', error);
      return false;
    }
  }

  // Key-value operations for session management
  async setUserSession(userId, sessionData, ttl = 3600) {
    if (!this.client) return false;

    try {
      await this.client.setex(`user:${userId}`, ttl, JSON.stringify(sessionData));
      return true;
    } catch (error) {
      logger.error('Failed to set user session:', error);
      return false;
    }
  }

  async getUserSession(userId) {
    if (!this.client) return null;

    try {
      const data = await this.client.get(`user:${userId}`);
      return data ? JSON.parse(data) : null;
    } catch (error) {
      logger.error('Failed to get user session:', error);
      return null;
    }
  }

  async deleteUserSession(userId) {
    if (!this.client) return false;

    try {
      await this.client.del(`user:${userId}`);
      return true;
    } catch (error) {
      logger.error('Failed to delete user session:', error);
      return false;
    }
  }

  // Room management
  async addUserToRoom(roomId, userId, userData) {
    if (!this.client) return false;

    try {
      await this.client.hset(`room:${roomId}:users`, userId, JSON.stringify(userData));
      await this.client.sadd(`user:${userId}:rooms`, roomId);
      return true;
    } catch (error) {
      logger.error('Failed to add user to room:', error);
      return false;
    }
  }

  async removeUserFromRoom(roomId, userId) {
    if (!this.client) return false;

    try {
      await this.client.hdel(`room:${roomId}:users`, userId);
      await this.client.srem(`user:${userId}:rooms`, roomId);
      return true;
    } catch (error) {
      logger.error('Failed to remove user from room:', error);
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
      logger.error('Failed to get room users:', error);
      return [];
    }
  }

  // Health check
  async healthCheck() {
    if (!this.client) return false;

    try {
      const result = await this.client.ping();
      return result === 'PONG';
    } catch (error) {
      logger.error('Redis health check failed:', error);
      return false;
    }
  }

  // Set with expiration
  async setWithExpiration(key, value, expireInSeconds) {
    if (!this.client) return false;
    
    try {
      await this.client.setex(key, expireInSeconds, value);
      return true;
    } catch (error) {
      logger.error('Redis setWithExpiration failed:', error);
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

  // Add to list
  async addToList(key, value) {
    if (!this.client) return false;
    
    try {
      await this.client.lpush(key, value);
      return true;
    } catch (error) {
      logger.error('Redis addToList failed:', error);
      return false;
    }
  }

  // Get list range
  async getList(key, start = 0, end = -1) {
    if (!this.client) return [];
    
    try {
      return await this.client.lrange(key, start, end);
    } catch (error) {
      logger.error('Redis getList failed:', error);
      return [];
    }
  }

  // Metrics
  async getMetrics() {
    if (!this.client) return null;

    try {
      const info = await this.client.info();
      const memory = await this.client.info('memory');
      
      return {
        connected: this.isConnected,
        info,
        memory
      };
    } catch (error) {
      logger.error('Failed to get Redis metrics:', error);
      return null;
    }
  }

  async disconnect() {
    try {
      if (this.client) await this.client.disconnect();
      if (this.publisher) await this.publisher.disconnect();
      if (this.subscriber) await this.subscriber.disconnect();
      
      this.isConnected = false;
      logger.info('Redis service disconnected');
    } catch (error) {
      logger.error('Error disconnecting Redis:', error);
    }
  }
}

module.exports = new RedisService(); 