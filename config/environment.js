require('dotenv').config();

/** The settings read in more than one place. Everything else is read where it is used. */
const config = {
  NODE_ENV: process.env.NODE_ENV || 'development',

  REDIS: {
    // No default. A URL is only used when the deployment supplied one, and a
    // made-up localhost URL here would be indistinguishable from a real one.
    URL: process.env.REDIS_URL || '',
    HOST: process.env.REDIS_HOST || 'localhost',
    PORT: parseInt(process.env.REDIS_PORT) || 6379,
    PASSWORD: process.env.REDIS_PASSWORD || '',
    DB: parseInt(process.env.REDIS_DB) || 0,
  },

  MONITORING: {
    LOG_LEVEL: process.env.LOG_LEVEL || 'info',
  },
};

module.exports = config;
