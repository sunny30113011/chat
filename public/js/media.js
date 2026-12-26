/**
 * Media & Device Manager:
 * - Camera/mic capture with graceful fallback
 * - Device switching (camera, mic, speaker)
 * - Real-time canvas video effects pipeline (so peers see applied filters/effects!)
 * - Screen sharing with optional system audio
 * - Audio level monitoring for green room visualizer & active speaker detection
 */

export const VIDEO_QUALITY = {
  low: { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 15, max: 20 } },
  hd: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } },
  fhd: { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30, max: 30 } }
};

export const EFFECT_FILTERS = {
  none: 'none',
  'blur-light': 'contrast(1.04) brightness(1.06) saturate(1.05)',
  'blur-strong': 'contrast(1.08) brightness(1.03)',
  warm: 'sepia(0.28) saturate(1.25) brightness(1.04)',
  cool: 'hue-rotate(10deg) saturate(0.92) contrast(1.06) brightness(1.03)',
  bw: 'grayscale(1) contrast(1.12)',
  studio: 'brightness(1.18) contrast(1.08) saturate(1.05)',
  vivid: 'saturate(1.45) contrast(1.14)'
};

export class MediaManager {
  constructor() {
    this.rawStream = null;       // Raw camera + mic stream
    this.screenStream = null;    // Active screen share stream
    this.processedStream = null; // Canvas-filtered video stream when effect !== 'none'
    this.audioMuted = false;
    this.videoOff = false;
    this.currentEffect = 'none';
    this.quality = 'hd';
    this.noiseProcessing = true;
    this.selectedMicId = '';
    this.selectedCamId = '';
    this.selectedSpeakerId = '';

    // Canvas pipeline
    this._fxVideo = null;
    this._fxCanvas = null;
    this._fxCtx = null;
    this._fxRaf = null;
    this._fxBlurCanvas = null;
    this._fxBlurCtx = null;

    // Audio analyzer
    this._audioCtx = null;
    this._analyser = null;
    this._dataArr = null;
    this._meterRaf = null;
    this._sourceNode = null;
    this.hasRealAudio = false;
    this.hasRealVideo = false;
  }

  async listDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) {
      return { mics: [], cams: [], speakers: [] };
    }
    const devices = await navigator.mediaDevices.enumerateDevices();
    return {
      mics: devices.filter((d) => d.kind === 'audioinput'),
      cams: devices.filter((d) => d.kind === 'videoinput'),
      speakers: devices.filter((d) => d.kind === 'audiooutput')
    };
  }

  async acquireMedia({ micId, camId, quality, noiseProcessing } = {}) {
    if (micId !== undefined) this.selectedMicId = micId;
    if (camId !== undefined) this.selectedCamId = camId;
    if (quality) this.quality = quality;
    if (typeof noiseProcessing === 'boolean') this.noiseProcessing = noiseProcessing;

    const warnings = [];
    const audioConstraints = {
      echoCancellation: this.noiseProcessing,
      noiseSuppression: this.noiseProcessing,
      autoGainControl: this.noiseProcessing,
      ...(this.selectedMicId ? { deviceId: { exact: this.selectedMicId } } : {})
    };
    const videoConstraints = {
      ...(VIDEO_QUALITY[this.quality] || VIDEO_QUALITY.hd),
      ...(this.selectedCamId ? { deviceId: { exact: this.selectedCamId } } : {})
    };

    if (!navigator.mediaDevices?.getUserMedia) {
      this.rawStream = new MediaStream();
      this.hasRealAudio = false;
      this.hasRealVideo = false;
      this.videoOff = true;
      this.audioMuted = true;
      return {
        stream: this.rawStream,
        warnings: ['Camera/microphone API unavailable (use HTTPS or localhost). Joined in viewer mode.']
      };
    }

    let nextStream = null;
    try {
      nextStream = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraints,
        video: videoConstraints
      });
    } catch {
      // Try audio-only fallback
      try {
        nextStream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: false });
        warnings.push('No camera detected or camera permission denied — audio-only mode.');
      } catch {
        // Try video-only fallback
        try {
          nextStream = await navigator.mediaDevices.getUserMedia({ audio: false, video: videoConstraints });
          warnings.push('No microphone detected or mic permission denied — video-only mode.');
        } catch {
          nextStream = new MediaStream();
          warnings.push('Camera & microphone unavailable — joined in spectator mode (you can still chat, watch, and collaborate).');
        }
      }
    }

    // Stop previous tracks
    if (this.rawStream) {
      this.rawStream.getTracks().forEach((t) => t.stop());
    }
    this.rawStream = nextStream;

    const audioTracks = nextStream.getAudioTracks();
    const videoTracks = nextStream.getVideoTracks();
    this.hasRealAudio = audioTracks.length > 0;
    this.hasRealVideo = videoTracks.length > 0;

    if (!this.hasRealAudio) this.audioMuted = true;
    if (!this.hasRealVideo) this.videoOff = true;

    audioTracks.forEach((t) => { t.enabled = !this.audioMuted; });
    videoTracks.forEach((t) => { t.enabled = !this.videoOff; });

    // Remember actual device IDs
    if (audioTracks[0]?.getSettings?.().deviceId) {
      this.selectedMicId = audioTracks[0].getSettings().deviceId;
    }
    if (videoTracks[0]?.getSettings?.().deviceId) {
      this.selectedCamId = videoTracks[0].getSettings().deviceId;
    }

    // Rebuild effects pipeline if active
    if (this.currentEffect !== 'none' && this.hasRealVideo) {
      this._startEffectPipeline();
    } else {
      this._stopEffectPipeline();
    }

    this._setupAudioAnalyser(this.rawStream);
    return { stream: this.getLocalDisplayStream(), warnings };
  }

  getOutgoingAudioTrack() {
    if (this.screenStream) {
      const screenAudio = this.screenStream.getAudioTracks()[0];
      if (screenAudio && !this.hasRealAudio) return screenAudio;
    }
    return this.rawStream?.getAudioTracks()[0] || null;
  }

  getOutgoingVideoTrack() {
    if (this.screenStream) {
      const st = this.screenStream.getVideoTracks()[0];
      if (st) return st;
    }
    if (this.processedStream && this.currentEffect !== 'none') {
      const pt = this.processedStream.getVideoTracks()[0];
      if (pt) return pt;
    }
    return this.rawStream?.getVideoTracks()[0] || null;
  }

  getLocalDisplayStream() {
    const tracks = [];
    const vt = this.getOutgoingVideoTrack();
    if (vt) tracks.push(vt);
    const at = this.rawStream?.getAudioTracks()[0];
    if (at) tracks.push(at);
    return new MediaStream(tracks);
  }

  isScreenSharing() {
    return Boolean(this.screenStream && this.screenStream.getVideoTracks().some((t) => t.readyState === 'live'));
  }

  setAudioMuted(muted) {
    this.audioMuted = Boolean(muted);
    this.rawStream?.getAudioTracks().forEach((t) => {
      t.enabled = !this.audioMuted;
    });
    return this.audioMuted;
  }

  setVideoOff(off) {
    this.videoOff = Boolean(off);
    this.rawStream?.getVideoTracks().forEach((t) => {
      t.enabled = !this.videoOff;
    });
    return this.videoOff;
  }

  async setEffect(effectName) {
    this.currentEffect = EFFECT_FILTERS[effectName] ? effectName : 'none';
    if (this.currentEffect === 'none' || !this.hasRealVideo) {
      this._stopEffectPipeline();
    } else {
      await this._startEffectPipeline();
    }
    return this.getOutgoingVideoTrack();
  }

  async _startEffectPipeline() {
    const rawVideoTrack = this.rawStream?.getVideoTracks()[0];
    if (!rawVideoTrack) return;

    this._stopEffectPipeline();

    const video = document.createElement('video');
    video.srcObject = new MediaStream([rawVideoTrack]);
    video.muted = true;
    video.playsInline = true;
    await video.play().catch(() => {});

    const settings = rawVideoTrack.getSettings?.() || {};
    const w = settings.width || 640;
    const h = settings.height || 360;

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');

    const blurCanvas = document.createElement('canvas');
    blurCanvas.width = w;
    blurCanvas.height = h;
    const blurCtx = blurCanvas.getContext('2d');

    this._fxVideo = video;
    this._fxCanvas = canvas;
    this._fxCtx = ctx;
    this._fxBlurCanvas = blurCanvas;
    this._fxBlurCtx = blurCtx;

    const renderFrame = () => {
      if (!this._fxCanvas || !this._fxVideo) return;
      if (video.readyState >= 2) {
        const fx = this.currentEffect;
        const cw = canvas.width;
        const ch = canvas.height;
        ctx.save();
        ctx.filter = EFFECT_FILTERS[fx] || 'none';
        ctx.drawImage(video, 0, 0, cw, ch);
        ctx.restore();

        // Soft Bokeh / Edge-blur portrait simulation
        if (fx === 'blur-light' || fx === 'blur-strong') {
          blurCtx.save();
          blurCtx.filter = fx === 'blur-strong' ? 'blur(14px) brightness(0.86)' : 'blur(8px)';
          blurCtx.drawImage(video, 0, 0, cw, ch);
          blurCtx.restore();

          // Punch soft elliptical center cutout so subject stays sharp
          blurCtx.save();
          blurCtx.globalCompositeOperation = 'destination-out';
          const grad = blurCtx.createRadialGradient(
            cw * 0.5, ch * 0.45, Math.min(cw, ch) * 0.16,
            cw * 0.5, ch * 0.45, Math.max(cw, ch) * (fx === 'blur-strong' ? 0.44 : 0.56)
          );
          grad.addColorStop(0, 'rgba(0,0,0,1)');
          grad.addColorStop(0.65, 'rgba(0,0,0,0.85)');
          grad.addColorStop(1, 'rgba(0,0,0,0)');
          blurCtx.fillStyle = grad;
          blurCtx.fillRect(0, 0, cw, ch);
          blurCtx.restore();

          ctx.drawImage(blurCanvas, 0, 0, cw, ch);

          if (fx === 'blur-strong') {
            const vig = ctx.createRadialGradient(cw / 2, ch / 2, ch * 0.25, cw / 2, ch / 2, cw * 0.72);
            vig.addColorStop(0, 'rgba(0,0,0,0)');
            vig.addColorStop(1, 'rgba(8,10,18,0.45)');
            ctx.fillStyle = vig;
            ctx.fillRect(0, 0, cw, ch);
          }
        }
      }
      this._fxRaf = requestAnimationFrame(renderFrame);
    };

    this._fxRaf = requestAnimationFrame(renderFrame);
    this.processedStream = canvas.captureStream(30);
  }

  _stopEffectPipeline() {
    if (this._fxRaf) {
      cancelAnimationFrame(this._fxRaf);
      this._fxRaf = null;
    }
    if (this.processedStream) {
      this.processedStream.getTracks().forEach((t) => t.stop());
      this.processedStream = null;
    }
    if (this._fxVideo) {
      this._fxVideo.pause();
      this._fxVideo.srcObject = null;
      this._fxVideo = null;
    }
    this._fxCanvas = null;
    this._fxCtx = null;
    this._fxBlurCanvas = null;
    this._fxBlurCtx = null;
  }

  async startScreenShare(onEnded) {
    if (!navigator.mediaDevices?.getDisplayMedia) {
      throw new Error('Screen sharing is not supported in this browser.');
    }
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { cursor: 'always', frameRate: { ideal: 30, max: 30 } },
      audio: true
    });
    this.screenStream = stream;
    const videoTrack = stream.getVideoTracks()[0];
    if (videoTrack) {
      videoTrack.addEventListener('ended', () => {
        if (this.screenStream === stream) {
          this.stopScreenShare();
          if (typeof onEnded === 'function') onEnded();
        }
      });
    }
    return stream;
  }

  stopScreenShare() {
    if (this.screenStream) {
      this.screenStream.getTracks().forEach((t) => t.stop());
      this.screenStream = null;
    }
  }

  _setupAudioAnalyser(stream) {
    try {
      const audioTrack = stream?.getAudioTracks()[0];
      if (!audioTrack) {
        this._analyser = null;
        return;
      }
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!this._audioCtx) this._audioCtx = new AudioCtx();
      if (this._sourceNode) {
        try { this._sourceNode.disconnect(); } catch {}
      }
      this._sourceNode = this._audioCtx.createMediaStreamSource(new MediaStream([audioTrack]));
      this._analyser = this._audioCtx.createAnalyser();
      this._analyser.fftSize = 256;
      this._sourceNode.connect(this._analyser);
      this._dataArr = new Uint8Array(this._analyser.frequencyBinCount);
    } catch {
      this._analyser = null;
    }
  }

  getAudioLevel() {
    if (!this._analyser || !this._dataArr || this.audioMuted) return 0;
    this._analyser.getByteFrequencyData(this._dataArr);
    let sum = 0;
    for (let i = 0; i < this._dataArr.length; i++) sum += this._dataArr[i];
    return Math.min(1, sum / (this._dataArr.length * 90));
  }

  resumeAudioContext() {
    if (this._audioCtx && this._audioCtx.state === 'suspended') {
      this._audioCtx.resume().catch(() => {});
    }
  }

  async applySpeakerDevice(videoEl, deviceId) {
    this.selectedSpeakerId = deviceId;
    if (videoEl && typeof videoEl.setSinkId === 'function' && deviceId) {
      try {
        await videoEl.setSinkId(deviceId);
      } catch {
        // Ignore unsupported speaker sink
      }
    }
  }

  destroy() {
    this._stopEffectPipeline();
    this.stopScreenShare();
    if (this.rawStream) {
      this.rawStream.getTracks().forEach((t) => t.stop());
      this.rawStream = null;
    }
    if (this._audioCtx) {
      this._audioCtx.close().catch(() => {});
      this._audioCtx = null;
    }
  }
}
