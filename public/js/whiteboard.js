/**
 * Collaborative Real-Time Whiteboard
 * Uses normalized coordinates (0..1) so strokes render identically across screen sizes.
 */

export class Whiteboard {
  constructor(canvas, socket) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.socket = socket;

    this.tool = 'pen';
    this.color = '#f8fafc';
    this.size = 4;
    this.strokes = [];
    this.activeStroke = null;
    this.isDrawing = false;

    this._bindEvents();
    this.resize();
  }

  _bindEvents() {
    window.addEventListener('resize', () => this.resize());

    this.canvas.addEventListener('pointerdown', (e) => this._onDown(e));
    this.canvas.addEventListener('pointermove', (e) => this._onMove(e));
    window.addEventListener('pointerup', (e) => this._onUp(e));
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = Math.floor(rect.width * dpr);
    this.canvas.height = Math.floor(rect.height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.width = rect.width;
    this.height = rect.height;
    this.redraw();
  }

  setTool(tool) {
    this.tool = tool;
    this.canvas.style.cursor = tool === 'text' ? 'text' : tool === 'eraser' ? 'cell' : 'crosshair';
  }

  setColor(color) {
    this.color = color;
  }

  setSize(size) {
    this.size = Number(size) || 4;
  }

  loadStrokes(strokes) {
    this.strokes = Array.isArray(strokes) ? [...strokes] : [];
    this.redraw();
  }

  addRemoteStroke(stroke) {
    if (!stroke) return;
    this.strokes.push(stroke);
    this._drawStroke(stroke);
  }

  removeStrokeById(id) {
    this.strokes = this.strokes.filter((s) => s.id !== id);
    this.redraw();
  }

  clearLocal() {
    this.strokes = [];
    this.redraw();
  }

  _getNormPoint(e) {
    const rect = this.canvas.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height))
    };
  }

  _onDown(e) {
    if (e.button !== 0) return;
    const pt = this._getNormPoint(e);

    if (this.tool === 'text') {
      const text = window.prompt('Enter text to place on the whiteboard:');
      if (!text || !text.trim()) return;
      const stroke = {
        id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now() + Math.random()),
        tool: 'text',
        color: this.color,
        size: this.size,
        start: pt,
        text: text.trim().slice(0, 200)
      };
      this.strokes.push(stroke);
      this._drawStroke(stroke);
      this.socket.emit('whiteboard:stroke', stroke);
      return;
    }

    this.isDrawing = true;
    this.activeStroke = {
      id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now() + Math.random()),
      tool: this.tool,
      color: this.color,
      size: this.size,
      points: [pt],
      start: pt,
      end: pt
    };
  }

  _onMove(e) {
    if (!this.isDrawing || !this.activeStroke) return;
    const pt = this._getNormPoint(e);
    if (this.tool === 'pen' || this.tool === 'highlighter' || this.tool === 'eraser') {
      this.activeStroke.points.push(pt);
    } else {
      this.activeStroke.end = pt;
    }
    this.redraw();
    this._drawStroke(this.activeStroke);
  }

  _onUp() {
    if (!this.isDrawing || !this.activeStroke) return;
    this.isDrawing = false;
    const completed = this.activeStroke;
    this.activeStroke = null;
    this.strokes.push(completed);
    this.socket.emit('whiteboard:stroke', completed);
  }

  redraw() {
    if (!this.width || !this.height) return;
    this.ctx.clearRect(0, 0, this.width, this.height);
    for (const stroke of this.strokes) {
      this._drawStroke(stroke);
    }
  }

  _drawStroke(s) {
    if (!s || !this.width || !this.height) return;
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;

    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (s.tool === 'eraser') {
      ctx.globalCompositeOperation = 'destination-out';
      ctx.strokeStyle = 'rgba(0,0,0,1)';
      ctx.lineWidth = s.size * 4;
    } else if (s.tool === 'highlighter') {
      ctx.globalAlpha = 0.35;
      ctx.strokeStyle = s.color;
      ctx.lineWidth = s.size * 3.2;
    } else {
      ctx.strokeStyle = s.color;
      ctx.fillStyle = s.color;
      ctx.lineWidth = s.size;
    }

    if (s.tool === 'pen' || s.tool === 'highlighter' || s.tool === 'eraser') {
      const pts = s.points || [];
      if (pts.length === 0) {
        ctx.restore();
        return;
      }
      ctx.beginPath();
      ctx.moveTo(pts[0].x * w, pts[0].y * h);
      if (pts.length === 1) {
        ctx.lineTo(pts[0].x * w + 0.5, pts[0].y * h + 0.5);
      } else {
        for (let i = 1; i < pts.length; i++) {
          ctx.lineTo(pts[i].x * w, pts[i].y * h);
        }
      }
      ctx.stroke();
    } else if (s.tool === 'line' && s.start && s.end) {
      ctx.beginPath();
      ctx.moveTo(s.start.x * w, s.start.y * h);
      ctx.lineTo(s.end.x * w, s.end.y * h);
      ctx.stroke();
    } else if (s.tool === 'rect' && s.start && s.end) {
      ctx.strokeRect(
        s.start.x * w,
        s.start.y * h,
        (s.end.x - s.start.x) * w,
        (s.end.y - s.start.y) * h
      );
    } else if (s.tool === 'circle' && s.start && s.end) {
      const cx = ((s.start.x + s.end.x) / 2) * w;
      const cy = ((s.start.y + s.end.y) / 2) * h;
      const rx = Math.abs((s.end.x - s.start.x) * w) / 2;
      const ry = Math.abs((s.end.y - s.start.y) * h) / 2;
      ctx.beginPath();
      ctx.ellipse(cx, cy, Math.max(1, rx), Math.max(1, ry), 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (s.tool === 'text' && s.start && s.text) {
      const fontSize = Math.max(14, s.size * 4);
      ctx.font = `600 ${fontSize}px Inter, sans-serif`;
      ctx.fillText(s.text, s.start.x * w, s.start.y * h);
    }

    ctx.restore();
  }

  exportPNG() {
    const out = document.createElement('canvas');
    out.width = this.canvas.width;
    out.height = this.canvas.height;
    const octx = out.getContext('2d');
    octx.fillStyle = '#0e131d';
    octx.fillRect(0, 0, out.width, out.height);
    octx.drawImage(this.canvas, 0, 0);
    return out.toDataURL('image/png');
  }
}
