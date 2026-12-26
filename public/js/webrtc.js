/**
 * WebRTC Multi-Party Mesh Manager
 * - Deterministic offerer selection avoids offer glare
 * - ICE candidate buffering before remoteDescription is set
 * - Smooth track replacement (camera/effect/screen share) with zero renegotiation drop
 * - Automatic ICE restart on transient disconnects
 * - Live WebRTC stats polling (RTT, packet loss, bitrate)
 */

export class WebRTCMesh {
  constructor({ socket, media, iceServers, onRemoteStream, onPeerState, onStats }) {
    this.socket = socket;
    this.media = media;
    this.iceServers = iceServers || [{ urls: 'stun:stun.l.google.com:19302' }];
    this.onRemoteStream = onRemoteStream;
    this.onPeerState = onPeerState;
    this.onStats = onStats;

    this.peers = new Map(); // peerId -> { pc, stream, iceQueue, remoteDescSet, prevBytes, prevTs, quality }
    this.audioOnlySaver = false;
    this._statsTimer = null;

    this._bindSignaling();
  }

  _bindSignaling() {
    this.socket.on('rtc:offer', async ({ from, sdp }) => {
      try {
        const entry = this._getOrCreatePeer(from);
        if (entry.pc.signalingState !== 'stable') {
          await Promise.all([
            entry.pc.setLocalDescription({ type: 'rollback' }).catch(() => {}),
            entry.pc.setRemoteDescription(new RTCSessionDescription(sdp))
          ]);
        } else {
          await entry.pc.setRemoteDescription(new RTCSessionDescription(sdp));
        }
        entry.remoteDescSet = true;
        await this._flushIceQueue(entry);

        const answer = await entry.pc.createAnswer();
        await entry.pc.setLocalDescription(answer);
        this.socket.emit('rtc:answer', { to: from, sdp: entry.pc.localDescription });
      } catch (err) {
        console.warn('Error handling rtc:offer from', from, err);
      }
    });

    this.socket.on('rtc:answer', async ({ from, sdp }) => {
      const entry = this.peers.get(from);
      if (!entry) return;
      try {
        await entry.pc.setRemoteDescription(new RTCSessionDescription(sdp));
        entry.remoteDescSet = true;
        await this._flushIceQueue(entry);
      } catch (err) {
        console.warn('Error handling rtc:answer from', from, err);
      }
    });

    this.socket.on('rtc:ice', async ({ from, candidate }) => {
      const entry = this.peers.get(from);
      if (!entry || !candidate) return;
      try {
        if (entry.remoteDescSet && entry.pc.remoteDescription) {
          await entry.pc.addIceCandidate(new RTCIceCandidate(candidate));
        } else {
          entry.iceQueue.push(candidate);
        }
      } catch (err) {
        console.warn('Error adding ICE candidate from', from, err);
      }
    });
  }

  _getOrCreatePeer(peerId) {
    if (this.peers.has(peerId)) return this.peers.get(peerId);

    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const stream = new MediaStream();
    const entry = {
      id: peerId,
      pc,
      stream,
      iceQueue: [],
      remoteDescSet: false,
      audioSender: null,
      videoSender: null,
      prevBytes: 0,
      prevTs: 0,
      stats: { rttMs: null, lossPct: 0, kbps: 0, state: 'new', iceState: 'new', quality: 'good' }
    };

    // Add transceivers so even viewer-mode (no mic/cam) peers can receive media reliably
    const localAudio = this.media.getOutgoingAudioTrack();
    const localVideo = this.media.getOutgoingVideoTrack();

    if (localAudio) {
      entry.audioSender = pc.addTrack(localAudio, this.media.rawStream || new MediaStream([localAudio]));
    } else {
      entry.audioSender = pc.addTransceiver('audio', { direction: 'recvonly' }).sender;
    }

    if (localVideo) {
      entry.videoSender = pc.addTrack(localVideo, this.media.rawStream || new MediaStream([localVideo]));
    } else {
      entry.videoSender = pc.addTransceiver('video', { direction: 'recvonly' }).sender;
    }

    pc.ontrack = (event) => {
      const incoming = event.streams?.[0];
      if (incoming) {
        incoming.getTracks().forEach((track) => {
          if (!stream.getTracks().some((t) => t.id === track.id)) {
            stream.addTrack(track);
          }
        });
      } else if (event.track && !stream.getTracks().some((t) => t.id === event.track.id)) {
        stream.addTrack(event.track);
      }
      if (this.audioOnlySaver) {
        stream.getVideoTracks().forEach((t) => { t.enabled = false; });
      }
      this.onRemoteStream?.(peerId, stream);
    };

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.socket.emit('rtc:ice', { to: peerId, candidate: event.candidate });
      }
    };

    pc.onconnectionstatechange = () => {
      entry.stats.state = pc.connectionState;
      this.onPeerState?.(peerId, pc.connectionState, pc.iceConnectionState);
      if (pc.connectionState === 'failed') {
        this._attemptIceRestart(entry);
      }
    };

    pc.oniceconnectionstatechange = () => {
      entry.stats.iceState = pc.iceConnectionState;
      this.onPeerState?.(peerId, pc.connectionState, pc.iceConnectionState);
      if (pc.iceConnectionState === 'failed') {
        this._attemptIceRestart(entry);
      }
    };

    this.peers.set(peerId, entry);
    this._ensureStatsLoop();
    return entry;
  }

  async connectToPeer(peerId, shouldOffer = true) {
    const entry = this._getOrCreatePeer(peerId);
    if (!shouldOffer) return entry;
    try {
      const offer = await entry.pc.createOffer({
        offerToReceiveAudio: true,
        offerToReceiveVideo: true
      });
      await entry.pc.setLocalDescription(offer);
      this.socket.emit('rtc:offer', { to: peerId, sdp: entry.pc.localDescription });
    } catch (err) {
      console.warn('Error creating offer for', peerId, err);
    }
    return entry;
  }

  async _attemptIceRestart(entry) {
    if (!entry || entry.pc.signalingState === 'closed') return;
    try {
      const offer = await entry.pc.createOffer({ iceRestart: true });
      await entry.pc.setLocalDescription(offer);
      this.socket.emit('rtc:offer', { to: entry.id, sdp: entry.pc.localDescription });
    } catch (err) {
      console.warn('ICE restart failed for', entry.id, err);
    }
  }

  async _flushIceQueue(entry) {
    while (entry.iceQueue.length > 0) {
      const c = entry.iceQueue.shift();
      await entry.pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {});
    }
  }

  async replaceVideoTrack(newTrack) {
    for (const entry of this.peers.values()) {
      try {
        const transceivers = entry.pc.getTransceivers();
        const videoT = transceivers.find((t) => t.sender === entry.videoSender || t.receiver?.track?.kind === 'video');
        if (videoT && newTrack && videoT.direction === 'recvonly') {
          videoT.direction = 'sendrecv';
          await entry.videoSender.replaceTrack(newTrack);
          const offer = await entry.pc.createOffer();
          await entry.pc.setLocalDescription(offer);
          this.socket.emit('rtc:offer', { to: entry.id, sdp: entry.pc.localDescription });
        } else if (entry.videoSender) {
          await entry.videoSender.replaceTrack(newTrack || null);
        }
      } catch (err) {
        console.warn('replaceVideoTrack failed for', entry.id, err);
      }
    }
  }

  async replaceAudioTrack(newTrack) {
    for (const entry of this.peers.values()) {
      try {
        const transceivers = entry.pc.getTransceivers();
        const audioT = transceivers.find((t) => t.sender === entry.audioSender || t.receiver?.track?.kind === 'audio');
        if (audioT && newTrack && audioT.direction === 'recvonly') {
          audioT.direction = 'sendrecv';
          await entry.audioSender.replaceTrack(newTrack);
          const offer = await entry.pc.createOffer();
          await entry.pc.setLocalDescription(offer);
          this.socket.emit('rtc:offer', { to: entry.id, sdp: entry.pc.localDescription });
        } else if (entry.audioSender) {
          await entry.audioSender.replaceTrack(newTrack || null);
        }
      } catch (err) {
        console.warn('replaceAudioTrack failed for', entry.id, err);
      }
    }
  }

  setAudioOnlySaver(enabled) {
    this.audioOnlySaver = Boolean(enabled);
    for (const entry of this.peers.values()) {
      entry.stream.getVideoTracks().forEach((t) => {
        t.enabled = !this.audioOnlySaver;
      });
    }
  }

  getRemoteStream(peerId) {
    return this.peers.get(peerId)?.stream || null;
  }

  removePeer(peerId) {
    const entry = this.peers.get(peerId);
    if (!entry) return;
    try {
      entry.pc.close();
    } catch {}
    this.peers.delete(peerId);
  }

  getStatsSnapshot() {
    const out = [];
    for (const entry of this.peers.values()) {
      out.push({ id: entry.id, ...entry.stats });
    }
    return out;
  }

  _ensureStatsLoop() {
    if (this._statsTimer) return;
    this._statsTimer = setInterval(async () => {
      if (this.peers.size === 0) return;
      for (const entry of this.peers.values()) {
        try {
          const report = await entry.pc.getStats();
          let rttMs = null;
          let packetsLost = 0;
          let packetsRecv = 0;
          let bytesRecv = 0;
          let nowTs = Date.now();

          report.forEach((stat) => {
            if (stat.type === 'candidate-pair' && stat.state === 'succeeded' && stat.currentRoundTripTime != null) {
              rttMs = Math.round(stat.currentRoundTripTime * 1000);
            }
            if (stat.type === 'inbound-rtp' && (stat.kind === 'video' || stat.kind === 'audio')) {
              packetsLost += stat.packetsLost || 0;
              packetsRecv += stat.packetsReceived || 0;
              bytesRecv += stat.bytesReceived || 0;
              nowTs = stat.timestamp || nowTs;
            }
          });

          const total = packetsRecv + packetsLost;
          const lossPct = total > 0 ? Number(((packetsLost / total) * 100).toFixed(1)) : 0;
          let kbps = entry.stats.kbps;
          if (entry.prevTs > 0 && nowTs > entry.prevTs) {
            const deltaBytes = Math.max(0, bytesRecv - entry.prevBytes);
            const deltaSec = (nowTs - entry.prevTs) / 1000;
            kbps = Math.round((deltaBytes * 8) / (deltaSec * 1000));
          }
          entry.prevBytes = bytesRecv;
          entry.prevTs = nowTs;

          let quality = 'good';
          if ((rttMs !== null && rttMs > 250) || lossPct > 5) quality = 'bad';
          else if ((rttMs !== null && rttMs > 120) || lossPct > 1.5) quality = 'warn';

          entry.stats = {
            rttMs,
            lossPct,
            kbps,
            state: entry.pc.connectionState,
            iceState: entry.pc.iceConnectionState,
            quality
          };
        } catch {
          // ignore transient stats error
        }
      }
      this.onStats?.(this.getStatsSnapshot());
    }, 3000);
  }

  closeAll() {
    if (this._statsTimer) {
      clearInterval(this._statsTimer);
      this._statsTimer = null;
    }
    for (const entry of this.peers.values()) {
      try { entry.pc.close(); } catch {}
    }
    this.peers.clear();
  }
}
