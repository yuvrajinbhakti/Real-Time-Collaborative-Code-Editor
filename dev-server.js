require('dotenv').config();

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const collabSocket = require('./collab-socket');
const interviewRoutes = require('./interview-routes');
const accountRoutes = require('./account-routes');
const keptInterviews = require('./kept-interviews');
const keptRecordings = require('./kept-recordings');
const accounts = require('./accounts');
const interviews = require('./interviews');
const pagePolicies = require('./page-policies');
const otRooms = require('./ot-rooms');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: ['http://localhost:3000', 'http://localhost:5000'],
    methods: ['GET', 'POST']
  }
});

pagePolicies.attach(app);

// Status API
app.get('/api/status', (req, res) => {
  res.json({ 
    status: 'online', 
    mode: 'development', 
    timestamp: new Date().toISOString() 
  });
});

interviewRoutes.attach(app);
accountRoutes.attach(app);

pagePolicies.serveBuild(app, path.join(__dirname, 'build'));

// The protocol itself lives in collab-socket.js, shared with the other
// server. It was duplicated in both for a long time and the copies drifted;
// that file says how.
collabSocket.attach(io);

const PORT = process.env.PORT || 5000;
// ot-core is an ES module and this file is CommonJS on Node 18, so it is loaded
// asynchronously. The port opens only once it has: a room that accepts edits
// before it can order them is worse than one that is briefly unavailable.
otRooms
  .init()
  .then(() => accounts.start(process.env, { forgotten: interviewRoutes.forgetHere }))
  .then((withAccounts) => {
    if (!withAccounts) return;
    interviews.keepOn(keptInterviews);
    keptRecordings.start();
  })
  .then(() =>
    server.listen(PORT, () => console.log(`Development server running on port ${PORT}`))
  )
  .catch((error) => {
    console.error('Refusing to start:', error.message);
    process.exit(1);
  }); 