/* GOGETEM Booth - audio math. Runs in the page, in a Web Worker, and in Node (tests). */
(function (root) {
  'use strict';

  const SCALES = {
    minor: [0, 2, 3, 5, 7, 8, 10],
    major: [0, 2, 4, 5, 7, 9, 11],
    harmonic: [0, 2, 3, 5, 7, 8, 11],
    chromatic: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
  };

  function nearestNote(freq, key, scale) {
    const midi = 69 + 12 * Math.log2(freq / 440);
    const steps = SCALES[scale] || SCALES.chromatic;
    let best = Math.round(midi), dist = Infinity;
    for (let n = Math.floor(midi) - 3; n <= Math.ceil(midi) + 3; n++) {
      if (!steps.includes((((n - key) % 12) + 12) % 12)) continue;
      if (Math.abs(n - midi) < dist) { dist = Math.abs(n - midi); best = n; }
    }
    return 440 * Math.pow(2, (best - 69) / 12);
  }

  /* YIN pitch detector on a decimated copy. Returns one value per hop, 0 = unvoiced. */
  function detectPitch(x, sr, hop) {
    const dec = Math.max(1, Math.round(sr / 11025));
    const dsr = sr / dec;
    const d = new Float32Array(Math.floor(x.length / dec));
    for (let i = 0; i < d.length; i++) {
      let s = 0;
      for (let k = 0; k < dec; k++) s += x[i * dec + k];
      d[i] = s / dec;
    }
    const W = 384, minLag = Math.floor(dsr / 800), maxLag = Math.ceil(dsr / 65);
    const frames = Math.ceil(x.length / hop);
    const out = new Float32Array(frames);
    const cm = new Float32Array(maxLag + 2);
    for (let f = 0; f < frames; f++) {
      let start = Math.floor((f * hop) / dec) - ((W + maxLag) >> 1);
      start = Math.max(0, Math.min(start, d.length - W - maxLag - 1));
      if (start < 0) continue;
      let energy = 0;
      for (let i = 0; i < W; i++) energy += d[start + i] * d[start + i];
      if (energy / W < 1e-5) continue;
      let run = 0;
      cm[0] = 1;
      for (let lag = 1; lag <= maxLag + 1; lag++) {
        let s = 0;
        for (let i = 0; i < W; i++) {
          const v = d[start + i] - d[start + i + lag];
          s += v * v;
        }
        run += s;
        cm[lag] = run > 0 ? (s * lag) / run : 1;
      }
      let lag = 0;
      for (let l = minLag; l <= maxLag; l++) {
        if (cm[l] < 0.15) {
          while (l < maxLag && cm[l + 1] < cm[l]) l++;
          lag = l;
          break;
        }
      }
      if (!lag) continue;
      const a = cm[lag - 1], b = cm[lag], c = cm[lag + 1], den = a - 2 * b + c;
      const shift = den ? (0.5 * (a - c)) / den : 0;
      out[f] = dsr / (lag + shift);
    }
    return out;
  }

  /* Pitch correction with TD-PSOLA. amount: 0 = off, 1 = hard tune. */
  function autotune(x, sr, key, scale, amount, semitones = 0) {
    const y = Float32Array.from(x);
    if ((!amount && !semitones) || x.length < 4096) return y;
    const hop = 256;
    const f0 = detectPitch(x, sr, hop);
    const glide = amount >= 0.99 || !amount ? 1 : 0.08 + 0.6 * amount * amount;
    const transpose = Math.pow(2, semitones / 12);
    const fade = Math.round(sr * 0.005);
    let f = 0;
    while (f < f0.length) {
      if (!f0[f]) { f++; continue; }
      let e = f;
      while (e < f0.length && f0[e]) e++;
      const a = f * hop, b = Math.min(x.length, e * hop);
      if (e - f >= 4) shiftSegment(x, y, sr, f0, hop, a, b, key, scale, amount, glide, fade, transpose);
      f = e;
    }
    return y;
  }

  function shiftSegment(x, y, sr, f0, hop, a, b, key, scale, amount, glide, fade, transpose) {
    const periodAt = (i) => {
      let k = Math.min(f0.length - 1, Math.floor(i / hop));
      while (k > 0 && !f0[k]) k--;
      return f0[k] ? sr / f0[k] : sr / 200;
    };
    const peakNear = (from, to) => {
      let best = from, v = -Infinity;
      for (let i = Math.max(0, from); i < Math.min(x.length, to); i++) {
        if (x[i] > v) { v = x[i]; best = i; }
      }
      return best;
    };
    const marks = [peakNear(a, a + Math.ceil(periodAt(a)))];
    for (;;) {
      const last = marks[marks.length - 1];
      const T = periodAt(last);
      if (last + T >= b) break;
      marks.push(Math.max(last + 1, peakNear(Math.round(last + T * 0.85), Math.round(last + T * 1.15) + 1)));
    }
    const out = new Float32Array(b - a), weight = new Float32Array(b - a);
    let ratio = 1, j = 0;
    for (let t = marks[0]; t < b;) {
      while (j + 1 < marks.length && Math.abs(marks[j + 1] - t) <= Math.abs(marks[j] - t)) j++;
      const T = periodAt(marks[j]);
      const want = Math.pow(nearestNote(sr / T, key, scale) / (sr / T), Math.min(1, amount * 1.25));
      ratio += (want - ratio) * glide;
      const half = Math.round(T), at = Math.round(t);
      for (let i = -half; i < half; i++) {
        const src = marks[j] + i, dst = at + i - a;
        if (src < 0 || src >= x.length || dst < 0 || dst >= out.length) continue;
        const w = 0.5 + 0.5 * Math.cos((Math.PI * i) / half);
        out[dst] += x[src] * w;
        weight[dst] += w;
      }
      t += T / (ratio * transpose);
    }
    for (let i = 0; i < out.length; i++) {
      if (weight[i] < 1e-3) continue;
      const v = out[i] / Math.max(weight[i], 0.5);
      const g = Math.max(0, Math.min(1, i / fade, (out.length - i) / fade));
      y[a + i] = x[a + i] * (1 - g) + v * g;
    }
  }

  /* Punch / overdub on one track: cut [from, to) out of existing clips. */
  function cutRegion(clips, from, to, newId) {
    const kept = [];
    for (const c of clips) {
      const end = c.start + c.dur;
      if (end <= from || c.start >= to) { kept.push(c); continue; }
      if (c.start < from) kept.push({ ...c, dur: from - c.start });
      if (end > to) kept.push({ ...c, id: newId(), start: to, offset: c.offset + (to - c.start), dur: end - to });
    }
    return kept;
  }

  /* RBJ biquad, returns a filtered copy. */
  function biquad(x, sr, type, f, q = 0.707, gainDb = 0) {
    const w = (2 * Math.PI * f) / sr, cos = Math.cos(w), alpha = Math.sin(w) / (2 * q), A = Math.pow(10, gainDb / 40);
    let b0, b1, b2, a0, a1, a2;
    if (type === 'lowpass') { b1 = 1 - cos; b0 = b2 = b1 / 2; a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha; }
    else if (type === 'highpass') { b1 = -(1 + cos); b0 = b2 = (1 + cos) / 2; a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha; }
    else { /* highshelf */
      const k = 2 * Math.sqrt(A) * alpha;
      b0 = A * (A + 1 + (A - 1) * cos + k); b1 = -2 * A * (A - 1 + (A + 1) * cos); b2 = A * (A + 1 + (A - 1) * cos - k);
      a0 = A + 1 - (A - 1) * cos + k; a1 = 2 * (A - 1 - (A + 1) * cos); a2 = A + 1 - (A - 1) * cos - k;
    }
    const y = new Float32Array(x.length);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < x.length; i++) {
      const v = (b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
      x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
    }
    return y;
  }

  const rms = (x, a, b) => { let s = 0; for (let i = a; i < b; i++) s += x[i] * x[i]; return Math.sqrt(s / Math.max(1, b - a)); };
  const db = (v) => 20 * Math.log10(v + 1e-9);
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  /* Noise gate (threshold in dB, null = off) followed by a split-band de-esser (amount 0..1). */
  function cleanup(x, sr, gateDb, deess) {
    const y = Float32Array.from(x);
    if (gateDb !== null && gateDb !== undefined) {
      const thr = Math.pow(10, gateDb / 20), look = Math.round(sr * 0.008), release = Math.exp(-1 / (sr * 0.08));
      let env = 0, g = 0;
      for (let i = 0; i < x.length; i++) {
        env = Math.max(Math.abs(x[Math.min(x.length - 1, i + look)]), env * release);
        const want = env > thr ? 1 : 0.12;
        g += (want - g) * (want > g ? 0.02 : 0.0008);
        y[i] *= g;
      }
    }
    if (deess > 0) {
      const high = biquad(biquad(y, sr, 'highpass', 5500), sr, 'highpass', 5500);
      const thr = rms(y, 0, y.length) * 0.35, release = Math.exp(-1 / (sr * 0.04));
      let env = 0;
      for (let i = 0; i < y.length; i++) {
        env = Math.max(Math.abs(high[i]), env * release);
        if (env > thr) y[i] -= high[i] * deess * (1 - thr / env);
      }
    }
    return y;
  }

  /* Listen to vocal pieces and suggest a starting chain. Returns null if there is no voice. */
  function analyzeVocal(pieces, sr) {
    const size = Math.round(sr * 0.05);
    const bands = [
      (x) => biquad(x, sr, 'lowpass', 250),
      (x) => biquad(biquad(x, sr, 'highpass', 250), sr, 'lowpass', 2000),
      (x) => biquad(biquad(x, sr, 'highpass', 2000), sr, 'lowpass', 5000),
      (x) => biquad(x, sr, 'highpass', 5500)
    ];
    const blocks = [], energy = [0, 0, 0, 0];
    let peak = 0, clipped = 0;
    for (const x of pieces) {
      const split = bands.map((f) => f(x));
      const local = [];
      for (let a = 0; a + size <= x.length; a += size) local.push({ a, level: rms(x, a, a + size) });
      const loud = local.reduce((m, b) => Math.max(m, b.level), 0);
      for (const b of local) {
        blocks.push(b.level);
        if (b.level > loud * 0.18) split.forEach((s, k) => { energy[k] += rms(s, b.a, b.a + size) ** 2; });
      }
      for (let i = 0; i < x.length; i++) { const v = Math.abs(x[i]); if (v > peak) peak = v; if (v > 0.99) clipped++; }
    }
    if (peak < 0.01 || !blocks.length) return null;
    blocks.sort((p, q) => p - q);
    const at = (q) => blocks[Math.floor((blocks.length - 1) * q)];
    const loud = blocks.filter((v) => v > at(0.95) * 0.18);
    const level = db(Math.sqrt(loud.reduce((s, v) => s + v * v, 0) / loud.length));
    const range = db(loud[Math.floor(loud.length * 0.95)]) - db(loud[Math.floor(loud.length * 0.2)]);
    const total = energy.reduce((s, v) => s + v, 0) || 1;
    const share = energy.map((v) => v / total);
    const noise = db(at(0.08));
    return {
      gain: Math.round(clamp(-18 - level, -12, 18)),
      gate: noise < level - 24 ? Math.round(clamp(noise + 8, -70, level - 18)) : null,
      low: share[0] > 0.45 ? -4 : share[0] > 0.3 ? -2 : share[0] < 0.08 ? 2 : 0,
      mid: share[2] < 0.04 ? 4 : share[2] < 0.1 ? 2 : share[2] > 0.3 ? -2 : 0,
      high: share[3] < 0.02 ? 4 : share[3] > 0.15 ? 0 : 2,
      deess: share[3] > 0.15 ? 0.8 : share[3] > 0.05 ? 0.5 : 0.25,
      comp: Math.round(clamp(range / 22, 0.3, 0.8) * 20) / 20,
      clipped: clipped > 20
    };
  }

  /* The two K-weighting filters from ITU-R BS.1770, for any sample rate. */
  function kWeight(x, sr) {
    const run = (input, b0, b1, b2, a1, a2) => {
      const y = new Float32Array(input.length);
      let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
      for (let i = 0; i < input.length; i++) {
        const v = b0 * input[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
        x2 = x1; x1 = input[i]; y2 = y1; y1 = v; y[i] = v;
      }
      return y;
    };
    let K = Math.tan((Math.PI * 1681.974450955533) / sr), Q = 0.7071752369554196;
    const Vh = Math.pow(10, 3.999843853973347 / 20), Vb = Math.pow(Vh, 0.4996667741545416);
    let a0 = 1 + K / Q + K * K;
    const shelved = run(x, (Vh + (Vb * K) / Q + K * K) / a0, (2 * (K * K - Vh)) / a0, (Vh - (Vb * K) / Q + K * K) / a0,
      (2 * (K * K - 1)) / a0, (1 - K / Q + K * K) / a0);
    K = Math.tan((Math.PI * 38.13547087602444) / sr); Q = 0.5003270373238773;
    a0 = 1 + K / Q + K * K;
    return run(shelved, 1, -2, 1, (2 * (K * K - 1)) / a0, (1 - K / Q + K * K) / a0);
  }

  /* Integrated loudness (ITU-R BS.1770 K-weighting and gating) in LUFS. */
  function loudness(channels, sr) {
    const size = Math.round(sr * 0.4), hop = Math.round(sr * 0.1);
    const k = channels.map((c) => kWeight(c, sr));
    const powers = [];
    for (let a = 0; a + size <= channels[0].length; a += hop) {
      let p = 0;
      for (const c of k) p += rms(c, a, a + size) ** 2;
      powers.push(p);
    }
    const lufs = (p) => -0.691 + 10 * Math.log10(p + 1e-12);
    const mean = (l) => l.reduce((s, v) => s + v, 0) / l.length;
    let kept = powers.filter((p) => lufs(p) > -70);
    if (!kept.length) return -70;
    const gate = lufs(mean(kept)) - 10;
    kept = kept.filter((p) => lufs(p) > gate);
    return lufs(mean(kept));
  }

  /* Look-ahead peak limiter, in place. */
  function limit(channels, sr, ceiling) {
    const n = channels[0].length, look = Math.round(sr * 0.003), release = Math.exp(-1 / (sr * 0.09));
    const need = new Float32Array(n).fill(1);
    for (let i = 0; i < n; i++) {
      let p = 0;
      for (const c of channels) p = Math.max(p, Math.abs(c[i]));
      if (p > ceiling) need[i] = ceiling / p;
    }
    // sliding minimum over the look-ahead window
    const queue = new Int32Array(n);
    let head = 0, tail = 0, next = 0, g = 1;
    for (let i = 0; i < n; i++) {
      while (next < n && next <= i + look) {
        while (tail > head && need[queue[tail - 1]] >= need[next]) tail--;
        queue[tail++] = next++;
      }
      while (queue[head] < i) head++;
      const want = need[queue[head]];
      g = want < g ? want : want - (want - g) * release;
      for (const c of channels) c[i] *= g;
    }
  }

  /* Bring a mix to a loudness target without passing -1 dBFS. */
  function master(channels, sr, target) {
    const ceiling = Math.pow(10, -1 / 20);
    for (let pass = 0; pass < 3; pass++) {
      const gain = Math.pow(10, clamp(target - loudness(channels, sr), -24, 18) / 20);
      for (const c of channels) for (let i = 0; i < c.length; i++) c[i] *= gain;
      limit(channels, sr, ceiling);
    }
    return loudness(channels, sr);
  }

  function encodeWav(channels, sr) {
    const n = channels[0].length, ch = channels.length, bytes = 3;
    const size = n * ch * bytes;
    const view = new DataView(new ArrayBuffer(44 + size + (size & 1)));
    const str = (o, s) => { for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); view.setUint32(4, 36 + size + (size & 1), true); str(8, 'WAVE'); str(12, 'fmt ');
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, ch, true);
    view.setUint32(24, sr, true); view.setUint32(28, sr * ch * bytes, true);
    view.setUint16(32, ch * bytes, true); view.setUint16(34, 24, true);
    str(36, 'data'); view.setUint32(40, size, true);
    let o = 44;
    for (let i = 0; i < n; i++) {
      for (let c = 0; c < ch; c++) {
        const s = Math.max(-1, Math.min(1, channels[c][i]));
        const v = Math.round(s * 8388607);
        view.setUint8(o, v & 255); view.setUint8(o + 1, (v >> 8) & 255); view.setUint8(o + 2, (v >> 16) & 255);
        o += 3;
      }
    }
    return view.buffer;
  }

  const api = { SCALES, nearestNote, detectPitch, autotune, cutRegion, encodeWav, cleanup, analyzeVocal, loudness, limit, master };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DSP = api;

  if (typeof WorkerGlobalScope !== 'undefined' && root instanceof WorkerGlobalScope) {
    root.onmessage = (e) => {
      const { job, data, sr, key, scale, amount, semitones } = e.data;
      const out = autotune(data, sr, key, scale, amount, semitones);
      root.postMessage({ job, out }, [out.buffer]);
    };
  }
})(typeof self !== 'undefined' ? self : this);
