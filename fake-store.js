/**
 * What `services/redis` is to the rooms and the interviews, for the tests: a
 * Map, a count of how often it was read, and a switch to stop it answering.
 * And who has been in each room, kept to the limit it is given, the way the
 * real one keeps them.
 */
function fakeStore() {
  const data = new Map();
  /** roomId -> name -> what was kept of them. */
  const users = new Map();
  return {
    data,
    users,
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
    async getRoomUsers(roomId) {
      return [...(users.get(roomId) ?? [])].map(([userId, kept]) => ({ userId, ...kept }));
    },
    async addUserToRoom(roomId, userId, kept, most = Infinity) {
      if (this.down) return false;
      const room = users.get(roomId) ?? users.set(roomId, new Map()).get(roomId);
      room.set(userId, kept);
      const oldestFirst = [...room].sort((a, b) => String(a[1].lastSeen).localeCompare(String(b[1].lastSeen)));
      for (const [name] of oldestFirst) {
        if (room.size <= most) break;
        if (name !== userId) room.delete(name);
      }
      return true;
    },
  };
}

module.exports = { fakeStore };
