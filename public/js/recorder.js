/**
 * Local Call Recorder (MediaRecorder)
 * Composites all visible call video tiles into a 1280x720 canvas AND mixes
 * all active local + remote audio tracks into a single downloadable .webm file.
 */
import { downloadBlob } from './utils.js';

export class CallRecorder {
  constructor() {
    this.isRecording = false;
    this.mediaRecorder = null;
    this.chunks = [];
    this.startedAt = 0;
    this._canvas = null;
    this._ctx = null;
    this._raf = null;
    this._audioCtx = null;
  }

  start({ getStreams, roomId }) {
    if (this.isRecording) return false;
    if (typeof MediaRecorder === 'undefined') {
      throw new Error('Recording is not supported in this browser.');
    }

    this._canvas = document.createElement('canvas');
    this._canvas.width = 1280;
    this._canvas.height = 720;
    this._ctx = this._canvas.getContext('2d');

    const canvasStream = this._canvas.captureStream(24);
    const tracks = [...canvasStream.getVideoTracks()];

    // Mix all audio tracks via Web Audio API
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (AudioCtx) {
      this._audioCtx = new AudioCtx();
      const dest = this._audioCtx.createMediaStreamDestination();
      const items = getStreams();
      items.forEach(({ stream }) => {
        if (!stream) return;
        const audioTracks = stream.getAudioTracks().filter((t) => t.readyState === 'live');
        if (audioTracks.length > 0) {
          try {
            const src = this._audioCtx.createMediaStreamSource(new MediaStream([audioTracks[0]]));
            src.connect(dest);
          } catch {
            // ignore unusable track
          }
        }
      });
      if (dest.stream.getAudioTracks().length > 0) {
        tracks.push(...dest.stream.getAudioTracks());
      }
    }

    const drawLoop = () => {
      if (!this._ctx || !this._canvas) return;
      const ctx = this._ctx;
      const cw = this._canvas.width;
      const ch = this._canvas.height;
      ctx.fillStyle = '#090b10';
      ctx.fillRect(0, 0, cw, ch);

      const tiles = getStreams();
      const n = Math.max(1, tiles.length);
      const cols = Math.ceil(Math.sqrt(n));
      const rows = Math.ceil(n / cols);
      const pad = 12;
      const cellW = (cw - pad * (cols + 1)) / cols;
      const cellH = (ch - pad * (rows + 1)) / rows;

      tiles.forEach((item, idx) => {
        const c = idx % cols;
        const r = Math.floor(idx / cols);
        const x = pad + c * (cellW + pad);
        const y = pad + r * (cellH + pad);

        ctx.save();
        ctx.fillStyle = '#151a24';
        ctx.fillRect(x, y, cellW, cellH);

        const v = item.videoEl;
        if (v && v.readyState >= 2 && !item.videoOff) {
          const vw = v.videoWidth || 640;
          const vh = v.videoHeight || 360;
          const scale = Math.max(cellW / vw, cellH / vh);
          const sw = cellW / scale;
          const sh = cellH / scale;
          const sx = (vw - sw) / 2;
          const sy = (vh - sh) / 2;
          ctx.drawImage(v, sx, sy, sw, sh, x, y, cellW, cellH);
        } else {
          ctx.fillStyle = item.color || '#6366f1';
          ctx.beginPath();
          ctx.arc(x + cellW / 2, y + cellH / 2, Math.min(cellW, cellH) * 0.18, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = '#ffffff';
          ctx.font = 'bold 28px Inter, sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText((item.name || 'G').slice(0, 2).toUpperCase(), x + cellW / 2, y + cellH / 2);
        }

        // Name tag
        ctx.fillStyle = 'rgba(0,0,0,0.6)';
        ctx.fillRect(x + 10, y + cellH - 34, Math.min(cellW - 20, 180), 24);
        ctx.fillStyle = '#fff';
        ctx.font = '600 13px Inter, sans-serif';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(item.name || 'Participant', x + 18, y + cellH - 22);
        ctx.restore();
      });

      this._raf = requestAnimationFrame(drawLoop);
    };
    this._raf = requestAnimationFrame(drawLoop);

    const composite = new MediaStream(tracks);
    const preferredTypes = [
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm'
    ];
    const mimeType = preferredTypes.find((t) => MediaRecorder.isTypeSupported(t)) || '';

    this.chunks = [];
    this.mediaRecorder = new MediaRecorder(composite, mimeType ? { mimeType } : undefined);
    this.mediaRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this.chunks.push(e.data);
    };
    this.mediaRecorder.onstop = () => {
      const blob = new Blob(this.chunks, { type: mimeType || 'video/webm' });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      downloadBlob(`pulsemeet-${roomId}-${stamp}.webm`, blob);
      this._cleanup();
    };

    this.mediaRecorder.start(1000);
    this.isRecording = true;
    this.startedAt = Date.now();
    return true;
  }

  stop() {
    if (!this.isRecording || !this.mediaRecorder) return;
    this.isRecording = false;
    try {
      this.mediaRecorder.stop();
    } catch {
      this._cleanup();
    }
  }

  _cleanup() {
    if (this._raf) {
      cancelAnimationFrame(this._raf);
      this._raf = null;
    }
    if (this._audioCtx) {
      this._audioCtx.close().catch(() => {});
      this._audioCtx = null;
    }
    this._canvas = null;
    this._ctx = null;
    this.mediaRecorder = null;
  }
}
