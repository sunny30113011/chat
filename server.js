'use strict';

const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 8 * 1024 * 1024, // 8 MB for chat file attachments
  pingInterval: 15000,
  pingTimeout: 30000,
  cors: {
    origin: true,
    methods: ['GET', 'POST']
  }
});

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const MAX_ROOM_PARTICIPANTS = Number(process.env.MAX_ROOM_PARTICIPANTS) || 24;
const MAX_CHAT_HISTORY = 250;
const MAX_WHITEBOARD_STROKES = 1200;
const MAX_TRANSCRIPT_LINES = 500;
const MAX_NOTES_LENGTH = 50000;
const MAX_FILE_BYTES = 5 * 1024 * 1024; // 5 MB

app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

/**
 * In-memory room store.
 * Map<roomId, RoomState>
 */
const rooms = new Map();

function sanitizeRoomId(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
}

function generateRoomId() {
  const part = (len) => {
    const chars = 'abcdefghijkmnpqrstuvwxyz23456789';
    const bytes = crypto.randomBytes(len);
    let out = '';
    for (let i = 0; i < len; i++) {
      out += chars[bytes[i] % chars.length];
    }
    return out;
  };
  return `${part(3)}-${part(4)}-${part(3)}`;
}

function sanitizeText(val, maxLen = 1000) {
  if (typeof val !== 'string') return '';
  return val.trim().slice(0, maxLen);
}

function sanitizeName(val) {
  const cleaned = sanitizeText(val, 40).replace(/\s+/g, ' ');
  return cleaned || 'Guest';
}

function sanitizeColor(val) {
  if (typeof val === 'string' && /^#[0-9a-fA-F]{6}$/.test(val)) return val;
  const palette = ['#6366f1', '#ec4899', '#14b8a6', '#f59e0b', '#3b82f6', '#8b5cf6', '#ef4444', '#10b981'];
  return palette[Math.floor(Math.random() * palette.length)];
}

function hashPassword(pw) {
  if (!pw) return null;
  return crypto.createHash('sha256').update(String(pw)).digest('hex');
}

function createRoom(roomId, hostId, options = {}) {
  const room = {
    id: roomId,
    title: sanitizeText(options.title, 60) || '',
    createdAt: Date.now(),
    hostId,
    coHosts: new Set(),
    locked: Boolean(options.locked),
    waitingRoomEnabled: Boolean(options.waitingRoomEnabled),
    passwordHash: options.password ? hashPassword(options.password) : null,
    participants: new Map(), // socketId -> participant
    waiting: new Map(), // socketId -> { id, name, color, requestedAt, socketId }
    messages: [],
    polls: [],
    notes: '',
    notesUpdatedBy: '',
    notesUpdatedAt: Date.now(),
    whiteboardStrokes: [],
    whiteboardVersion: 0,
    transcript: [],
    handQueue: [] // array of socketIds in raise order
  };
  rooms.set(roomId, room);
  return room;
}

function serializeParticipant(p, room) {
  return {
    id: p.id,
    name: p.name,
    color: p.color,
    audioMuted: p.audioMuted,
    videoOff: p.videoOff,
    screenSharing: p.screenSharing,
    handRaised: p.handRaised,
    handRaisedAt: p.handRaisedAt,
    isHost: room.hostId === p.id,
    isCoHost: room.coHosts.has(p.id),
    joinedAt: p.joinedAt,
    effect: p.effect || 'none'
  };
}

function isModerator(room, socketId) {
  return room.hostId === socketId || room.coHosts.has(socketId);
}

function getRoomSummary(room) {
  return {
    id: room.id,
    title: room.title,
    createdAt: room.createdAt,
    locked: room.locked,
    waitingRoomEnabled: room.waitingRoomEnabled,
    hasPassword: Boolean(room.passwordHash),
    hostId: room.hostId,
    participantCount: room.participants.size,
    waitingCount: room.waiting.size
  };
}

function broadcastRoomState(room) {
  const participants = Array.from(room.participants.values()).map((p) => serializeParticipant(p, room));
  io.to(room.id).emit('room:meta', {
    ...getRoomSummary(room),
    participants,
    handQueue: room.handQueue.filter((id) => room.participants.has(id))
  });
}

function getIceServers() {
  const iceServers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' }
  ];

  if (process.env.TURN_URL) {
    const turnEntry = { urls: process.env.TURN_URL };
    if (process.env.TURN_USER) turnEntry.username = process.env.TURN_USER;
    if (process.env.TURN_PASS) turnEntry.credential = process.env.TURN_PASS;
    iceServers.push(turnEntry);
  }
  return iceServers;
}

// REST API endpoints
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, rooms: rooms.size, uptime: Math.round(process.uptime()) });
});

app.get('/api/config', (_req, res) => {
  res.json({
    iceServers: getIceServers(),
    maxParticipants: MAX_ROOM_PARTICIPANTS,
    maxFileBytes: MAX_FILE_BYTES
  });
});

app.post('/api/rooms', (req, res) => {
  let roomId = sanitizeRoomId(req.body?.roomId);
  if (!roomId) roomId = generateRoomId();
  const existed = rooms.has(roomId);
  if (!existed) {
    createRoom(roomId, null, {
      title: req.body?.title,
      password: req.body?.password,
      waitingRoomEnabled: Boolean(req.body?.waitingRoomEnabled),
      locked: false
    });
  }
  const room = rooms.get(roomId);
  res.status(existed ? 200 : 201).json({
    roomId: room.id,
    existed,
    ...getRoomSummary(room)
  });
});

app.get('/api/rooms/:roomId', (req, res) => {
  const roomId = sanitizeRoomId(req.params.roomId);
  const room = rooms.get(roomId);
  if (!room) {
    return res.json({ exists: false, roomId });
  }
  return res.json({
    exists: true,
    ...getRoomSummary(room)
  });
});

// SPA fallback for /room/:roomId deep links
app.get('/room/:roomId', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

function completeJoin(socket, room, profile) {
  const participant = {
    id: socket.id,
    name: sanitizeName(profile.name),
    color: sanitizeColor(profile.color),
    audioMuted: Boolean(profile.audioMuted),
    videoOff: Boolean(profile.videoOff),
    screenSharing: false,
    handRaised: false,
    handRaisedAt: null,
    joinedAt: Date.now(),
    effect: sanitizeText(profile.effect, 24) || 'none'
  };

  if (!room.hostId || !room.participants.has(room.hostId)) {
    room.hostId = socket.id;
  }

  room.waiting.delete(socket.id);
  room.participants.set(socket.id, participant);
  socket.data.roomId = room.id;
  socket.data.name = participant.name;
  socket.join(room.id);

  // Send full snapshot to the newly joined user
  const existingPeers = Array.from(room.participants.values())
    .filter((p) => p.id !== socket.id)
    .map((p) => serializeParticipant(p, room));

  socket.emit('room:joined', {
    self: serializeParticipant(participant, room),
    room: getRoomSummary(room),
    peers: existingPeers,
    waitingList: isModerator(room, socket.id) ? Array.from(room.waiting.values()) : [],
    messages: room.messages.filter((m) => !m.toId || m.toId === socket.id || m.senderId === socket.id).slice(-100),
    polls: room.polls,
    notes: room.notes,
    notesUpdatedBy: room.notesUpdatedBy,
    notesUpdatedAt: room.notesUpdatedAt,
    whiteboardStrokes: room.whiteboardStrokes,
    transcript: room.transcript.slice(-100),
    handQueue: room.handQueue.filter((id) => room.participants.has(id))
  });

  // Notify others in room
  socket.to(room.id).emit('peer:joined', serializeParticipant(participant, room));

  // System message
  const sysMsg = {
    id: crypto.randomUUID(),
    system: true,
    text: `${participant.name} joined the meeting`,
    ts: Date.now()
  };
  room.messages.push(sysMsg);
  if (room.messages.length > MAX_CHAT_HISTORY) room.messages.shift();
  io.to(room.id).emit('chat:message', sysMsg);

  broadcastRoomState(room);
}

function removeParticipantFromRoom(socket, reason = 'left') {
  const roomId = socket.data.roomId;
  if (!roomId) return;
  const room = rooms.get(roomId);
  if (!room) {
    socket.data.roomId = null;
    return;
  }

  // Handle waiting user disconnecting
  if (room.waiting.has(socket.id)) {
    room.waiting.delete(socket.id);
    io.to(room.id).emit('waiting:updated', Array.from(room.waiting.values()));
    socket.leave(room.id);
    socket.data.roomId = null;
    return;
  }

  const participant = room.participants.get(socket.id);
  if (!participant) {
    socket.leave(room.id);
    socket.data.roomId = null;
    return;
  }

  room.participants.delete(socket.id);
  room.coHosts.delete(socket.id);
  room.handQueue = room.handQueue.filter((id) => id !== socket.id);
  socket.leave(room.id);
  socket.data.roomId = null;

  socket.to(room.id).emit('peer:left', { id: socket.id, name: participant.name, reason });

  const sysMsg = {
    id: crypto.randomUUID(),
    system: true,
    text: reason === 'kicked'
      ? `${participant.name} was removed by a host`
      : `${participant.name} left the meeting`,
    ts: Date.now()
  };
  room.messages.push(sysMsg);
  if (room.messages.length > MAX_CHAT_HISTORY) room.messages.shift();
  io.to(room.id).emit('chat:message', sysMsg);

  // Reassign host if needed
  if (room.hostId === socket.id) {
    const nextCoHost = Array.from(room.coHosts)[0];
    const nextParticipant = Array.from(room.participants.keys())[0];
    room.hostId = nextCoHost || nextParticipant || null;
    if (room.hostId) {
      room.coHosts.delete(room.hostId);
      const newHost = room.participants.get(room.hostId);
      if (newHost) {
        const hostMsg = {
          id: crypto.randomUUID(),
          system: true,
          text: `${newHost.name} is now the meeting host`,
          ts: Date.now()
        };
        room.messages.push(hostMsg);
        io.to(room.id).emit('chat:message', hostMsg);
        io.to(room.hostId).emit('waiting:updated', Array.from(room.waiting.values()));
      }
    }
  }

  if (room.participants.size === 0 && room.waiting.size === 0) {
    // Keep newly created empty room briefly so creator redirect works, delete after 10 min
    setTimeout(() => {
      const current = rooms.get(roomId);
      if (current && current.participants.size === 0 && current.waiting.size === 0) {
        rooms.delete(roomId);
      }
    }, 10 * 60 * 1000).unref();
  } else {
    broadcastRoomState(room);
  }
}

io.on('connection', (socket) => {
  socket.data.roomId = null;

  // Join room
  socket.on('room:join', (payload = {}, ack) => {
    const respond = (data) => typeof ack === 'function' && ack(data);
    const roomId = sanitizeRoomId(payload.roomId);
    if (!roomId) return respond({ ok: false, error: 'Please enter a valid room code.' });

    // Clean up any previous room membership
    if (socket.data.roomId) removeParticipantFromRoom(socket, 'left');

    let room = rooms.get(roomId);
    if (!room) {
      room = createRoom(roomId, socket.id, {
        title: payload.title,
        password: payload.password,
        waitingRoomEnabled: Boolean(payload.waitingRoomEnabled)
      });
    } else {
      // Check room lock
      if (room.locked && room.hostId !== socket.id && room.participants.size > 0) {
        return respond({ ok: false, code: 'LOCKED', error: 'This meeting is locked by the host.' });
      }
      // Check capacity
      if (room.participants.size >= MAX_ROOM_PARTICIPANTS) {
        return respond({ ok: false, code: 'FULL', error: 'This meeting has reached its participant limit.' });
      }
      // Check password
      if (room.passwordHash) {
        const providedHash = payload.password ? hashPassword(payload.password) : null;
        if (providedHash !== room.passwordHash) {
          return respond({ ok: false, code: 'PASSWORD_REQUIRED', error: 'Incorrect or missing room password.' });
        }
      }
    }

    // Check waiting room
    const isEmptyOrHost = room.participants.size === 0 || room.hostId === socket.id || !room.hostId;
    if (room.waitingRoomEnabled && !isEmptyOrHost) {
      const waitEntry = {
        id: socket.id,
        name: sanitizeName(payload.name),
        color: sanitizeColor(payload.color),
        audioMuted: Boolean(payload.audioMuted),
        videoOff: Boolean(payload.videoOff),
        effect: sanitizeText(payload.effect, 24) || 'none',
        requestedAt: Date.now()
      };
      room.waiting.set(socket.id, waitEntry);
      socket.data.roomId = room.id;
      socket.emit('room:waiting', { roomId: room.id, title: room.title });

      // Notify moderators
      for (const p of room.participants.values()) {
        if (isModerator(room, p.id)) {
          io.to(p.id).emit('waiting:updated', Array.from(room.waiting.values()));
          io.to(p.id).emit('waiting:request', waitEntry);
        }
      }
      return respond({ ok: true, waiting: true });
    }

    completeJoin(socket, room, payload);
    return respond({ ok: true, waiting: false, roomId: room.id });
  });

  socket.on('room:leave', () => {
    removeParticipantFromRoom(socket, 'left');
  });

  // WebRTC signaling relay
  socket.on('rtc:offer', ({ to, sdp }) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || !room.participants.has(to)) return;
    io.to(to).emit('rtc:offer', { from: socket.id, sdp });
  });

  socket.on('rtc:answer', ({ to, sdp }) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || !room.participants.has(to)) return;
    io.to(to).emit('rtc:answer', { from: socket.id, sdp });
  });

  socket.on('rtc:ice', ({ to, candidate }) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || !room.participants.has(to)) return;
    io.to(to).emit('rtc:ice', { from: socket.id, candidate });
  });

  // Media state updates
  socket.on('media:state', (patch = {}) => {
    const room = rooms.get(socket.data.roomId);
    if (!room) return;
    const p = room.participants.get(socket.id);
    if (!p) return;

    if (typeof patch.audioMuted === 'boolean') p.audioMuted = patch.audioMuted;
    if (typeof patch.videoOff === 'boolean') p.videoOff = patch.videoOff;
    if (typeof patch.screenSharing === 'boolean') p.screenSharing = patch.screenSharing;
    if (typeof patch.name === 'string') p.name = sanitizeName(patch.name);
    if (typeof patch.effect === 'string') p.effect = sanitizeText(patch.effect, 24);
    if (typeof patch.color === 'string') p.color = sanitizeColor(patch.color);

    io.to(room.id).emit('peer:updated', serializeParticipant(p, room));
  });

  // Raise / lower hand
  socket.on('hand:toggle', (raised) => {
    const room = rooms.get(socket.data.roomId);
    if (!room) return;
    const p = room.participants.get(socket.id);
    if (!p) return;

    const next = typeof raised === 'boolean' ? raised : !p.handRaised;
    p.handRaised = next;
    p.handRaisedAt = next ? Date.now() : null;

    if (next) {
      if (!room.handQueue.includes(socket.id)) room.handQueue.push(socket.id);
    } else {
      room.handQueue = room.handQueue.filter((id) => id !== socket.id);
    }

    io.to(room.id).emit('peer:updated', serializeParticipant(p, room));
    io.to(room.id).emit('hand:event', {
      id: socket.id,
      name: p.name,
      raised: next,
      handQueue: room.handQueue.filter((id) => room.participants.has(id))
    });
  });

  // Emoji reactions
  socket.on('reaction:send', (emoji) => {
    const room = rooms.get(socket.data.roomId);
    if (!room) return;
    const p = room.participants.get(socket.id);
    if (!p) return;
    const allowed = ['👍', '❤️', '😂', '👏', '🎉', '🔥', '😮', '🤔', '👋', '💯'];
    if (!allowed.includes(emoji)) return;
    io.to(room.id).emit('reaction:show', {
      id: crypto.randomUUID(),
      senderId: socket.id,
      senderName: p.name,
      emoji,
      ts: Date.now()
    });
  });

  // Text Chat & DMs & File attachments
  socket.on('chat:send', (payload = {}, ack) => {
    const respond = (d) => typeof ack === 'function' && ack(d);
    const room = rooms.get(socket.data.roomId);
    if (!room) return respond({ ok: false, error: 'Not in a room.' });
    const sender = room.participants.get(socket.id);
    if (!sender) return respond({ ok: false, error: 'Not in a room.' });

    const text = sanitizeText(payload.text, 2000);
    let file = null;

    if (payload.file && typeof payload.file === 'object') {
      const dataUrl = typeof payload.file.dataUrl === 'string' ? payload.file.dataUrl : '';
      const approxBytes = Math.ceil((dataUrl.length * 3) / 4);
      if (approxBytes > MAX_FILE_BYTES + 200000) {
        return respond({ ok: false, error: 'File exceeds 5 MB limit.' });
      }
      if (!dataUrl.startsWith('data:')) {
        return respond({ ok: false, error: 'Invalid file data.' });
      }
      file = {
        name: sanitizeText(payload.file.name, 120) || 'attachment',
        type: sanitizeText(payload.file.type, 80) || 'application/octet-stream',
        size: Number(payload.file.size) || approxBytes,
        dataUrl
      };
    }

    if (!text && !file) return respond({ ok: false, error: 'Empty message.' });

    const toId = payload.toId && room.participants.has(payload.toId) ? payload.toId : null;
    const recipient = toId ? room.participants.get(toId) : null;

    const msg = {
      id: crypto.randomUUID(),
      senderId: socket.id,
      senderName: sender.name,
      senderColor: sender.color,
      toId,
      toName: recipient ? recipient.name : null,
      text,
      file,
      reactions: {},
      ts: Date.now()
    };

    room.messages.push(msg);
    if (room.messages.length > MAX_CHAT_HISTORY) room.messages.shift();

    if (toId) {
      socket.emit('chat:message', msg);
      if (toId !== socket.id) io.to(toId).emit('chat:message', msg);
    } else {
      io.to(room.id).emit('chat:message', msg);
    }
    return respond({ ok: true, id: msg.id });
  });

  socket.on('chat:react', ({ messageId, emoji }) => {
    const room = rooms.get(socket.data.roomId);
    if (!room) return;
    const msg = room.messages.find((m) => m.id === messageId);
    if (!msg || msg.system) return;
    const allowed = ['👍', '❤️', '😂', '👏', '🎉', '🔥'];
    if (!allowed.includes(emoji)) return;

    if (!msg.reactions) msg.reactions = {};
    if (!Array.isArray(msg.reactions[emoji])) msg.reactions[emoji] = [];
    const idx = msg.reactions[emoji].indexOf(socket.id);
    if (idx === -1) msg.reactions[emoji].push(socket.id);
    else msg.reactions[emoji].splice(idx, 1);
    if (msg.reactions[emoji].length === 0) delete msg.reactions[emoji];

    const payload = { messageId: msg.id, reactions: msg.reactions };
    if (msg.toId) {
      io.to(msg.senderId).emit('chat:reactions', payload);
      io.to(msg.toId).emit('chat:reactions', payload);
    } else {
      io.to(room.id).emit('chat:reactions', payload);
    }
  });

  socket.on('chat:typing', ({ isTyping, toId }) => {
    const room = rooms.get(socket.data.roomId);
    if (!room) return;
    const sender = room.participants.get(socket.id);
    if (!sender) return;
    const payload = { id: socket.id, name: sender.name, isTyping: Boolean(isTyping), toId: toId || null };
    if (toId && room.participants.has(toId)) {
      io.to(toId).emit('chat:typing', payload);
    } else {
      socket.to(room.id).emit('chat:typing', payload);
    }
  });

  // Live Captions / Transcript
  socket.on('caption:send', (payload = {}) => {
    const room = rooms.get(socket.data.roomId);
    if (!room) return;
    const sender = room.participants.get(socket.id);
    if (!sender) return;
    const text = sanitizeText(payload.text, 500);
    if (!text) return;
    const entry = {
      id: sanitizeText(payload.id, 64) || crypto.randomUUID(),
      senderId: socket.id,
      senderName: sender.name,
      senderColor: sender.color,
      text,
      isFinal: Boolean(payload.isFinal),
      ts: Date.now()
    };
    if (entry.isFinal) {
      room.transcript.push(entry);
      if (room.transcript.length > MAX_TRANSCRIPT_LINES) room.transcript.shift();
    }
    io.to(room.id).emit('caption:update', entry);
  });

  // Collaborative Whiteboard
  socket.on('whiteboard:stroke', (stroke) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || !stroke || typeof stroke !== 'object') return;
    const safeStroke = {
      id: sanitizeText(stroke.id, 64) || crypto.randomUUID(),
      userId: socket.id,
      tool: sanitizeText(stroke.tool, 16) || 'pen',
      color: sanitizeText(stroke.color, 20) || '#ffffff',
      size: Math.max(1, Math.min(48, Number(stroke.size) || 3)),
      points: Array.isArray(stroke.points) ? stroke.points.slice(0, 2000).map((pt) => ({
        x: Math.max(0, Math.min(1, Number(pt.x) || 0)),
        y: Math.max(0, Math.min(1, Number(pt.y) || 0))
      })) : [],
      start: stroke.start ? {
        x: Math.max(0, Math.min(1, Number(stroke.start.x) || 0)),
        y: Math.max(0, Math.min(1, Number(stroke.start.y) || 0))
      } : null,
      end: stroke.end ? {
        x: Math.max(0, Math.min(1, Number(stroke.end.x) || 0)),
        y: Math.max(0, Math.min(1, Number(stroke.end.y) || 0))
      } : null,
      text: stroke.text ? sanitizeText(stroke.text, 200) : null,
      ts: Date.now()
    };
    room.whiteboardStrokes.push(safeStroke);
    if (room.whiteboardStrokes.length > MAX_WHITEBOARD_STROKES) room.whiteboardStrokes.shift();
    room.whiteboardVersion++;
    socket.to(room.id).emit('whiteboard:stroke', safeStroke);
  });

  socket.on('whiteboard:undo', () => {
    const room = rooms.get(socket.data.roomId);
    if (!room) return;
    // Remove last stroke by this user (or last stroke if moderator)
    let idx = -1;
    for (let i = room.whiteboardStrokes.length - 1; i >= 0; i--) {
      if (room.whiteboardStrokes[i].userId === socket.id) {
        idx = i;
        break;
      }
    }
    if (idx === -1 && isModerator(room, socket.id) && room.whiteboardStrokes.length > 0) {
      idx = room.whiteboardStrokes.length - 1;
    }
    if (idx !== -1) {
      const [removed] = room.whiteboardStrokes.splice(idx, 1);
      io.to(room.id).emit('whiteboard:remove', { id: removed.id });
    }
  });

  socket.on('whiteboard:clear', () => {
    const room = rooms.get(socket.data.roomId);
    if (!room) return;
    room.whiteboardStrokes = [];
    room.whiteboardVersion++;
    io.to(room.id).emit('whiteboard:cleared', { by: socket.data.name || 'Someone' });
  });

  socket.on('whiteboard:toggle', ({ open }) => {
    const room = rooms.get(socket.data.roomId);
    if (!room) return;
    socket.to(room.id).emit('whiteboard:notice', {
      open: Boolean(open),
      by: socket.data.name || 'A participant'
    });
  });

  // Live Polls
  socket.on('poll:create', (payload = {}, ack) => {
    const respond = (d) => typeof ack === 'function' && ack(d);
    const room = rooms.get(socket.data.roomId);
    if (!room) return respond({ ok: false, error: 'Not in a room.' });
    const creator = room.participants.get(socket.id);
    if (!creator) return respond({ ok: false, error: 'Not in a room.' });

    const question = sanitizeText(payload.question, 200);
    const rawOptions = Array.isArray(payload.options) ? payload.options : [];
    const options = rawOptions
      .map((o) => sanitizeText(o, 100))
      .filter(Boolean)
      .slice(0, 6);

    if (!question || options.length < 2) {
      return respond({ ok: false, error: 'Enter a question and at least 2 options.' });
    }

    const poll = {
      id: crypto.randomUUID(),
      question,
      options: options.map((text, idx) => ({ id: idx, text, votes: [] })),
      creatorId: socket.id,
      creatorName: creator.name,
      multiple: Boolean(payload.multiple),
      closed: false,
      createdAt: Date.now()
    };

    room.polls.unshift(poll);
    if (room.polls.length > 30) room.polls.pop();
    io.to(room.id).emit('poll:updated', room.polls);
    io.to(room.id).emit('poll:new', { question: poll.question, by: creator.name });
    return respond({ ok: true, pollId: poll.id });
  });

  socket.on('poll:vote', ({ pollId, optionId }) => {
    const room = rooms.get(socket.data.roomId);
    if (!room) return;
    const poll = room.polls.find((p) => p.id === pollId);
    if (!poll || poll.closed) return;
    const target = poll.options.find((o) => o.id === Number(optionId));
    if (!target) return;

    if (!poll.multiple) {
      poll.options.forEach((o) => {
        o.votes = o.votes.filter((id) => id !== socket.id);
      });
      target.votes.push(socket.id);
    } else {
      const idx = target.votes.indexOf(socket.id);
      if (idx === -1) target.votes.push(socket.id);
      else target.votes.splice(idx, 1);
    }
    io.to(room.id).emit('poll:updated', room.polls);
  });

  socket.on('poll:close', ({ pollId }) => {
    const room = rooms.get(socket.data.roomId);
    if (!room) return;
    const poll = room.polls.find((p) => p.id === pollId);
    if (!poll) return;
    if (poll.creatorId !== socket.id && !isModerator(room, socket.id)) return;
    poll.closed = true;
    io.to(room.id).emit('poll:updated', room.polls);
  });

  // Shared Meeting Notes
  socket.on('notes:update', ({ content }) => {
    const room = rooms.get(socket.data.roomId);
    if (!room) return;
    const p = room.participants.get(socket.id);
    if (!p) return;
    room.notes = typeof content === 'string' ? content.slice(0, MAX_NOTES_LENGTH) : '';
    room.notesUpdatedBy = p.name;
    room.notesUpdatedAt = Date.now();
    socket.to(room.id).emit('notes:updated', {
      content: room.notes,
      updatedBy: room.notesUpdatedBy,
      updatedAt: room.notesUpdatedAt
    });
  });

  // Host & Moderation Controls
  socket.on('host:mute', ({ targetId }) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || !isModerator(room, socket.id)) return;
    const target = room.participants.get(targetId);
    if (!target) return;
    io.to(targetId).emit('host:command', { type: 'mute', by: socket.data.name });
  });

  socket.on('host:mute-all', () => {
    const room = rooms.get(socket.data.roomId);
    if (!room || !isModerator(room, socket.id)) return;
    for (const p of room.participants.values()) {
      if (p.id !== socket.id) {
        io.to(p.id).emit('host:command', { type: 'mute', by: socket.data.name });
      }
    }
  });

  socket.on('host:disable-video', ({ targetId }) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || !isModerator(room, socket.id)) return;
    if (!room.participants.has(targetId)) return;
    io.to(targetId).emit('host:command', { type: 'disable-video', by: socket.data.name });
  });

  socket.on('host:lower-hand', ({ targetId }) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || !isModerator(room, socket.id)) return;
    const p = room.participants.get(targetId);
    if (!p) return;
    p.handRaised = false;
    p.handRaisedAt = null;
    room.handQueue = room.handQueue.filter((id) => id !== targetId);
    io.to(room.id).emit('peer:updated', serializeParticipant(p, room));
    io.to(room.id).emit('hand:event', {
      id: targetId,
      name: p.name,
      raised: false,
      handQueue: room.handQueue.filter((id) => room.participants.has(id))
    });
  });

  socket.on('host:kick', ({ targetId }) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || !isModerator(room, socket.id)) return;
    if (targetId === room.hostId) return;
    const targetSocket = io.sockets.sockets.get(targetId);
    if (!targetSocket) return;
    targetSocket.emit('host:command', { type: 'kicked', by: socket.data.name });
    removeParticipantFromRoom(targetSocket, 'kicked');
  });

  socket.on('host:toggle-cohost', ({ targetId }) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || room.hostId !== socket.id) return;
    if (!room.participants.has(targetId) || targetId === room.hostId) return;
    if (room.coHosts.has(targetId)) room.coHosts.delete(targetId);
    else room.coHosts.add(targetId);
    broadcastRoomState(room);
    if (room.coHosts.has(targetId)) {
      io.to(targetId).emit('waiting:updated', Array.from(room.waiting.values()));
    }
  });

  socket.on('host:room-settings', (patch = {}) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || !isModerator(room, socket.id)) return;
    if (typeof patch.locked === 'boolean') room.locked = patch.locked;
    if (typeof patch.waitingRoomEnabled === 'boolean') room.waitingRoomEnabled = patch.waitingRoomEnabled;
    if (typeof patch.title === 'string') room.title = sanitizeText(patch.title, 60);
    if (typeof patch.password === 'string') {
      room.passwordHash = patch.password.trim() ? hashPassword(patch.password.trim()) : null;
    }
    broadcastRoomState(room);
  });

  socket.on('host:admit', ({ targetId }) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || !isModerator(room, socket.id)) return;
    const waitEntry = room.waiting.get(targetId);
    if (!waitEntry) return;
    const targetSocket = io.sockets.sockets.get(targetId);
    if (!targetSocket) {
      room.waiting.delete(targetId);
      io.to(room.id).emit('waiting:updated', Array.from(room.waiting.values()));
      return;
    }
    completeJoin(targetSocket, room, waitEntry);
    for (const p of room.participants.values()) {
      if (isModerator(room, p.id)) {
        io.to(p.id).emit('waiting:updated', Array.from(room.waiting.values()));
      }
    }
  });

  socket.on('host:deny', ({ targetId }) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || !isModerator(room, socket.id)) return;
    if (!room.waiting.has(targetId)) return;
    room.waiting.delete(targetId);
    const targetSocket = io.sockets.sockets.get(targetId);
    if (targetSocket) {
      targetSocket.emit('room:denied', { error: 'The host declined your request to join.' });
      targetSocket.data.roomId = null;
    }
    for (const p of room.participants.values()) {
      if (isModerator(room, p.id)) {
        io.to(p.id).emit('waiting:updated', Array.from(room.waiting.values()));
      }
    }
  });

  socket.on('host:end-meeting', () => {
    const room = rooms.get(socket.data.roomId);
    if (!room || room.hostId !== socket.id) return;
    io.to(room.id).emit('host:command', { type: 'meeting-ended', by: socket.data.name });
    for (const sid of Array.from(room.participants.keys())) {
      const s = io.sockets.sockets.get(sid);
      if (s) {
        s.leave(room.id);
        s.data.roomId = null;
      }
    }
    for (const sid of Array.from(room.waiting.keys())) {
      const s = io.sockets.sockets.get(sid);
      if (s) {
        s.emit('room:denied', { error: 'This meeting has ended.' });
        s.data.roomId = null;
      }
    }
    rooms.delete(room.id);
  });

  socket.on('disconnect', () => {
    removeParticipantFromRoom(socket, 'left');
  });
});

server.listen(PORT, HOST, () => {
  console.log(`\n🚀 PulseMeet Video Chat Server running at http://localhost:${PORT}\n`);
});
