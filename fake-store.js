/**
 * What `services/redis` is to the rooms and the interviews, for the tests: a
 * Map, a count of how often it was read, and a switch to stop it answering.
 */
function fakeStore() {
  const data = new Map();
  return {
    data,
    down: false,
    reads: 0,
    async read(key) {
      this.reads += 1;
      if (this.down) throw new Error('the store is not answering');
      return data.get(key) ?? null;
    },
    async setWithExpiration(key, value) {
      if (this.down) return false;
      data.set(key, value);
      return true;
    },
    async forget(keys) {
      if (this.down) throw new Error('the store is not answering');
      keys.forEach((key) => data.delete(key));
    },
    getRoomUsers: async () => [],
    addUserToRoom: async () => true,
  };
}

module.exports = { fakeStore };
