// zumbis-io-1 - Development server
// Implements a Socket.IO server compatible with the client in this workspace.
// - Serves static files
// - Provides authentication (in-memory + JSON persistence)
// - Implements friend requests, DM, chat, gameState updates and player actions
// NOTE: This is meant for local development and testing only. Do NOT use
// in production without proper hardening (rate limit, robust DB, validation).

const fs = require('fs');
const path = require('path');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');

const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'server-data.json');

// load or init persistent store (simple JSON)
let STORE = {
  users: {}, // username -> { passwordHash, photo, friends:[], requests:[], createdAt }
  messages: [], // global chat messages
  dm: {}, // username -> [{ from, to, msg, when }]
  gameState: null,
};

function loadStore() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = fs.readFileSync(DATA_FILE, 'utf8');
      STORE = JSON.parse(raw);
    } else {
      saveStore();
    }
  } catch (e) {
    console.error('Failed loading store', e);
  }
}

function saveStore() {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(STORE, null, 2), 'utf8');
  } catch (e) {
    console.error('Failed saving store', e);
  }
}

loadStore();

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*'
  }
});

// Serve official socket.io client at /socket.io/socket.io.js and also redirect /socket.io.js
app.get('/socket.io.js', (req, res) => {
  res.redirect('/socket.io/socket.io.js');
});

// Serve static files (the game's client files are in the repo root)
app.use(express.static(path.join(__dirname)));

// helper: create user
function createUser(username, password, photo = '') {
  const lower = username.toLowerCase();
  if (STORE.users[lower]) throw new Error('UserExists');
  const passwordHash = bcrypt.hashSync(password, 10);
  STORE.users[lower] = {
    username: username,
    passwordHash,
    photo: photo || '',
    friends: [],
    requests: [],
    createdAt: Date.now()
  };
  saveStore();
  return STORE.users[lower];
}

// helper: authenticate
function authenticate(username, password) {
  const lower = username.toLowerCase();
  const user = STORE.users[lower];
  if (!user) return false;
  if (!bcrypt.compareSync(password, user.passwordHash)) return false;
  return user;
}

// tracking online sockets
const usersOnline = new Map(); // usernameLower -> socket
const socketsToUser = new Map(); // socket.id -> usernameLower

// Basic game state manager (very simplified)
let GAME_STATE = STORE.gameState || {
  players: {},
  objects: [],
  groundItems: [],
  ducts: [],
  sharks: [],
  hidingSpots: [],
  traps: [],
  mines: [],
  portals: [],
  largeBalls: [],
  floatingTexts: [],
  obstacles: [],
  house: { walls: [] },
  garage: { walls: [] },
  timeLeft: 120,
  startTime: Date.now(),
  gamePhase: 'waiting'
};

function persistGameState() {
  STORE.gameState = GAME_STATE;
  saveStore();
}

// Update loop: broadcast gameStateUpdate 5x/sec
setInterval(() => {
  GAME_STATE.timeLeft = Math.max(0, GAME_STATE.timeLeft - 0.2);
  io.emit('gameStateUpdate', GAME_STATE);
}, 200);

// Utility to get public profile of user
function publicProfile(userObj) {
  return {
    username: userObj.username,
    photo: userObj.photo || '',
    friendsCount: (userObj.friends || []).length
  };
}

io.on('connection', (socket) => {
  console.log('client connected', socket.id);

  // register
  socket.on('register', ({ username, password }) => {
    try {
      if (!username || !password) return socket.emit('registerError', 'Missing fields');
      createUser(username, password);
      socket.emit('registerSuccess');
    } catch (err) {
      if (err.message === 'UserExists') socket.emit('registerError', 'Username already taken');
      else socket.emit('registerError', 'Unexpected error');
    }
  });

  // login
  socket.on('login', ({ username, password }) => {
    if (!username || !password) return socket.emit('loginError', 'Missing fields');
    const user = authenticate(username, password);
    if (!user) return socket.emit('loginError', 'Invalid credentials');

    const key = username.toLowerCase();
    usersOnline.set(key, socket);
    socketsToUser.set(socket.id, key);

    // add to game players
    GAME_STATE.players[socket.id] = {
      id: socket.id,
      username: user.username,
      x: Math.random() * 1000,
      y: Math.random() * 1000,
      hp: 100,
      role: 'human',
      inventory: [],
      carryingObject: null
    };

    persistGameState();

    // send success with user profile
    socket.emit('loginSuccess', Object.assign({}, user, { sid: socket.id }));

    // notify friends (if any) that user connected
    (user.friends || []).forEach((f) => {
      const fLower = f.toLowerCase();
      const s = usersOnline.get(fLower);
      if (s) s.emit('friendOnline', { username: user.username });
    });
  });

  socket.on('checkUserExists', (target, cb) => {
    const exists = !!STORE.users[(target || '').toLowerCase()];
    if (typeof cb === 'function') cb(exists);
  });

  socket.on('changePhoto', (payload) => {
    const username = payload.username; // expecting username
    if (!username) return;
    const user = STORE.users[username.toLowerCase()];
    if (!user) return;
    user.photo = payload.photo || user.photo;
    saveStore();
  });

  socket.on('changeName', ({ username, newName }) => {
    if (!username || !newName) return;
    const lower = username.toLowerCase();
    const user = STORE.users[lower];
    if (!user) return;
    // naive rename: keep key
    user.username = newName;
    saveStore();
  });

  socket.on('changePassword', ({ username, newPassword }) => {
    if (!username || !newPassword) return;
    const user = STORE.users[username.toLowerCase()];
    if (!user) return;
    user.passwordHash = bcrypt.hashSync(newPassword, 10);
    saveStore();
  });

  socket.on('friendRequest', ({ from, to }) => {
    if (!from || !to) return;
    const target = STORE.users[to.toLowerCase()];
    if (!target) return;
    // avoid duplicates
    if (!target.requests.includes(from)) target.requests.push(from);
    saveStore();
    // notify target if online
    const s = usersOnline.get(to.toLowerCase());
    if (s) s.emit('friendRequestNotification', { from, photo: (STORE.users[from.toLowerCase()]||{}).photo });
  });

  socket.on('acceptRequest', ({ from, to }) => {
    // to accepts from
    if (!from || !to) return;
    const target = STORE.users[to.toLowerCase()];
    const origin = STORE.users[from.toLowerCase()];
    if (!target || !origin) return;
    // remove request
    target.requests = (target.requests || []).filter(r => r !== from);
    // add to friends lists
    if (!target.friends.includes(from)) target.friends.push(from);
    if (!origin.friends.includes(to)) origin.friends.push(to);
    saveStore();
    const s = usersOnline.get(from.toLowerCase());
    if (s) s.emit('friendAccepted', { from: to });
  });

  socket.on('rejectRequest', ({ from, to }) => {
    if (!from || !to) return;
    const target = STORE.users[to.toLowerCase()];
    if (!target) return;
    target.requests = (target.requests || []).filter(r => r !== from);
    saveStore();
  });

  // DM / chat
  socket.on('dm', ({ from, to, msg }) => {
    if (!from || !to || !msg) return;
    const when = Date.now();
    STORE.dm[to.toLowerCase()] = STORE.dm[to.toLowerCase()] || [];
    STORE.dm[to.toLowerCase()].push({ from, to, msg, when });
    saveStore();
    const targetSocket = usersOnline.get(to.toLowerCase());
    if (targetSocket) targetSocket.emit('dm', { from, msg, when });
  });

  socket.on('sendMessage', (messageText) => {
    const when = Date.now();
    const entry = { from: socketsToUser.get(socket.id) || socket.id, msg: messageText, when };
    STORE.messages.push(entry);
    saveStore();
    io.emit('newMessage', entry);
  });

  // player actions
  socket.on('playerAction', (data) => {
    // data must contain some action fields; we simply apply naive updates
    const p = GAME_STATE.players[socket.id];
    if (!p) return;
    // apply move or attack
    Object.assign(p, data); // naive: trust client
    persistGameState();
  });

  socket.on('buyItem', (itemId) => {
    const p = GAME_STATE.players[socket.id];
    if (!p) return;
    p.inventory = p.inventory || [];
    p.inventory.push({ id: itemId, boughtAt: Date.now() });
    persistGameState();
  });

  socket.on('buyZombieAbility', (abilityId) => {
    const p = GAME_STATE.players[socket.id];
    if (!p) return;
    p.abilities = p.abilities || [];
    p.abilities.push({ id: abilityId, boughtAt: Date.now() });
    persistGameState();
  });

  socket.on('chooseFunction', (func) => {
    const p = GAME_STATE.players[socket.id];
    if (!p) return;
    p.chosenFunction = func;
    persistGameState();
  });

  socket.on('rotateCarriedObject', (dir) => {
    const p = GAME_STATE.players[socket.id];
    if (!p) return;
    if (!p.carryingObject) return;
    p.carryingObject.angle = ((p.carryingObject.angle || 0) + (dir === 'left' ? -15 : 15)) % 360;
    persistGameState();
  });

  socket.on('buy', (payload) => {
    // generic buy handler
    const p = GAME_STATE.players[socket.id];
    if (!p) return;
    p.inventory = p.inventory || [];
    p.inventory.push(payload);
    persistGameState();
  });

  socket.on('disconnect', (reason) => {
    console.log('disconnect', socket.id, reason);
    // remove from players
    delete GAME_STATE.players[socket.id];
    const username = socketsToUser.get(socket.id);
    if (username) {
      usersOnline.delete(username);
      socketsToUser.delete(socket.id);
    }
    persistGameState();
  });
});

// lightweight API route: get public profiles
app.get('/api/profile/:username', (req, res) => {
  const u = STORE.users[(req.params.username||'').toLowerCase()];
  if (!u) return res.status(404).json({ error: 'Not found' });
  res.json(publicProfile(u));
});

const { exec } = require('child_process');

function execPromise(cmd) {
  return new Promise((resolve, reject) => {
    exec(cmd, { maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject({ err, stdout, stderr });
      resolve({ stdout, stderr });
    });
  });
}

async function findPidsOnPort(port) {
  // try lsof first
  try {
    const { stdout } = await execPromise(`lsof -t -iTCP:${port} -sTCP:LISTEN -P -n`);
    const lines = stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    return lines.map(Number);
  }
  catch (e) {
    // fallback to ss
    try {
      const { stdout } = await execPromise(`ss -ltnp 2>/dev/null | grep ':${port} ' || true`);
      const out = stdout.split(/\r?\n/).map(Boolean).filter(Boolean).join('\n');
      const pids = [];
      const re = /pid=(\d+),/g;
      let m;
      while ((m = re.exec(out)) !== null) pids.push(Number(m[1]));
      return pids;
    }
    catch (err) {
      return [];
    }
  }
}

async function ensurePortFree(port, attempts = 10, delayMs = 1000) {
  for (let i = 0; i < attempts; i++) {
    const pids = await findPidsOnPort(port);
    // remove current process id if present
    const otherPids = pids.filter(pid => pid && pid !== process.pid);
    if (otherPids.length === 0) return true;
    console.warn(`Port ${port} in use by PID(s): ${otherPids.join(', ')} - attempting to terminate`);
    for (const pid of otherPids) {
      try {
        process.kill(pid, 'SIGTERM');
        console.log(`Sent SIGTERM to PID ${pid}`);
      } catch (e) {
        try { process.kill(pid, 'SIGKILL'); console.log(`Sent SIGKILL to PID ${pid}`); }
        catch (e2) { console.error(`Failed to kill PID ${pid}:`, e2); }
      }
    }
    // wait a bit before re-checking
    await new Promise(r => setTimeout(r, delayMs));
  }
  // final attempt: check once more
  const pids = await findPidsOnPort(port);
  const otherPids = pids.filter(pid => pid && pid !== process.pid);
  if (otherPids.length === 0) return true;
  return false;
}

(async function start() {
  try {
    const freed = await ensurePortFree(PORT, 20, 500);
    if (!freed) {
      console.error(`Port ${PORT} still in use after attempts. Exiting.`);
      process.exit(1);
    }
    server.listen(PORT, () => {
      console.log(`Server listening on http://localhost:${PORT}`);
    });
  }
  catch (err) {
    console.error('Failed to start server:', err);
    process.exit(1);
  }
})();
