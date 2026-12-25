/* Sends raw mic samples (stamped with the audio clock) and a level reading to the page. */
class Capture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.channel = 'left';
    this.on = false;
    this.buf = new Float32Array(2048);
    this.n = 0;
    this.frame = 0;
    this.peak = 0;
    this.ticks = 0;
    this.port.onmessage = (e) => {
      if (e.data.channel) this.channel = e.data.channel;
      if ('on' in e.data) {
        if (!e.data.on) { this.flush(); this.port.postMessage({ done: true }); }
        this.on = e.data.on;
        this.n = 0;
      }
    };
  }

  flush() {
    if (!this.on || !this.n) return;
    const data = this.buf.slice(0, this.n);
    this.port.postMessage({ frame: this.frame, data }, [data.buffer]);
    this.n = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input.length) return true;
    const L = input[0], R = input[1] || input[0];
    for (let i = 0; i < L.length; i++) {
      const s = this.channel === 'left' ? L[i] : this.channel === 'right' ? R[i] : (L[i] + R[i]) / 2;
      this.peak = Math.max(this.peak, Math.abs(s));
      if (this.on) {
        if (!this.n) this.frame = currentFrame + i;
        this.buf[this.n++] = s;
        if (this.n === this.buf.length) this.flush();
      }
    }
    if (++this.ticks >= 12) {
      this.port.postMessage({ peak: this.peak });
      this.peak = 0;
      this.ticks = 0;
    }
    return true;
  }
}
registerProcessor('capture', Capture);
/* GOGETEM Booth capture */
