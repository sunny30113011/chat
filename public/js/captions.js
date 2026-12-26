/**
 * Live Captions using browser Web Speech API (SpeechRecognition / webkitSpeechRecognition).
 * Broadcasts interim & final transcripts to everyone in the room via Socket.IO.
 */

export class LiveCaptions {
  constructor(socket, onLocalStatus) {
    this.socket = socket;
    this.onLocalStatus = onLocalStatus;
    this.enabled = false;
    this.recognition = null;
    this.supported = Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
    this._currentId = null;
  }

  toggle() {
    if (this.enabled) {
      this.stop();
      return false;
    }
    return this.start();
  }

  start() {
    if (!this.supported) {
      this.onLocalStatus?.('unsupported');
      return false;
    }
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    const rec = new SR();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = navigator.language || 'en-US';

    rec.onresult = (event) => {
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const res = event.results[i];
        const text = res[0]?.transcript?.trim();
        if (!text) continue;
        if (!this._currentId) {
          this._currentId = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        }
        this.socket.emit('caption:send', {
          id: this._currentId,
          text,
          isFinal: res.isFinal
        });
        if (res.isFinal) {
          this._currentId = null;
        }
      }
    };

    rec.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        this.enabled = false;
        this.onLocalStatus?.('denied');
      }
    };

    rec.onend = () => {
      // Auto-restart while captions remain turned on
      if (this.enabled) {
        setTimeout(() => {
          try {
            if (this.enabled) rec.start();
          } catch {}
        }, 300);
      }
    };

    this.recognition = rec;
    this.enabled = true;
    try {
      rec.start();
      this.onLocalStatus?.('started');
      return true;
    } catch {
      this.enabled = false;
      return false;
    }
  }

  stop() {
    this.enabled = false;
    if (this.recognition) {
      try {
        this.recognition.onend = null;
        this.recognition.stop();
      } catch {}
      this.recognition = null;
    }
    this.onLocalStatus?.('stopped');
  }
}
