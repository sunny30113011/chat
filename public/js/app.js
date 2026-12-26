import {
  AVATAR_COLORS,
  escapeHtml,
  linkifyEscaped,
  getInitials,
  formatDuration,
  formatTime,
  formatBytes,
  extractRoomIdFromInput,
  downloadText,
  copyToClipboard,
  showToast,
  soundFX,
  getRecentRooms,
  saveRecentRoom
} from './utils.js';
import { MediaManager, EFFECT_FILTERS } from './media.js';
import { WebRTCMesh } from './webrtc.js';
import { Whiteboard } from './whiteboard.js';
import { CallRecorder } from './recorder.js';
import { LiveCaptions } from './captions.js';

const $ = (id) => document.getElementById(id);

const state = {
  screen: 'landing', // 'landing' | 'lobby' | 'call'
  roomId: '',
  roomMeta: { title: '', locked: false, waitingRoomEnabled: false, hasPassword: false, hostId: null },
  pendingCreateOpts: null,
  self: {
    id: '',
    name: localStorage.getItem('pulsemeet_name') || '',
    color: localStorage.getItem('pulsemeet_color') || AVATAR_COLORS[0],
    audioMuted: false,
    videoOff: false,
    screenSharing: false,
    handRaised: false,
    isHost: false,
    isCoHost: false,
    effect: 'none'
  },
  mirrorLocal: localStorage.getItem('pulsemeet_mirror') !== 'false',
  peers: new Map(), // peerId -> serialized participant
  waitingList: [],
  handQueue: [],
  messages: [],
  polls: [],
  notes: '',
  transcript: [],
  typingUsers: new Map(), // id -> name
  peerStats: new Map(),   // id -> stats
  selectedFile: null,
  unreadChat: 0,
  drawerOpen: false,
  drawerTab: 'chat',
  viewMode: 'grid', // 'grid' | 'speaker'
  pinnedId: null,
  activeSpeakerId: null,
  callStartedAt: 0,
  audioSaver: false,
  wbOpen: false,
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
  maxFileBytes: 5 * 1024 * 1024
};

const socket = io({ autoConnect: true });
const media = new MediaManager();
const recorder = new CallRecorder();
let webrtc = null;
let whiteboard = null;
let captions = null;
let callTimerInterval = null;
let lobbyMeterRaf = null;
let speakerDetectInterval = null;
let typingTimer = null;
let notesDebounce = null;
let captionHideTimer = null;
let remoteAnalysers = new Map(); // peerId -> { ctx, analyser, data }

// ======================== INITIALIZATION ========================
async function init() {
  initTheme();
  initClock();
  renderRecentRooms();
  renderColorSwatches();
  bindLandingUI();
  bindLobbyUI();
  bindCallUI();
  bindModalUI();
  bindKeyboardShortcuts();
  bindSocketEvents();

  // Fetch server config (STUN/TURN, limits)
  try {
    const res = await fetch('/api/config');
    if (res.ok) {
      const cfg = await res.json();
      if (Array.isArray(cfg.iceServers)) state.iceServers = cfg.iceServers;
      if (cfg.maxFileBytes) state.maxFileBytes = cfg.maxFileBytes;
    }
  } catch {
    // defaults remain active
  }

  webrtc = new WebRTCMesh({
    socket,
    media,
    iceServers: state.iceServers,
    onRemoteStream: (peerId, stream) => handleRemoteStream(peerId, stream),
    onPeerState: (peerId, connState) => handlePeerConnState(peerId, connState),
    onStats: (statsList) => handleStatsUpdate(statsList)
  });

  whiteboard = new Whiteboard($('whiteboard-canvas'), socket);
  captions = new LiveCaptions(socket, handleCaptionStatus);

  // Restore name
  $('lobby-name').value = state.self.name || '';
  updateLobbyAvatar();

  // Check URL deep link (/room/:roomId or ?room=...)
  const deepRoom = extractDeepLinkRoom();
  if (deepRoom) {
    enterLobby(deepRoom);
  }
}

function extractDeepLinkRoom() {
  const m = window.location.pathname.match(/\/room\/([^/?#]+)/i);
  if (m) return decodeURIComponent(m[1]).toLowerCase();
  const q = new URLSearchParams(window.location.search).get('room');
  return q ? extractRoomIdFromInput(q) : '';
}

function initTheme() {
  const saved = localStorage.getItem('pulsemeet_theme') || 'dark';
  document.documentElement.setAttribute('data-theme', saved);
}
function toggleTheme() {
  const current = document.documentElement.getAttribute('data-theme') || 'dark';
  const next = current === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('pulsemeet_theme', next);
}

function initClock() {
  const tick = () => {
    const el = $('live-clock');
    if (el) {
      el.textContent = new Date().toLocaleTimeString([], {
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit'
      });
    }
  };
  tick();
  setInterval(tick, 15000);
}

function switchScreen(name) {
  state.screen = name;
  document.querySelectorAll('.screen').forEach((s) => s.classList.remove('active'));
  $(`screen-${name}`)?.classList.add('active');
}

function renderRecentRooms() {
  const rooms = getRecentRooms();
  const wrap = $('recent-rooms-wrap');
  const list = $('recent-rooms-list');
  if (!wrap || !list) return;
  if (rooms.length === 0) {
    wrap.classList.add('hidden');
    return;
  }
  wrap.classList.remove('hidden');
  list.innerHTML = rooms
    .map(
      (r) => `
      <button class="recent-chip" data-room="${escapeHtml(r.id)}">
        <span>${escapeHtml(r.title || 'Meeting')}</span>
        <code>${escapeHtml(r.id)}</code>
      </button>`
    )
    .join('');
  list.querySelectorAll('.recent-chip').forEach((btn) => {
    btn.addEventListener('click', () => enterLobby(btn.dataset.room));
  });
}

function renderColorSwatches() {
  const container = $('lobby-color-swatches');
  container.innerHTML = AVATAR_COLORS.map(
    (c) =>
      `<button type="button" class="color-swatch ${c === state.self.color ? 'active' : ''}" data-color="${c}" style="background:${c}" aria-label="Color ${c}"></button>`
  ).join('');
  container.querySelectorAll('.color-swatch').forEach((sw) => {
    sw.addEventListener('click', () => {
      state.self.color = sw.dataset.color;
      localStorage.setItem('pulsemeet_color', state.self.color);
      container.querySelectorAll('.color-swatch').forEach((b) => b.classList.remove('active'));
      sw.classList.add('active');
      updateLobbyAvatar();
    });
  });
}

// ======================== SCREEN 1: LANDING ========================
function bindLandingUI() {
  $('btn-theme-landing').addEventListener('click', toggleTheme);

  document.querySelectorAll('[data-landing-tab]').forEach((tab) => {
    tab.addEventListener('click', () => {
      const target = tab.dataset.landingTab;
      document.querySelectorAll('[data-landing-tab]').forEach((t) => t.classList.toggle('active', t === tab));
      $('landing-tab-create').classList.toggle('active', target === 'create');
      $('landing-tab-join').classList.toggle('active', target === 'join');
    });
  });

  $('btn-toggle-create-opts').addEventListener('click', () => {
    $('create-extra-opts').classList.toggle('hidden');
  });

  $('btn-create-meeting').addEventListener('click', async () => {
    const title = $('create-title').value.trim();
    const customId = extractRoomIdFromInput($('create-room-id').value);
    const password = $('create-password').value;
    const waitingRoomEnabled = $('create-waiting-room').checked;

    try {
      const res = await fetch('/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId: customId || undefined, title, password, waitingRoomEnabled })
      });
      const data = await res.json();
      if (!data.roomId) throw new Error('Could not create room');
      state.pendingCreateOpts = { title, password, waitingRoomEnabled };
      enterLobby(data.roomId, data);
    } catch {
      showToast('Failed to reach signaling server. Please retry.', 'error');
    }
  });

  $('btn-go-join').addEventListener('click', () => {
    const roomId = extractRoomIdFromInput($('join-room-input').value);
    if (!roomId) {
      showToast('Please enter a valid room code or invite link.', 'warn');
      $('join-room-input').focus();
      return;
    }
    state.pendingCreateOpts = null;
    enterLobby(roomId);
  });

  $('join-room-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('btn-go-join').click();
  });
}

// ======================== SCREEN 2: GREEN ROOM LOBBY ========================
async function enterLobby(roomId, preloadedInfo = null) {
  state.roomId = roomId;
  history.replaceState(null, '', `/room/${encodeURIComponent(roomId)}`);
  switchScreen('lobby');
  $('lobby-room-chip').textContent = roomId;
  $('lobby-waiting-state').classList.add('hidden');
  $('btn-join-now').classList.remove('hidden');
  $('btn-join-now').disabled = false;
  $('lobby-password').value = state.pendingCreateOpts?.password || '';

  // Check room metadata on server
  let info = preloadedInfo;
  if (!info) {
    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}`);
      if (res.ok) info = await res.json();
    } catch {
      info = null;
    }
  }

  const badges = [];
  if (info?.exists || info?.roomId) {
    if (info.title) {
      $('lobby-heading').textContent = info.title;
      state.roomMeta.title = info.title;
    } else {
      $('lobby-heading').textContent = 'Ready to join?';
    }
    if (info.participantCount > 0) {
      badges.push(`<span class="mini-badge info">${info.participantCount} in meeting</span>`);
    }
    if (info.hasPassword) {
      badges.push('<span class="mini-badge warn">Password Protected</span>');
      $('lobby-password-group').classList.remove('hidden');
    } else {
      $('lobby-password-group').classList.add('hidden');
    }
    if (info.waitingRoomEnabled) {
      badges.push('<span class="mini-badge host">Waiting Room On</span>');
    }
    if (info.locked) {
      badges.push('<span class="mini-badge rec">Meeting Locked</span>');
    }
  } else {
    $('lobby-heading').textContent = 'Start a new meeting';
    $('lobby-password-group').classList.add('hidden');
  }
  $('lobby-room-badges').innerHTML = badges.join('');

  await startLobbyPreview();
}

async function startLobbyPreview() {
  const { warnings } = await media.acquireMedia({
    micId: media.selectedMicId,
    camId: media.selectedCamId,
    quality: media.quality,
    noiseProcessing: media.noiseProcessing
  });

  if (warnings.length > 0) {
    $('lobby-device-warning').textContent = warnings.join(' ');
    $('lobby-device-warning').classList.remove('hidden');
  } else {
    $('lobby-device-warning').classList.add('hidden');
  }

  syncLobbyPreviewStream();
  await populateDeviceSelects();
  startLobbyAudioMeter();
}

function syncLobbyPreviewStream() {
  const video = $('lobby-video');
  const displayStream = media.getLocalDisplayStream();
  video.srcObject = displayStream;
  video.classList.toggle('mirrored', state.mirrorLocal);
  video.className = `${state.mirrorLocal ? 'mirrored' : ''} fx-${media.currentEffect}`.trim();

  const camOff = media.videoOff || !media.hasRealVideo;
  $('lobby-avatar-fallback').classList.toggle('hidden', !camOff);
  $('lobby-cam-status').textContent = !media.hasRealVideo ? 'No camera detected' : 'Camera is off';
  $('btn-lobby-cam').classList.toggle('muted', camOff);
  $('btn-lobby-mic').classList.toggle('muted', media.audioMuted || !media.hasRealAudio);
  $('lobby-mic-label').textContent = !media.hasRealAudio
    ? 'No mic'
    : media.audioMuted
    ? 'Muted'
    : 'Mic ready';
}

function updateLobbyAvatar() {
  const circle = $('lobby-avatar-circle');
  const name = $('lobby-name').value.trim() || state.self.name || 'Guest';
  circle.textContent = getInitials(name);
  circle.style.background = state.self.color;
}

function startLobbyAudioMeter() {
  if (lobbyMeterRaf) cancelAnimationFrame(lobbyMeterRaf);
  const bars = Array.from(document.querySelectorAll('#lobby-audio-bars span'));
  const tick = () => {
    if (state.screen !== 'lobby') return;
    const lvl = media.getAudioLevel();
    bars.forEach((b, i) => {
      const h = Math.max(4, Math.min(14, 4 + lvl * 18 * (0.6 + ((i % 3) * 0.28))));
      b.style.height = `${h}px`;
    });
    lobbyMeterRaf = requestAnimationFrame(tick);
  };
  lobbyMeterRaf = requestAnimationFrame(tick);
}

async function populateDeviceSelects() {
  const { mics, cams, speakers } = await media.listDevices();
  const fill = (sel, list, currentId, fallbackLabel) => {
    if (!sel) return;
    if (list.length === 0) {
      sel.innerHTML = `<option value="">No ${fallbackLabel} found</option>`;
      return;
    }
    sel.innerHTML = list
      .map(
        (d, i) =>
          `<option value="${escapeHtml(d.deviceId)}" ${d.deviceId === currentId ? 'selected' : ''}>${escapeHtml(
            d.label || `${fallbackLabel} ${i + 1}`
          )}</option>`
      )
      .join('');
  };

  fill($('lobby-mic-select'), mics, media.selectedMicId, 'Microphone');
  fill($('lobby-cam-select'), cams, media.selectedCamId, 'Camera');
  fill($('lobby-speaker-select'), speakers, media.selectedSpeakerId, 'Speaker');

  fill($('set-mic'), mics, media.selectedMicId, 'Microphone');
  fill($('set-cam'), cams, media.selectedCamId, 'Camera');
  fill($('set-speaker'), speakers, media.selectedSpeakerId, 'Speaker');

  const canSetSink = typeof HTMLMediaElement.prototype.setSinkId === 'function' && speakers.length > 0;
  $('lobby-speaker-wrap').classList.toggle('hidden', !canSetSink);
  $('set-speaker-wrap').classList.toggle('hidden', !canSetSink);
}

function bindLobbyUI() {
  $('btn-lobby-back').addEventListener('click', () => {
    if (lobbyMeterRaf) cancelAnimationFrame(lobbyMeterRaf);
    history.replaceState(null, '', '/');
    switchScreen('landing');
    renderRecentRooms();
  });

  $('lobby-name').addEventListener('input', () => {
    state.self.name = $('lobby-name').value.trim();
    updateLobbyAvatar();
  });

  $('btn-lobby-mic').addEventListener('click', () => {
    media.resumeAudioContext();
    if (!media.hasRealAudio) {
      showToast('No microphone available.', 'warn');
      return;
    }
    media.setAudioMuted(!media.audioMuted);
    syncLobbyPreviewStream();
  });

  $('btn-lobby-cam').addEventListener('click', () => {
    if (!media.hasRealVideo) {
      showToast('No camera available.', 'warn');
      return;
    }
    media.setVideoOff(!media.videoOff);
    syncLobbyPreviewStream();
  });

  $('btn-lobby-mirror').addEventListener('click', () => {
    state.mirrorLocal = !state.mirrorLocal;
    localStorage.setItem('pulsemeet_mirror', String(state.mirrorLocal));
    $('set-mirror').checked = state.mirrorLocal;
    syncLobbyPreviewStream();
  });

  $('lobby-effects').querySelectorAll('.effect-pill').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const fx = btn.dataset.effect;
      $('lobby-effects').querySelectorAll('.effect-pill').forEach((b) => b.classList.toggle('active', b === btn));
      await media.setEffect(fx);
      state.self.effect = fx;
      syncEffectSelectionUI(fx);
      syncLobbyPreviewStream();
    });
  });

  $('lobby-mic-select').addEventListener('change', async (e) => {
    await media.acquireMedia({ micId: e.target.value });
    syncLobbyPreviewStream();
  });
  $('lobby-cam-select').addEventListener('change', async (e) => {
    await media.acquireMedia({ camId: e.target.value });
    syncLobbyPreviewStream();
  });
  $('lobby-speaker-select').addEventListener('change', (e) => {
    media.selectedSpeakerId = e.target.value;
  });

  $('btn-join-now').addEventListener('click', joinMeeting);
  $('lobby-name').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') joinMeeting();
  });
  $('lobby-password').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') joinMeeting();
  });

  $('btn-cancel-wait').addEventListener('click', () => {
    socket.emit('room:leave');
    $('lobby-waiting-state').classList.add('hidden');
    $('btn-join-now').classList.remove('hidden');
    $('btn-join-now').disabled = false;
  });
}

function joinMeeting() {
  media.resumeAudioContext();
  const name = $('lobby-name').value.trim() || 'Guest';
  state.self.name = name;
  localStorage.setItem('pulsemeet_name', name);

  const password = $('lobby-password').value || state.pendingCreateOpts?.password || '';
  const payload = {
    roomId: state.roomId,
    name,
    color: state.self.color,
    audioMuted: media.audioMuted,
    videoOff: media.videoOff,
    effect: media.currentEffect,
    password,
    title: state.pendingCreateOpts?.title || undefined,
    waitingRoomEnabled: state.pendingCreateOpts?.waitingRoomEnabled
  };

  $('btn-join-now').disabled = true;
  socket.emit('room:join', payload, (res) => {
    if (!res?.ok) {
      $('btn-join-now').disabled = false;
      if (res?.code === 'PASSWORD_REQUIRED') {
        $('lobby-password-group').classList.remove('hidden');
        $('lobby-password').focus();
      }
      showToast(res?.error || 'Could not join meeting.', 'error');
      return;
    }
    if (res.waiting) {
      $('btn-join-now').classList.add('hidden');
      $('lobby-waiting-state').classList.remove('hidden');
    }
  });
}

// ======================== SOCKET EVENTS ========================
function bindSocketEvents() {
  socket.on('room:waiting', () => {
    $('btn-join-now').classList.add('hidden');
    $('lobby-waiting-state').classList.remove('hidden');
    showToast('Waiting for host approval…', 'info');
  });

  socket.on('room:denied', ({ error }) => {
    $('lobby-waiting-state').classList.add('hidden');
    $('btn-join-now').classList.remove('hidden');
    $('btn-join-now').disabled = false;
    showToast(error || 'Unable to enter room.', 'error', 5000);
  });

  socket.on('room:joined', async (data) => {
    if (lobbyMeterRaf) cancelAnimationFrame(lobbyMeterRaf);
    state.self = { ...state.self, ...data.self };
    state.roomMeta = data.room;
    state.peers.clear();
    (data.peers || []).forEach((p) => state.peers.set(p.id, p));
    state.waitingList = data.waitingList || [];
    state.messages = data.messages || [];
    state.polls = data.polls || [];
    state.notes = data.notes || '';
    state.transcript = data.transcript || [];
    state.handQueue = data.handQueue || [];
    state.callStartedAt = Date.now();
    state.unreadChat = 0;

    saveRecentRoom(state.roomId, state.roomMeta.title);
    switchScreen('call');
    soundFX.join();

    $('call-room-title').textContent = state.roomMeta.title || 'PulseMeet Room';
    $('call-room-code').textContent = state.roomId;
    $('shared-notes').value = state.notes;
    if (data.notesUpdatedBy) {
      $('notes-meta').textContent = `Last edited by ${data.notesUpdatedBy}`;
    }

    whiteboard.resize();
    whiteboard.loadStrokes(data.whiteboardStrokes || []);

    syncRoleUI();
    syncDockControls();
    renderAllTiles();
    renderChatMessages();
    renderPeoplePanel();
    renderPolls();
    renderTranscript();
    updateChatTargets();
    startCallTimer();
    startSpeakerDetection();

    // Establish WebRTC connections with every existing peer
    // New joiner initiates offers to avoid glare
    for (const peer of state.peers.values()) {
      await webrtc.connectToPeer(peer.id, true);
    }

    showToast(`Joined ${state.roomMeta.title || state.roomId}`, 'success');
  });

  socket.on('room:meta', (meta) => {
    state.roomMeta = { ...state.roomMeta, ...meta };
    if (Array.isArray(meta.participants)) {
      meta.participants.forEach((p) => {
        if (p.id === state.self.id) {
          state.self = { ...state.self, ...p };
        } else {
          state.peers.set(p.id, p);
        }
      });
    }
    if (Array.isArray(meta.handQueue)) state.handQueue = meta.handQueue;
    $('call-room-title').textContent = state.roomMeta.title || 'PulseMeet Room';
    syncRoleUI();
    renderPeoplePanel();
    updateAllTileBadges();
  });

  socket.on('peer:joined', (peer) => {
    state.peers.set(peer.id, peer);
    soundFX.join();
    showToast(`${peer.name} joined`, 'info', 2500);
    // Wait for the newly joined peer's offer, just prepare the PC slot
    webrtc.connectToPeer(peer.id, false);
    renderAllTiles();
    renderPeoplePanel();
    updateChatTargets();
  });

  socket.on('peer:updated', (peer) => {
    if (peer.id === state.self.id) {
      state.self = { ...state.self, ...peer };
      syncDockControls();
      syncRoleUI();
    } else {
      state.peers.set(peer.id, peer);
    }
    updateTileState(peer.id);
    renderPeoplePanel();
    updateChatTargets();
    // Auto-spotlight screen sharer
    if (peer.screenSharing && state.viewMode === 'speaker') {
      renderStageLayout();
    }
  });

  socket.on('peer:left', ({ id, name }) => {
    state.peers.delete(id);
    state.peerStats.delete(id);
    webrtc.removePeer(id);
    cleanupRemoteAnalyser(id);
    if (state.pinnedId === id) state.pinnedId = null;
    if (state.activeSpeakerId === id) state.activeSpeakerId = null;
    soundFX.leave();
    showToast(`${name || 'Participant'} left`, 'info', 2200);
    renderAllTiles();
    renderPeoplePanel();
    updateChatTargets();
  });

  socket.on('hand:event', ({ name, raised, handQueue }) => {
    if (Array.isArray(handQueue)) state.handQueue = handQueue;
    if (raised) {
      soundFX.hand();
      showToast(`✋ ${name} raised their hand`, 'warn', 3200);
    }
    renderPeoplePanel();
    updateAllTileBadges();
  });

  socket.on('reaction:show', (r) => {
    spawnFloatingReaction(r.emoji, r.senderName);
  });

  socket.on('chat:message', (msg) => {
    state.messages.push(msg);
    appendChatMessage(msg);
    if (!msg.system && msg.senderId !== state.self.id) {
      soundFX.chat();
      const chatVisible = state.drawerOpen && state.drawerTab === 'chat';
      if (!chatVisible) {
        state.unreadChat++;
        updateUnreadBadges();
        showToast(`${msg.senderName}${msg.toId ? ' (DM)' : ''}: ${msg.text || '📎 Attachment'}`, 'info', 2800);
      }
    }
  });

  socket.on('chat:reactions', ({ messageId, reactions }) => {
    const msg = state.messages.find((m) => m.id === messageId);
    if (msg) {
      msg.reactions = reactions;
      updateMessageReactionsDOM(messageId, reactions);
    }
  });

  socket.on('chat:typing', ({ id, name, isTyping }) => {
    if (isTyping) state.typingUsers.set(id, name);
    else state.typingUsers.delete(id);
    renderTypingIndicator();
  });

  socket.on('caption:update', (entry) => {
    showCaptionLine(entry);
    if (entry.isFinal) {
      state.transcript.push(entry);
      appendTranscriptLine(entry);
    }
  });

  socket.on('whiteboard:stroke', (stroke) => {
    whiteboard.addRemoteStroke(stroke);
  });
  socket.on('whiteboard:remove', ({ id }) => {
    whiteboard.removeStrokeById(id);
  });
  socket.on('whiteboard:cleared', ({ by }) => {
    whiteboard.clearLocal();
    showToast(`${by} cleared the whiteboard`, 'info', 2200);
  });
  socket.on('whiteboard:notice', ({ open, by }) => {
    if (open && !state.wbOpen) {
      showToast(`🎨 ${by} opened the shared whiteboard`, 'info', 3500);
    }
  });

  socket.on('poll:updated', (polls) => {
    state.polls = polls || [];
    renderPolls();
  });
  socket.on('poll:new', ({ question, by }) => {
    if (!(state.drawerOpen && state.drawerTab === 'polls')) {
      $('badge-polls-unread').classList.remove('hidden');
      showToast(`📊 ${by} started a poll: ${question}`, 'info', 3500);
    }
  });

  socket.on('notes:updated', ({ content, updatedBy }) => {
    state.notes = content;
    const ta = $('shared-notes');
    if (ta && document.activeElement !== ta) {
      ta.value = content;
    } else if (ta && ta.value !== content) {
      const start = ta.selectionStart;
      const end = ta.selectionEnd;
      ta.value = content;
      try { ta.setSelectionRange(start, end); } catch {}
    }
    $('notes-meta').textContent = `Updated by ${updatedBy}`;
  });

  socket.on('waiting:updated', (list) => {
    state.waitingList = Array.isArray(list) ? list : [];
    renderPeoplePanel();
    updateWaitingBanner();
  });
  socket.on('waiting:request', (entry) => {
    soundFX.knock();
    showToast(`${entry.name} is in the waiting room`, 'warn', 4500);
  });

  socket.on('host:command', ({ type, by }) => {
    if (type === 'mute') {
      media.setAudioMuted(true);
      state.self.audioMuted = true;
      emitMediaState();
      syncDockControls();
      updateTileState(state.self.id);
      showToast(`${by || 'Host'} muted your microphone`, 'warn');
    } else if (type === 'disable-video') {
      media.setVideoOff(true);
      state.self.videoOff = true;
      emitMediaState();
      syncDockControls();
      updateTileState(state.self.id);
      showToast(`${by || 'Host'} turned off your camera`, 'warn');
    } else if (type === 'kicked') {
      showToast(`You were removed from the meeting by ${by || 'the host'}.`, 'error', 5000);
      leaveCallCleanup(true);
    } else if (type === 'meeting-ended') {
      showToast(`The meeting was ended by ${by || 'the host'}.`, 'warn', 5000);
      leaveCallCleanup(true);
    }
  });
}

// ======================== CALL UI & CONTROLS ========================
function bindCallUI() {
  $('btn-theme-call').addEventListener('click', toggleTheme);
  $('btn-copy-link').addEventListener('click', copyInviteLink);
  $('btn-open-invite').addEventListener('click', openInviteModal);
  $('btn-open-stats').addEventListener('click', openStatsModal);
  $('btn-open-shortcuts').addEventListener('click', () => openModal('modal-shortcuts'));
  $('btn-fullscreen').addEventListener('click', toggleFullscreen);

  $('btn-view-grid').addEventListener('click', () => setViewMode('grid'));
  $('btn-view-speaker').addEventListener('click', () => setViewMode('speaker'));

  $('btn-mic').addEventListener('click', toggleMic);
  $('btn-cam').addEventListener('click', toggleCam);
  $('btn-share').addEventListener('click', toggleScreenShare);
  $('btn-hand').addEventListener('click', toggleHand);
  $('btn-whiteboard').addEventListener('click', () => toggleWhiteboard());
  $('btn-captions').addEventListener('click', toggleCaptions);
  $('btn-record').addEventListener('click', toggleRecording);
  $('btn-leave').addEventListener('click', () => leaveCallCleanup(false));

  // Drawer buttons
  $('btn-drawer-chat').addEventListener('click', () => toggleDrawer('chat'));
  $('btn-drawer-people').addEventListener('click', () => toggleDrawer('people'));
  $('btn-close-drawer').addEventListener('click', () => closeDrawer());
  $('btn-banner-view-waiting').addEventListener('click', () => openDrawer('people'));

  document.querySelectorAll('.drawer-tab').forEach((tab) => {
    tab.addEventListener('click', () => openDrawer(tab.dataset.tab));
  });

  // Popovers
  $('btn-reactions').addEventListener('click', (e) => {
    e.stopPropagation();
    $('more-popover').classList.add('hidden');
    $('reactions-popover').classList.toggle('hidden');
  });
  $('reactions-popover').querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', () => {
      socket.emit('reaction:send', btn.dataset.emoji);
      $('reactions-popover').classList.add('hidden');
    });
  });

  $('btn-more').addEventListener('click', (e) => {
    e.stopPropagation();
    $('reactions-popover').classList.add('hidden');
    $('more-popover').classList.toggle('hidden');
  });
  $('more-popover').querySelectorAll('button[data-action]').forEach((btn) => {
    btn.addEventListener('click', () => {
      $('more-popover').classList.add('hidden');
      handleMoreAction(btn.dataset.action);
    });
  });

  document.addEventListener('click', () => {
    $('reactions-popover')?.classList.add('hidden');
    $('more-popover')?.classList.add('hidden');
  });

  // Whiteboard toolbar
  document.querySelectorAll('[data-wb-tool]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-wb-tool]').forEach((b) => b.classList.toggle('active', b === btn));
      whiteboard.setTool(btn.dataset.wbTool);
    });
  });
  $('wb-colors').querySelectorAll('.wb-color').forEach((btn) => {
    btn.addEventListener('click', () => {
      $('wb-colors').querySelectorAll('.wb-color').forEach((b) => b.classList.toggle('active', b === btn));
      whiteboard.setColor(btn.dataset.color);
    });
  });
  $('wb-size').addEventListener('input', (e) => whiteboard.setSize(e.target.value));
  $('wb-undo').addEventListener('click', () => socket.emit('whiteboard:undo'));
  $('wb-clear').addEventListener('click', () => {
    if (confirm('Clear the shared whiteboard for everyone?')) {
      socket.emit('whiteboard:clear');
    }
  });
  $('wb-export').addEventListener('click', () => {
    const a = document.createElement('a');
    a.href = whiteboard.exportPNG();
    a.download = `pulsemeet-whiteboard-${state.roomId}.png`;
    a.click();
  });
  $('wb-close').addEventListener('click', () => toggleWhiteboard(false));

  // Chat composer
  $('chat-form').addEventListener('submit', onChatSubmit);
  $('chat-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      $('chat-form').requestSubmit();
    }
  });
  $('chat-input').addEventListener('input', () => {
    const ta = $('chat-input');
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(90, ta.scrollHeight)}px`;
    const toId = $('chat-target').value || null;
    socket.emit('chat:typing', { isTyping: true, toId });
    clearTimeout(typingTimer);
    typingTimer = setTimeout(() => socket.emit('chat:typing', { isTyping: false, toId }), 1400);
  });
  $('btn-chat-attach').addEventListener('click', () => $('chat-file-input').click());
  $('chat-file-input').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) stageFileAttachment(file);
  });
  $('btn-export-chat').addEventListener('click', exportChat);

  // Drag & drop files into chat pane
  const chatPane = $('pane-chat');
  chatPane.addEventListener('dragover', (e) => e.preventDefault());
  chatPane.addEventListener('drop', (e) => {
    e.preventDefault();
    const file = e.dataTransfer?.files?.[0];
    if (file) stageFileAttachment(file);
  });

  // People panel
  $('people-search').addEventListener('input', renderPeoplePanel);
  $('btn-mute-all').addEventListener('click', () => {
    socket.emit('host:mute-all');
    showToast('Requested mute for all participants', 'info');
  });

  // Polls panel
  $('btn-toggle-poll-form').addEventListener('click', () => {
    $('poll-create-form').classList.toggle('hidden');
  });
  $('btn-cancel-poll').addEventListener('click', () => {
    $('poll-create-form').classList.add('hidden');
  });
  $('btn-add-poll-opt').addEventListener('click', () => {
    const wrap = $('poll-options-inputs');
    if (wrap.children.length >= 6) {
      showToast('Maximum 6 poll options.', 'warn');
      return;
    }
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'poll-opt-input';
    input.maxLength = 100;
    input.placeholder = `Option ${wrap.children.length + 1}`;
    wrap.appendChild(input);
  });
  $('poll-create-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const question = $('poll-question').value.trim();
    const options = Array.from(document.querySelectorAll('.poll-opt-input'))
      .map((i) => i.value.trim())
      .filter(Boolean);
    const multiple = $('poll-multiple').checked;
    socket.emit('poll:create', { question, options, multiple }, (res) => {
      if (!res?.ok) {
        showToast(res?.error || 'Could not create poll.', 'error');
        return;
      }
      $('poll-create-form').reset();
      $('poll-options-inputs').innerHTML = `
        <input type="text" class="poll-opt-input" maxlength="100" placeholder="Option 1" required />
        <input type="text" class="poll-opt-input" maxlength="100" placeholder="Option 2" required />
      `;
      $('poll-create-form').classList.add('hidden');
    });
  });

  // Shared notes
  $('shared-notes').addEventListener('input', () => {
    const content = $('shared-notes').value;
    state.notes = content;
    clearTimeout(notesDebounce);
    notesDebounce = setTimeout(() => {
      socket.emit('notes:update', { content });
      $('notes-meta').textContent = 'Synced';
    }, 220);
  });
  $('btn-export-notes').addEventListener('click', () => {
    downloadText(`pulsemeet-notes-${state.roomId}.md`, state.notes || '# Meeting Notes\n', 'text/markdown');
  });

  // Transcript
  $('btn-toggle-cc-from-tab').addEventListener('click', toggleCaptions);
  $('btn-export-transcript').addEventListener('click', exportTranscript);
}

function handleMoreAction(action) {
  switch (action) {
    case 'mobile-share':
      toggleScreenShare();
      break;
    case 'mobile-hand':
      toggleHand();
      break;
    case 'mobile-board':
      toggleWhiteboard();
      break;
    case 'mobile-cc':
      toggleCaptions();
      break;
    case 'mobile-record':
      toggleRecording();
      break;
    case 'settings':
      $('set-name').value = state.self.name;
      $('set-mirror').checked = state.mirrorLocal;
      $('set-sounds').checked = soundFX.enabled;
      $('set-noise').checked = media.noiseProcessing;
      $('set-quality').value = media.quality;
      populateDeviceSelects();
      openModal('modal-settings');
      break;
    case 'effects':
      syncEffectSelectionUI(media.currentEffect);
      openModal('modal-effects');
      break;
    case 'pip':
      togglePiP();
      break;
    case 'saver':
      state.audioSaver = !state.audioSaver;
      webrtc.setAudioOnlySaver(state.audioSaver);
      $('badge-saver').classList.toggle('hidden', !state.audioSaver);
      showToast(state.audioSaver ? 'Audio-only saver enabled (incoming video paused)' : 'HD video resumed', 'info');
      break;
    case 'polls':
      openDrawer('polls');
      break;
    case 'notes':
      openDrawer('notes');
      break;
    case 'stats':
      openStatsModal();
      break;
    case 'toggle-lock':
      socket.emit('host:room-settings', { locked: !state.roomMeta.locked });
      showToast(!state.roomMeta.locked ? 'Meeting locked' : 'Meeting unlocked', 'info');
      break;
    case 'toggle-waiting':
      socket.emit('host:room-settings', { waitingRoomEnabled: !state.roomMeta.waitingRoomEnabled });
      showToast(!state.roomMeta.waitingRoomEnabled ? 'Waiting room enabled' : 'Waiting room disabled', 'info');
      break;
    case 'end-all':
      if (confirm('End this meeting for all participants?')) {
        socket.emit('host:end-meeting');
      }
      break;
  }
}

function toggleMic() {
  media.resumeAudioContext();
  if (!media.hasRealAudio) {
    showToast('No microphone available in this browser/device.', 'warn');
    return;
  }
  const muted = media.setAudioMuted(!media.audioMuted);
  state.self.audioMuted = muted;
  emitMediaState();
  syncDockControls();
  updateTileState(state.self.id);
}

function toggleCam() {
  if (!media.hasRealVideo) {
    showToast('No camera available in this browser/device.', 'warn');
    return;
  }
  const off = media.setVideoOff(!media.videoOff);
  state.self.videoOff = off;
  emitMediaState();
  syncDockControls();
  updateTileState(state.self.id);
}

async function toggleScreenShare() {
  if (media.isScreenSharing()) {
    media.stopScreenShare();
    await restoreCameraAfterShare();
    return;
  }
  try {
    const stream = await media.startScreenShare(async () => {
      await restoreCameraAfterShare();
    });
    const screenVideoTrack = stream.getVideoTracks()[0];
    if (screenVideoTrack) {
      await webrtc.replaceVideoTrack(screenVideoTrack);
    }
    state.self.screenSharing = true;
    emitMediaState();
    syncDockControls();
    refreshLocalTileStream();
    setViewMode('speaker');
    showToast('Screen sharing started', 'success');
  } catch (err) {
    if (err?.name !== 'NotAllowedError') {
      showToast(err?.message || 'Could not start screen share.', 'error');
    }
  }
}

async function restoreCameraAfterShare() {
  const camTrack = media.getOutgoingVideoTrack();
  await webrtc.replaceVideoTrack(camTrack);
  state.self.screenSharing = false;
  emitMediaState();
  syncDockControls();
  refreshLocalTileStream();
  showToast('Screen sharing stopped', 'info');
}

function toggleHand() {
  state.self.handRaised = !state.self.handRaised;
  socket.emit('hand:toggle', state.self.handRaised);
  syncDockControls();
}

function toggleWhiteboard(force) {
  const next = typeof force === 'boolean' ? force : !state.wbOpen;
  state.wbOpen = next;
  $('whiteboard-overlay').classList.toggle('hidden', !next);
  $('btn-whiteboard').classList.toggle('active', next);
  if (next) {
    setTimeout(() => whiteboard.resize(), 30);
    socket.emit('whiteboard:toggle', { open: true });
  }
}

function toggleCaptions() {
  const on = captions.toggle();
  $('btn-captions').classList.toggle('active', on);
  $('btn-toggle-cc-from-tab').textContent = on ? 'Turn Off CC' : 'Turn On CC';
  if (!on) $('captions-bar').classList.add('hidden');
}

function handleCaptionStatus(status) {
  if (status === 'unsupported') {
    showToast('Live captions require Chrome, Edge, or a browser supporting Web Speech API.', 'warn', 4500);
    $('btn-captions').classList.remove('active');
  } else if (status === 'denied') {
    showToast('Microphone permission denied for live captions.', 'error');
    $('btn-captions').classList.remove('active');
  } else if (status === 'started') {
    showToast('Live captions turned on (speak clearly)', 'success', 2400);
  }
}

function toggleRecording() {
  if (recorder.isRecording) {
    recorder.stop();
    $('btn-record').classList.remove('recording');
    $('badge-recording').classList.add('hidden');
    showToast('Recording saved! Check your downloads.', 'success');
    return;
  }
  try {
    recorder.start({
      roomId: state.roomId,
      getStreams: () => {
        const list = [
          {
            name: state.self.name,
            color: state.self.color,
            videoOff: state.self.videoOff && !state.self.screenSharing,
            stream: media.getLocalDisplayStream(),
            videoEl: document.querySelector(`#tile-${cssEscape(state.self.id)} video`)
          }
        ];
        state.peers.forEach((p) => {
          list.push({
            name: p.name,
            color: p.color,
            videoOff: p.videoOff && !p.screenSharing,
            stream: webrtc.getRemoteStream(p.id),
            videoEl: document.querySelector(`#tile-${cssEscape(p.id)} video`)
          });
        });
        return list;
      }
    });
    $('btn-record').classList.add('recording');
    $('badge-recording').classList.remove('hidden');
    showToast('Recording started (local .webm file)', 'success');
  } catch (err) {
    showToast(err?.message || 'Could not start recording.', 'error');
  }
}

async function togglePiP() {
  try {
    if (document.pictureInPictureElement) {
      await document.exitPictureInPicture();
      return;
    }
    const target =
      document.querySelector('.spotlight-main video') ||
      document.querySelector('#video-stage video');
    if (target && target.readyState >= 2) {
      await target.requestPictureInPicture();
    } else {
      showToast('No active video stream for Picture-in-Picture.', 'warn');
    }
  } catch {
    showToast('Picture-in-Picture is unavailable here.', 'warn');
  }
}

function toggleFullscreen() {
  if (!document.fullscreenElement) {
    document.documentElement.requestFullscreen?.().catch(() => {});
  } else {
    document.exitFullscreen?.().catch(() => {});
  }
}

function emitMediaState() {
  socket.emit('media:state', {
    audioMuted: state.self.audioMuted,
    videoOff: state.self.videoOff,
    screenSharing: state.self.screenSharing,
    name: state.self.name,
    effect: media.currentEffect
  });
}

function syncDockControls() {
  $('btn-mic').classList.toggle('off', state.self.audioMuted || !media.hasRealAudio);
  $('btn-cam').classList.toggle('off', state.self.videoOff || !media.hasRealVideo);
  $('btn-share').classList.toggle('active', state.self.screenSharing);
  $('btn-hand').classList.toggle('active', state.self.handRaised);
}

function syncRoleUI() {
  const isHost = state.roomMeta.hostId === state.self.id;
  const isCoHost = state.self.isCoHost;
  const isMod = isHost || isCoHost;

  $('badge-host').classList.toggle('hidden', !isHost);
  $('badge-cohost').classList.toggle('hidden', isHost || !isCoHost);
  $('badge-locked').classList.toggle('hidden', !state.roomMeta.locked);
  $('badge-waiting-room').classList.toggle('hidden', !state.roomMeta.waitingRoomEnabled);

  document.querySelectorAll('.host-only').forEach((el) => el.classList.toggle('hidden', !isMod));
  document.querySelectorAll('.host-real-only').forEach((el) => el.classList.toggle('hidden', !isHost));

  $('menu-lock-btn').textContent = state.roomMeta.locked ? '🔓 Unlock Meeting' : '🔒 Lock Meeting';
  $('menu-waiting-btn').textContent = state.roomMeta.waitingRoomEnabled
    ? '🚪 Disable Waiting Room'
    : '🚪 Enable Waiting Room';
  updateWaitingBanner();
}

function updateWaitingBanner() {
  const isMod = state.roomMeta.hostId === state.self.id || state.self.isCoHost;
  const count = state.waitingList.length;
  const banner = $('waiting-alert-banner');
  if (!isMod || count === 0) {
    banner.classList.add('hidden');
    return;
  }
  $('waiting-alert-text').textContent =
    count === 1 ? `${state.waitingList[0].name} is waiting to join` : `${count} guests are waiting to join`;
  banner.classList.remove('hidden');
}

// ======================== VIDEO STAGE & TILES ========================
function setViewMode(mode) {
  state.viewMode = mode;
  $('btn-view-grid').classList.toggle('active', mode === 'grid');
  $('btn-view-speaker').classList.toggle('active', mode === 'speaker');
  renderStageLayout();
}

function getAllParticipantsList() {
  return [state.self, ...Array.from(state.peers.values())];
}

function createTileElement(p, isSelf) {
  const tile = document.createElement('div');
  tile.className = 'video-tile';
  tile.id = `tile-${p.id}`;
  tile.dataset.peerId = p.id;

  tile.innerHTML = `
    <video autoplay playsinline ${isSelf ? 'muted' : ''}></video>
    <div class="tile-avatar">
      <div class="avatar-circle md" style="background:${escapeHtml(p.color || '#6366f1')}">${escapeHtml(getInitials(p.name))}</div>
      <span class="avatar-subtext">${escapeHtml(p.name)}</span>
    </div>
    <div class="tile-top-left">
      <span class="tile-badge hand hidden">✋ Hand</span>
      <span class="tile-badge screen hidden">🖥️ Sharing</span>
      <span class="tile-badge quality hidden"></span>
    </div>
    <div class="tile-top-right">
      <button class="tile-action-btn btn-pin" title="Pin / Unpin">📌</button>
      ${!isSelf ? '<button class="tile-action-btn btn-dm-peer" title="Direct Message">💬</button>' : ''}
    </div>
    <div class="tile-bottom">
      <div class="tile-name-pill">
        <span class="tile-mic-dot"></span>
        <span class="tile-name-text">${escapeHtml(p.name)}${isSelf ? ' (You)' : ''}</span>
      </div>
    </div>
  `;

  const video = tile.querySelector('video');
  if (isSelf) {
    video.srcObject = media.getLocalDisplayStream();
  } else {
    const stream = webrtc?.getRemoteStream(p.id);
    if (stream) video.srcObject = stream;
    if (media.selectedSpeakerId) media.applySpeakerDevice(video, media.selectedSpeakerId);
  }

  tile.querySelector('.btn-pin').addEventListener('click', (e) => {
    e.stopPropagation();
    state.pinnedId = state.pinnedId === p.id ? null : p.id;
    if (state.pinnedId) setViewMode('speaker');
    else renderStageLayout();
  });

  const dmBtn = tile.querySelector('.btn-dm-peer');
  if (dmBtn) {
    dmBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openDrawer('chat');
      $('chat-target').value = p.id;
    });
  }

  tile.addEventListener('dblclick', () => {
    state.pinnedId = state.pinnedId === p.id ? null : p.id;
    setViewMode(state.pinnedId ? 'speaker' : 'grid');
  });

  return tile;
}

function renderAllTiles() {
  const stage = $('video-stage');
  const existingTiles = new Map();
  stage.querySelectorAll('.video-tile').forEach((el) => existingTiles.set(el.dataset.peerId, el));

  const participants = getAllParticipantsList();
  const nextTiles = participants.map((p) => {
    const existing = existingTiles.get(p.id);
    if (existing) return existing;
    return createTileElement(p, p.id === state.self.id);
  });

  stage.innerHTML = '';
  nextTiles.forEach((t) => stage.appendChild(t));
  participants.forEach((p) => updateTileState(p.id));
  renderStageLayout();
}

function renderStageLayout() {
  const stage = $('video-stage');
  const tiles = Array.from(stage.querySelectorAll('.video-tile'));
  if (tiles.length === 0) return;

  const sharer = getAllParticipantsList().find((p) => p.screenSharing);
  const useSpeaker = state.viewMode === 'speaker' || Boolean(state.pinnedId) || Boolean(sharer);

  stage.className = 'video-stage';
  if (useSpeaker && tiles.length > 1) {
    stage.classList.add('layout-speaker');
    const spotlightId =
      state.pinnedId || sharer?.id || state.activeSpeakerId || Array.from(state.peers.keys())[0] || state.self.id;
    const mainWrap = document.createElement('div');
    mainWrap.className = 'spotlight-main';
    const stripWrap = document.createElement('div');
    stripWrap.className = 'spotlight-strip';

    let placedMain = false;
    tiles.forEach((t) => {
      if (t.dataset.peerId === spotlightId && !placedMain) {
        mainWrap.appendChild(t);
        placedMain = true;
      } else {
        stripWrap.appendChild(t);
      }
    });
    if (!placedMain && tiles[0]) mainWrap.appendChild(tiles[0]);

    stage.innerHTML = '';
    stage.appendChild(mainWrap);
    if (stripWrap.children.length > 0) stage.appendChild(stripWrap);
  } else {
    stage.classList.add('layout-grid');
    const c = tiles.length;
    if (c <= 6) stage.classList.add(`count-${c}`);
    else stage.classList.add('count-many');
    stage.innerHTML = '';
    tiles.forEach((t) => stage.appendChild(t));
  }
}

function refreshLocalTileStream() {
  const tile = $(`tile-${state.self.id}`);
  if (!tile) return;
  const video = tile.querySelector('video');
  video.srcObject = media.getLocalDisplayStream();
  updateTileState(state.self.id);
}

function updateTileState(peerId) {
  const tile = $(`tile-${peerId}`);
  if (!tile) return;
  const isSelf = peerId === state.self.id;
  const p = isSelf ? state.self : state.peers.get(peerId);
  if (!p) return;

  const video = tile.querySelector('video');
  const avatar = tile.querySelector('.tile-avatar');
  const circle = tile.querySelector('.avatar-circle');
  const showAvatar = (p.videoOff || (isSelf && !media.hasRealVideo)) && !p.screenSharing;

  avatar.classList.toggle('hidden', !showAvatar);
  circle.textContent = getInitials(p.name);
  circle.style.background = p.color || '#6366f1';
  avatar.querySelector('.avatar-subtext').textContent = p.name;

  video.classList.toggle('mirrored', isSelf && state.mirrorLocal && !p.screenSharing);
  video.classList.toggle('contain', Boolean(p.screenSharing));

  tile.querySelector('.tile-name-text').textContent = `${p.name}${isSelf ? ' (You)' : ''}`;
  tile.querySelector('.tile-mic-dot').classList.toggle('muted', Boolean(p.audioMuted));
  tile.querySelector('.tile-badge.hand').classList.toggle('hidden', !p.handRaised);
  tile.querySelector('.tile-badge.screen').classList.toggle('hidden', !p.screenSharing);
  tile.classList.toggle('pinned', state.pinnedId === peerId);
  tile.classList.toggle('speaking', state.activeSpeakerId === peerId && !p.audioMuted);

  const qBadge = tile.querySelector('.tile-badge.quality');
  const st = state.peerStats.get(peerId);
  if (!isSelf && st) {
    qBadge.classList.remove('hidden', 'quality-good', 'quality-warn', 'quality-bad');
    qBadge.classList.add(`quality-${st.quality}`);
    qBadge.textContent = st.rttMs !== null ? `${st.rttMs}ms` : st.state;
  } else {
    qBadge.classList.add('hidden');
  }
}

function updateAllTileBadges() {
  getAllParticipantsList().forEach((p) => updateTileState(p.id));
}

function handleRemoteStream(peerId, stream) {
  let tile = $(`tile-${peerId}`);
  if (!tile) {
    renderAllTiles();
    tile = $(`tile-${peerId}`);
  }
  if (tile) {
    const video = tile.querySelector('video');
    if (video.srcObject !== stream) {
      video.srcObject = stream;
      video.play().catch(() => {});
    }
    if (media.selectedSpeakerId) {
      media.applySpeakerDevice(video, media.selectedSpeakerId);
    }
  }
  attachRemoteAnalyser(peerId, stream);
}

function handlePeerConnState(peerId, connState) {
  if (connState === 'connected') {
    updateTileState(peerId);
  }
}

function handleStatsUpdate(statsList) {
  statsList.forEach((s) => {
    state.peerStats.set(s.id, s);
    updateTileState(s.id);
  });
  if (!$('modal-stats').classList.contains('hidden')) {
    renderStatsModalContent();
  }
}

// Active Speaker Detection
function attachRemoteAnalyser(peerId, stream) {
  const audioTracks = stream.getAudioTracks();
  if (audioTracks.length === 0 || remoteAnalysers.has(peerId)) return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const src = ctx.createMediaStreamSource(new MediaStream([audioTracks[0]]));
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    src.connect(analyser);
    remoteAnalysers.set(peerId, { ctx, analyser, data: new Uint8Array(analyser.frequencyBinCount) });
  } catch {
    // ignore
  }
}

function cleanupRemoteAnalyser(peerId) {
  const a = remoteAnalysers.get(peerId);
  if (a) {
    a.ctx.close().catch(() => {});
    remoteAnalysers.delete(peerId);
  }
}

function startSpeakerDetection() {
  if (speakerDetectInterval) clearInterval(speakerDetectInterval);
  speakerDetectInterval = setInterval(() => {
    let loudestId = null;
    let loudestVal = 0.14; // noise threshold

    const localLvl = media.getAudioLevel();
    if (localLvl > loudestVal && !state.self.audioMuted) {
      loudestVal = localLvl;
      loudestId = state.self.id;
    }

    remoteAnalysers.forEach((entry, peerId) => {
      const p = state.peers.get(peerId);
      if (!p || p.audioMuted) return;
      entry.analyser.getByteFrequencyData(entry.data);
      let sum = 0;
      for (let i = 0; i < entry.data.length; i++) sum += entry.data[i];
      const lvl = sum / (entry.data.length * 90);
      if (lvl > loudestVal) {
        loudestVal = lvl;
        loudestId = peerId;
      }
    });

    if (loudestId !== state.activeSpeakerId) {
      const prev = state.activeSpeakerId;
      state.activeSpeakerId = loudestId;
      if (prev) updateTileState(prev);
      if (loudestId) updateTileState(loudestId);
    }
  }, 280);
}

// ======================== DRAWER PANELS ========================
function toggleDrawer(tab) {
  if (state.drawerOpen && state.drawerTab === tab) {
    closeDrawer();
  } else {
    openDrawer(tab);
  }
}

function openDrawer(tab) {
  state.drawerOpen = true;
  state.drawerTab = tab;
  $('side-drawer').classList.add('open');
  $('screen-call').classList.add('drawer-open');
  document.querySelectorAll('.drawer-tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
  document.querySelectorAll('.drawer-pane').forEach((p) => p.classList.toggle('active', p.id === `pane-${tab}`));
  $('btn-drawer-chat').classList.toggle('active', tab === 'chat');
  $('btn-drawer-people').classList.toggle('active', tab === 'people');

  if (tab === 'chat') {
    state.unreadChat = 0;
    updateUnreadBadges();
    const box = $('chat-messages');
    box.scrollTop = box.scrollHeight;
  } else if (tab === 'polls') {
    $('badge-polls-unread').classList.add('hidden');
  }
}

function closeDrawer() {
  state.drawerOpen = false;
  $('side-drawer').classList.remove('open');
  $('screen-call').classList.remove('drawer-open');
  $('btn-drawer-chat').classList.remove('active');
  $('btn-drawer-people').classList.remove('active');
}

function updateUnreadBadges() {
  const n = state.unreadChat;
  $('badge-chat-unread').textContent = n;
  $('badge-chat-unread').classList.toggle('hidden', n === 0);
  $('dock-chat-dot').textContent = n;
  $('dock-chat-dot').classList.toggle('hidden', n === 0);
}

// --- Chat ---
function updateChatTargets() {
  const sel = $('chat-target');
  const current = sel.value;
  let html = '<option value="">To: Everyone</option>';
  state.peers.forEach((p) => {
    html += `<option value="${escapeHtml(p.id)}">DM: ${escapeHtml(p.name)}</option>`;
  });
  sel.innerHTML = html;
  if (Array.from(sel.options).some((o) => o.value === current)) sel.value = current;
}

function stageFileAttachment(file) {
  if (file.size > state.maxFileBytes) {
    showToast(`File too large (max ${formatBytes(state.maxFileBytes)}).`, 'error');
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    state.selectedFile = {
      name: file.name,
      type: file.type,
      size: file.size,
      dataUrl: reader.result
    };
    const prev = $('chat-file-preview');
    prev.innerHTML = `
      <span>📎 ${escapeHtml(file.name)} (${formatBytes(file.size)})</span>
      <button type="button" class="tiny-icon-btn" id="btn-clear-file">✕</button>
    `;
    prev.classList.remove('hidden');
    $('btn-clear-file').addEventListener('click', clearStagedFile);
  };
  reader.readAsDataURL(file);
}

function clearStagedFile() {
  state.selectedFile = null;
  $('chat-file-input').value = '';
  $('chat-file-preview').classList.add('hidden');
}

function onChatSubmit(e) {
  e.preventDefault();
  const text = $('chat-input').value.trim();
  const toId = $('chat-target').value || null;
  if (!text && !state.selectedFile) return;

  socket.emit('chat:send', { text, toId, file: state.selectedFile }, (res) => {
    if (!res?.ok) {
      showToast(res?.error || 'Failed to send message.', 'error');
      return;
    }
    $('chat-input').value = '';
    $('chat-input').style.height = 'auto';
    clearStagedFile();
    socket.emit('chat:typing', { isTyping: false, toId });
  });
}

function renderChatMessages() {
  const box = $('chat-messages');
  box.innerHTML = '';
  state.messages.forEach((m) => appendChatMessage(m));
}

function appendChatMessage(msg) {
  const box = $('chat-messages');
  if (msg.system) {
    const div = document.createElement('div');
    div.className = 'chat-system';
    div.textContent = msg.text;
    box.appendChild(div);
    box.scrollTop = box.scrollHeight;
    return;
  }

  const isSelf = msg.senderId === state.self.id;
  const wrap = document.createElement('div');
  wrap.className = `chat-msg ${isSelf ? 'self' : ''} ${msg.toId ? 'dm' : ''}`;
  wrap.dataset.msgId = msg.id;

  const dmLabel = msg.toId
    ? `<span class="chat-dm-tag">DM ${isSelf ? `→ ${escapeHtml(msg.toName || '')}` : 'to you'}</span>`
    : '';

  let fileHtml = '';
  if (msg.file) {
    if (msg.file.type?.startsWith('image/')) {
      fileHtml = `<a href="${msg.file.dataUrl}" download="${escapeHtml(msg.file.name)}" target="_blank">
        <img class="chat-file-img" src="${msg.file.dataUrl}" alt="${escapeHtml(msg.file.name)}" />
      </a>`;
    } else {
      fileHtml = `<a class="chat-file-card" href="${msg.file.dataUrl}" download="${escapeHtml(msg.file.name)}">
        📎 <span>${escapeHtml(msg.file.name)} (${formatBytes(msg.file.size)})</span>
      </a>`;
    }
  }

  wrap.innerHTML = `
    <div class="chat-meta">
      <strong>${escapeHtml(isSelf ? 'You' : msg.senderName)}</strong>
      ${dmLabel}
      <span>${formatTime(msg.ts)}</span>
    </div>
    <div class="chat-bubble">
      ${msg.text ? linkifyEscaped(msg.text) : ''}
      ${fileHtml}
    </div>
    <div class="chat-react-row">
      <div class="msg-reactions"></div>
      ${['👍', '❤️', '😂', '👏']
        .map((em) => `<button class="msg-quick-react" data-em="${em}" title="React ${em}">${em}</button>`)
        .join('')}
    </div>
  `;

  wrap.querySelectorAll('.msg-quick-react').forEach((btn) => {
    btn.addEventListener('click', () => {
      socket.emit('chat:react', { messageId: msg.id, emoji: btn.dataset.em });
    });
  });

  box.appendChild(wrap);
  updateMessageReactionsDOM(msg.id, msg.reactions || {});
  box.scrollTop = box.scrollHeight;
}

function updateMessageReactionsDOM(messageId, reactions) {
  const wrap = document.querySelector(`.chat-msg[data-msg-id="${cssEscape(messageId)}"] .msg-reactions`);
  if (!wrap) return;
  wrap.innerHTML = Object.entries(reactions || {})
    .map(([em, users]) => {
      const mine = Array.isArray(users) && users.includes(state.self.id);
      return `<button class="msg-react-chip ${mine ? 'mine' : ''}" data-em="${em}">${em} ${users.length}</button>`;
    })
    .join('');
  wrap.querySelectorAll('.msg-react-chip').forEach((btn) => {
    btn.addEventListener('click', () => socket.emit('chat:react', { messageId, emoji: btn.dataset.em }));
  });
}

function renderTypingIndicator() {
  const el = $('typing-indicator');
  const names = Array.from(state.typingUsers.values());
  if (names.length === 0) {
    el.classList.add('hidden');
    return;
  }
  el.textContent =
    names.length === 1 ? `${names[0]} is typing…` : `${names.slice(0, 2).join(', ')} are typing…`;
  el.classList.remove('hidden');
}

function exportChat() {
  const lines = state.messages.map((m) => {
    if (m.system) return `[${formatTime(m.ts)}] * ${m.text}`;
    const tag = m.toId ? ` (DM)` : '';
    const attach = m.file ? ` [File: ${m.file.name}]` : '';
    return `[${formatTime(m.ts)}] ${m.senderName}${tag}: ${m.text}${attach}`;
  });
  downloadText(`pulsemeet-chat-${state.roomId}.txt`, lines.join('\n') || 'No messages.');
}

// --- People Panel ---
function renderPeoplePanel() {
  const isHost = state.roomMeta.hostId === state.self.id;
  const isMod = isHost || state.self.isCoHost;
  const q = ($('people-search').value || '').trim().toLowerCase();
  const all = getAllParticipantsList();

  $('badge-people-count').textContent = all.length;
  $('in-meeting-count').textContent = all.length;

  // Waiting Room
  const waitSection = $('waiting-section');
  if (isMod && state.waitingList.length > 0) {
    waitSection.classList.remove('hidden');
    $('waiting-count').textContent = state.waitingList.length;
    $('waiting-list').innerHTML = state.waitingList
      .map(
        (w) => `
      <div class="person-row">
        <div class="avatar-circle sm" style="background:${escapeHtml(w.color || '#6366f1')}">${escapeHtml(getInitials(w.name))}</div>
        <div class="person-meta">
          <div class="person-name">${escapeHtml(w.name)}</div>
          <div class="person-role">Waiting to join</div>
        </div>
        <div class="person-actions">
          <button class="btn btn-primary btn-xs" data-admit="${escapeHtml(w.id)}">Admit</button>
          <button class="btn btn-ghost btn-xs" data-deny="${escapeHtml(w.id)}">Deny</button>
        </div>
      </div>`
      )
      .join('');
    $('waiting-list').querySelectorAll('[data-admit]').forEach((b) => {
      b.addEventListener('click', () => socket.emit('host:admit', { targetId: b.dataset.admit }));
    });
    $('waiting-list').querySelectorAll('[data-deny]').forEach((b) => {
      b.addEventListener('click', () => socket.emit('host:deny', { targetId: b.dataset.deny }));
    });
  } else {
    waitSection.classList.add('hidden');
  }

  // Hand Queue
  const raised = state.handQueue
    .map((id) => (id === state.self.id ? state.self : state.peers.get(id)))
    .filter((p) => p && p.handRaised);
  const handsSection = $('hands-section');
  if (raised.length > 0) {
    handsSection.classList.remove('hidden');
    $('hands-count').textContent = raised.length;
    $('hands-list').innerHTML = raised
      .map(
        (p, idx) => `
      <div class="person-row">
        <span style="font-weight:700;color:#fbbf24;font-size:0.8rem;">#${idx + 1}</span>
        <div class="avatar-circle sm" style="background:${escapeHtml(p.color || '#6366f1')}">${escapeHtml(getInitials(p.name))}</div>
        <div class="person-meta">
          <div class="person-name">${escapeHtml(p.name)}</div>
          <div class="person-role">✋ Raised hand</div>
        </div>
        ${isMod ? `<button class="btn btn-ghost btn-xs" data-lower="${escapeHtml(p.id)}">Lower</button>` : ''}
      </div>`
      )
      .join('');
    $('hands-list').querySelectorAll('[data-lower]').forEach((b) => {
      b.addEventListener('click', () => socket.emit('host:lower-hand', { targetId: b.dataset.lower }));
    });
  } else {
    handsSection.classList.add('hidden');
  }

  // Participants
  const filtered = all.filter((p) => !q || p.name.toLowerCase().includes(q));
  $('people-list').innerHTML = filtered
    .map((p) => {
      const isSelf = p.id === state.self.id;
      const roles = [];
      if (isSelf) roles.push('You');
      if (p.id === state.roomMeta.hostId) roles.push('Host');
      else if (p.isCoHost) roles.push('Co-Host');
      if (p.screenSharing) roles.push('Sharing');

      const actions = [];
      if (!isSelf) {
        actions.push(`<button class="tiny-icon-btn" data-dm="${escapeHtml(p.id)}" title="Direct Message">💬</button>`);
        if (isMod) {
          actions.push(`<button class="tiny-icon-btn" data-mute="${escapeHtml(p.id)}" title="Mute Mic">${p.audioMuted ? '🔇' : '🎙️'}</button>`);
          actions.push(`<button class="tiny-icon-btn" data-novid="${escapeHtml(p.id)}" title="Turn Off Camera">📷</button>`);
        }
        if (isHost) {
          actions.push(`<button class="tiny-icon-btn" data-cohost="${escapeHtml(p.id)}" title="${p.isCoHost ? 'Remove Co-Host' : 'Make Co-Host'}">⭐</button>`);
        }
        if (isMod && p.id !== state.roomMeta.hostId) {
          actions.push(`<button class="tiny-icon-btn danger" data-kick="${escapeHtml(p.id)}" title="Remove">✕</button>`);
        }
      }

      return `
      <div class="person-row">
        <div class="avatar-circle sm" style="background:${escapeHtml(p.color || '#6366f1')}">${escapeHtml(getInitials(p.name))}</div>
        <div class="person-meta">
          <div class="person-name">${escapeHtml(p.name)} ${p.handRaised ? '✋' : ''}</div>
          <div class="person-role">${escapeHtml(roles.join(' • ') || (p.audioMuted ? 'Muted' : 'Speaking enabled'))}</div>
        </div>
        <div class="person-actions">${actions.join('')}</div>
      </div>`;
    })
    .join('');

  $('people-list').querySelectorAll('[data-dm]').forEach((b) => {
    b.addEventListener('click', () => {
      openDrawer('chat');
      $('chat-target').value = b.dataset.dm;
    });
  });
  $('people-list').querySelectorAll('[data-mute]').forEach((b) => {
    b.addEventListener('click', () => socket.emit('host:mute', { targetId: b.dataset.mute }));
  });
  $('people-list').querySelectorAll('[data-novid]').forEach((b) => {
    b.addEventListener('click', () => socket.emit('host:disable-video', { targetId: b.dataset.novid }));
  });
  $('people-list').querySelectorAll('[data-cohost]').forEach((b) => {
    b.addEventListener('click', () => socket.emit('host:toggle-cohost', { targetId: b.dataset.cohost }));
  });
  $('people-list').querySelectorAll('[data-kick]').forEach((b) => {
    b.addEventListener('click', () => {
      if (confirm('Remove this participant from the meeting?')) {
        socket.emit('host:kick', { targetId: b.dataset.kick });
      }
    });
  });
}

// --- Polls ---
function renderPolls() {
  const list = $('polls-list');
  if (state.polls.length === 0) {
    list.innerHTML = '<div class="muted-text sm" style="text-align:center;padding:24px 8px;">No polls yet. Create one to gather quick feedback from the room.</div>';
    return;
  }
  const isMod = state.roomMeta.hostId === state.self.id || state.self.isCoHost;

  list.innerHTML = state.polls
    .map((poll) => {
      const totalVotes = poll.options.reduce((sum, o) => sum + (o.votes?.length || 0), 0);
      const canClose = !poll.closed && (poll.creatorId === state.self.id || isMod);
      return `
      <div class="poll-card">
        <h4>${escapeHtml(poll.question)}</h4>
        <div class="poll-sub">
          By ${escapeHtml(poll.creatorName)} &bull; ${totalVotes} vote${totalVotes === 1 ? '' : 's'} ${poll.closed ? '&bull; Closed' : ''}
        </div>
        ${poll.options
          .map((o) => {
            const count = o.votes?.length || 0;
            const pct = totalVotes > 0 ? Math.round((count / totalVotes) * 100) : 0;
            const voted = o.votes?.includes(state.self.id);
            return `
            <button class="poll-option ${voted ? 'voted' : ''}" data-poll="${escapeHtml(poll.id)}" data-opt="${o.id}" ${poll.closed ? 'disabled' : ''}>
              <div class="poll-bar" style="width:${pct}%"></div>
              <span>${escapeHtml(o.text)}</span>
              <span><strong>${pct}%</strong> (${count})</span>
            </button>`;
          })
          .join('')}
        ${canClose ? `<button class="btn btn-ghost btn-xs" data-close-poll="${escapeHtml(poll.id)}" style="margin-top:4px;">Close Poll</button>` : ''}
      </div>`;
    })
    .join('');

  list.querySelectorAll('.poll-option').forEach((btn) => {
    btn.addEventListener('click', () => {
      socket.emit('poll:vote', { pollId: btn.dataset.poll, optionId: Number(btn.dataset.opt) });
    });
  });
  list.querySelectorAll('[data-close-poll]').forEach((btn) => {
    btn.addEventListener('click', () => socket.emit('poll:close', { pollId: btn.dataset.closePoll }));
  });
}

// --- Captions & Transcript ---
function showCaptionLine(entry) {
  const bar = $('captions-bar');
  bar.innerHTML = `<strong>${escapeHtml(entry.senderName)}:</strong> ${escapeHtml(entry.text)}`;
  bar.classList.remove('hidden');
  clearTimeout(captionHideTimer);
  captionHideTimer = setTimeout(() => bar.classList.add('hidden'), entry.isFinal ? 5200 : 8000);
}

function renderTranscript() {
  const list = $('transcript-list');
  list.innerHTML = '';
  if (state.transcript.length === 0) {
    list.innerHTML = '<div class="muted-text sm" style="text-align:center;padding:20px;">Turn on CC to capture live speech transcripts.</div>';
    return;
  }
  state.transcript.forEach((entry) => appendTranscriptLine(entry));
}

function appendTranscriptLine(entry) {
  const list = $('transcript-list');
  if (list.children.length === 1 && list.textContent.includes('Turn on CC')) {
    list.innerHTML = '';
  }
  const div = document.createElement('div');
  div.className = 'transcript-item';
  div.innerHTML = `
    <div class="transcript-item-head">
      <strong>${escapeHtml(entry.senderName)}</strong>
      <span>${formatTime(entry.ts)}</span>
    </div>
    <div>${escapeHtml(entry.text)}</div>
  `;
  list.appendChild(div);
  list.scrollTop = list.scrollHeight;
}

function exportTranscript() {
  const lines = state.transcript.map((t) => `[${formatTime(t.ts)}] ${t.senderName}: ${t.text}`);
  downloadText(`pulsemeet-transcript-${state.roomId}.txt`, lines.join('\n') || 'No transcript lines yet.');
}

// --- Floating Reactions ---
function spawnFloatingReaction(emoji, senderName) {
  const layer = $('reactions-layer');
  const el = document.createElement('div');
  el.className = 'floating-reaction';
  el.style.left = `${16 + Math.random() * 68}%`;
  el.innerHTML = `<span class="emoji">${escapeHtml(emoji)}</span><span class="sender">${escapeHtml(senderName)}</span>`;
  layer.appendChild(el);
  setTimeout(() => el.remove(), 2900);
}

// ======================== MODALS & SETTINGS ========================
function openModal(id) {
  $('modal-backdrop').classList.remove('hidden');
  document.querySelectorAll('.modal').forEach((m) => m.classList.toggle('hidden', m.id !== id));
}
function closeModals() {
  $('modal-backdrop').classList.add('hidden');
  document.querySelectorAll('.modal').forEach((m) => m.classList.add('hidden'));
}

function openInviteModal() {
  const link = `${window.location.origin}/room/${encodeURIComponent(state.roomId)}`;
  $('invite-link-input').value = link;
  $('invite-code-input').value = state.roomId;
  $('invite-mailto').href = `mailto:?subject=${encodeURIComponent(
    `Join my PulseMeet call: ${state.roomMeta.title || state.roomId}`
  )}&body=${encodeURIComponent(`Join the video meeting here:\n${link}\n\nRoom Code: ${state.roomId}`)}`;
  openModal('modal-invite');
}

async function copyInviteLink() {
  const link = `${window.location.origin}/room/${encodeURIComponent(state.roomId)}`;
  const ok = await copyToClipboard(link);
  showToast(ok ? 'Invite link copied to clipboard!' : 'Could not copy link.', ok ? 'success' : 'error');
}

function openStatsModal() {
  renderStatsModalContent();
  openModal('modal-stats');
}

function renderStatsModalContent() {
  const el = $('stats-content');
  if (state.peers.size === 0) {
    el.innerHTML = '<div class="stat-card">You are currently the only participant in this room. Invite someone or open a second browser tab to inspect live WebRTC peer stats.</div>';
    return;
  }
  el.innerHTML = Array.from(state.peers.values())
    .map((p) => {
      const s = state.peerStats.get(p.id);
      return `
      <div class="stat-card">
        <div class="stat-row"><strong>${escapeHtml(p.name)}</strong><span>${escapeHtml(s?.state || 'connecting')}</span></div>
        <div class="stat-row"><span>ICE State</span><strong>${escapeHtml(s?.iceState || 'checking')}</strong></div>
        <div class="stat-row"><span>Round-Trip Latency</span><strong>${s?.rttMs != null ? `${s.rttMs} ms` : '—'}</strong></div>
        <div class="stat-row"><span>Packet Loss</span><strong>${s?.lossPct ?? 0}%</strong></div>
        <div class="stat-row"><span>Inbound Bitrate</span><strong>${s?.kbps ?? 0} kbps</strong></div>
      </div>`;
    })
    .join('');
}

function syncEffectSelectionUI(fx) {
  document.querySelectorAll('#lobby-effects .effect-pill').forEach((b) => {
    b.classList.toggle('active', b.dataset.effect === fx);
  });
  document.querySelectorAll('#call-effects-grid .effect-card').forEach((b) => {
    b.classList.toggle('active', b.dataset.effect === fx);
  });
}

function bindModalUI() {
  $('modal-backdrop').addEventListener('click', (e) => {
    if (e.target === $('modal-backdrop')) closeModals();
  });
  document.querySelectorAll('.modal-close').forEach((b) => b.addEventListener('click', closeModals));

  $('btn-invite-copy-link').addEventListener('click', copyInviteLink);
  $('btn-invite-copy-code').addEventListener('click', async () => {
    const ok = await copyToClipboard(state.roomId);
    showToast(ok ? 'Room code copied!' : 'Copy failed.', ok ? 'success' : 'error');
  });
  $('btn-open-second-tab').addEventListener('click', () => {
    window.open(`${window.location.origin}/room/${encodeURIComponent(state.roomId)}`, '_blank');
  });

  // In-call Effects
  $('call-effects-grid').querySelectorAll('.effect-card').forEach((card) => {
    card.addEventListener('click', async () => {
      const fx = card.dataset.effect;
      syncEffectSelectionUI(fx);
      const nextTrack = await media.setEffect(fx);
      if (!media.isScreenSharing()) {
        await webrtc.replaceVideoTrack(nextTrack);
      }
      state.self.effect = fx;
      emitMediaState();
      refreshLocalTileStream();
      showToast(`Effect: ${card.querySelector('span').textContent}`, 'info', 2000);
    });
  });

  // Settings live bindings
  $('set-name').addEventListener('change', (e) => {
    const next = e.target.value.trim();
    if (!next) return;
    state.self.name = next;
    localStorage.setItem('pulsemeet_name', next);
    emitMediaState();
    updateTileState(state.self.id);
    renderPeoplePanel();
  });

  $('set-mirror').addEventListener('change', (e) => {
    state.mirrorLocal = e.target.checked;
    localStorage.setItem('pulsemeet_mirror', String(state.mirrorLocal));
    updateTileState(state.self.id);
  });

  $('set-sounds').addEventListener('change', (e) => {
    soundFX.enabled = e.target.checked;
  });

  $('set-noise').addEventListener('change', async (e) => {
    await media.acquireMedia({ noiseProcessing: e.target.checked });
    await webrtc.replaceAudioTrack(media.getOutgoingAudioTrack());
    refreshLocalTileStream();
  });

  $('set-quality').addEventListener('change', async (e) => {
    await media.acquireMedia({ quality: e.target.value });
    if (!media.isScreenSharing()) {
      await webrtc.replaceVideoTrack(media.getOutgoingVideoTrack());
    }
    refreshLocalTileStream();
    showToast(`Video quality updated (${e.target.value.toUpperCase()})`, 'info', 2000);
  });

  $('set-mic').addEventListener('change', async (e) => {
    await media.acquireMedia({ micId: e.target.value });
    await webrtc.replaceAudioTrack(media.getOutgoingAudioTrack());
    refreshLocalTileStream();
  });

  $('set-cam').addEventListener('change', async (e) => {
    await media.acquireMedia({ camId: e.target.value });
    if (!media.isScreenSharing()) {
      await webrtc.replaceVideoTrack(media.getOutgoingVideoTrack());
    }
    refreshLocalTileStream();
  });

  $('set-speaker').addEventListener('change', (e) => {
    const id = e.target.value;
    document.querySelectorAll('#video-stage video').forEach((v) => media.applySpeakerDevice(v, id));
    media.selectedSpeakerId = id;
    showToast('Speaker output changed', 'info', 1800);
  });

  $('btn-save-room-security').addEventListener('click', () => {
    socket.emit('host:room-settings', { password: $('set-room-password').value });
    showToast('Room security updated', 'success');
  });
}

// ======================== KEYBOARD SHORTCUTS ========================
function bindKeyboardShortcuts() {
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeModals();
      if (state.wbOpen) toggleWhiteboard(false);
      $('reactions-popover').classList.add('hidden');
      $('more-popover').classList.add('hidden');
      return;
    }
    if (state.screen !== 'call') return;
    const tag = e.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    const k = e.key.toLowerCase();
    if (k === 'm') toggleMic();
    else if (k === 'v') toggleCam();
    else if (k === 's') toggleScreenShare();
    else if (k === 'h') toggleHand();
    else if (k === 'c') toggleDrawer('chat');
    else if (k === 'p') toggleDrawer('people');
    else if (k === 'w') toggleWhiteboard();
    else if (k === 'r') toggleRecording();
    else if (k === 'f') toggleFullscreen();
    else if (e.key === '?') openModal('modal-shortcuts');
  });
}

// ======================== TIMERS & CLEANUP ========================
function startCallTimer() {
  if (callTimerInterval) clearInterval(callTimerInterval);
  callTimerInterval = setInterval(() => {
    $('call-timer').textContent = formatDuration(Date.now() - state.callStartedAt);
    if (recorder.isRecording) {
      $('rec-timer').textContent = formatDuration(Date.now() - recorder.startedAt);
    }
  }, 1000);
}

function leaveCallCleanup(silent = false) {
  if (recorder.isRecording) recorder.stop();
  captions.stop();
  if (callTimerInterval) clearInterval(callTimerInterval);
  if (speakerDetectInterval) clearInterval(speakerDetectInterval);
  remoteAnalysers.forEach((_, id) => cleanupRemoteAnalyser(id));

  if (!silent) {
    socket.emit('room:leave');
    showToast('You left the meeting', 'info', 2500);
  }
  webrtc.closeAll();
  media.stopScreenShare();
  state.peers.clear();
  state.peerStats.clear();
  state.waitingList = [];
  state.handQueue = [];
  state.wbOpen = false;
  state.pinnedId = null;
  state.activeSpeakerId = null;
  state.self.screenSharing = false;
  state.self.handRaised = false;
  $('whiteboard-overlay').classList.add('hidden');
  closeDrawer();
  closeModals();
  history.replaceState(null, '', '/');
  switchScreen('landing');
  renderRecentRooms();
}

function cssEscape(id) {
  return typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : String(id).replace(/[^a-zA-Z0-9_-]/g, '');
}

window.addEventListener('beforeunload', () => {
  if (state.screen === 'call') {
    socket.emit('room:leave');
  }
});

// Unused import check safeguard
void EFFECT_FILTERS;

init();
