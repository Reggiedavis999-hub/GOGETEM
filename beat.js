/* GOGETEM Booth - beat maker: synthesized drums, 808, keys, patterns and arrangement. */
(function (root) {
  'use strict';
  const DRUMS = [['kick', 'Kick'], ['snare', 'Snare'], ['clap', 'Clap'], ['hat', 'Hi-hat'], ['open', 'Open hat'], ['perc', 'Rim']];
  const SOUNDS = ['bell', 'piano', 'pad', 'pluck', 'lead'];
  const NAMES = ['A', 'B', 'C', 'D'];
  const uidEmpty = (bars) => ({
    bars,
    drums: Object.fromEntries(DRUMS.map(([id]) => [id, Array(bars * 16).fill(0)])),
    bass: Array(bars * 16).fill(null),
    keys: Array.from({ length: bars * 16 }, () => [])
  });

  function fresh() {
    const patterns = Object.fromEntries(NAMES.map((n) => [n, uidEmpty(1)]));
    const a = patterns.A;
    [0, 7, 10].forEach((i) => { a.drums.kick[i] = 1; });
    a.drums.clap[4] = 1; a.drums.clap[12] = 1;
    for (let i = 0; i < 16; i += 2) a.drums.hat[i] = 1;
    a.drums.hat[14] = 3;
    a.bass[0] = 0; a.bass[7] = 0; a.bass[10] = 5;
    [[0, 0], [3, 2], [6, 4], [8, 2], [11, 1], [14, 2]].forEach(([s, d]) => a.keys[s].push(d));
    return {
      bpm: 140, swing: 0, key: 0, scale: 'minor', sound: 'bell', octave: 0, edit: 'A',
      order: 'A A A A A A A A', patterns, samples: {},
      levels: { kick: 0.9, snare: 0.7, clap: 0.7, hat: 0.35, open: 0.35, perc: 0.5, bass: 0.8, keys: 0.35 }
    };
  }

  function resize(p, bars) {
    const n = bars * 16, old = p.bars * 16;
    const stretch = (arr, make) => Array.from({ length: n }, (_, i) => {
      const v = arr[i % old];
      return v === undefined ? make() : Array.isArray(v) ? v.slice() : v;
    });
    for (const [id] of DRUMS) p.drums[id] = stretch(p.drums[id], () => 0);
    p.bass = stretch(p.bass, () => null);
    p.keys = stretch(p.keys, () => []);
    p.bars = bars;
  }

  const parseOrder = (text) => text.toUpperCase().split('').filter((c) => NAMES.includes(c)).slice(0, 128);

  /* Scale degree 0..7 to a frequency. */
  function freq(m, degree, baseMidi) {
    const steps = root.DSP.SCALES[m.scale];
    const note = baseMidi + m.key + 12 * Math.floor(degree / steps.length) + steps[degree % steps.length];
    return 440 * Math.pow(2, (note - 69) / 12);
  }

  function noise(c) {
    const b = c.createBuffer(1, c.sampleRate, c.sampleRate), d = b.getChannelData(0);
    let seed = 7;
    for (let i = 0; i < d.length; i++) { seed = (seed * 16807) % 2147483647; d[i] = (seed / 2147483647) * 2 - 1; }
    return b;
  }

  function env(c, out, t, level, decay, attack = 0.001) {
    const g = c.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(level, t + attack);
    g.gain.exponentialRampToValueAtTime(0.001, t + attack + decay);
    g.connect(out);
    return g;
  }

  function osc(c, type, f, t, stop, dest) {
    const o = c.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f, t);
    o.connect(dest);
    o.start(t);
    o.stop(stop);
    return o;
  }

  function hiss(c, white, t, length, type, f, dest) {
    const s = c.createBufferSource(), flt = c.createBiquadFilter();
    s.buffer = white; flt.type = type; flt.frequency.value = f;
    s.connect(flt).connect(dest);
    s.start(t);
    s.stop(t + length);
  }

  function drum(c, white, out, id, t, level) {
    if (id === 'kick') {
      const o = osc(c, 'sine', 160, t, t + 0.4, env(c, out, t, level, 0.35));
      o.frequency.exponentialRampToValueAtTime(45, t + 0.12);
    } else if (id === 'snare') {
      hiss(c, white, t, 0.25, 'highpass', 1500, env(c, out, t, level * 0.8, 0.18));
      osc(c, 'triangle', 190, t, t + 0.15, env(c, out, t, level * 0.6, 0.1));
    } else if (id === 'clap') {
      [0, 0.012, 0.024].forEach((d, i) => hiss(c, white, t + d, 0.25, 'bandpass', 1400, env(c, out, t + d, level * 1.3, i === 2 ? 0.18 : 0.01)));
    } else if (id === 'hat') {
      hiss(c, white, t, 0.08, 'highpass', 8000, env(c, out, t, level, 0.045));
    } else if (id === 'open') {
      hiss(c, white, t, 0.45, 'highpass', 7000, env(c, out, t, level, 0.35));
    } else {
      osc(c, 'square', 820, t, t + 0.06, env(c, out, t, level * 0.5, 0.035));
    }
  }

  function bass(c, out, t, f, length, level) {
    const shaper = c.createWaveShaper();
    const curve = new Float32Array(1024);
    for (let i = 0; i < 1024; i++) curve[i] = Math.tanh((i / 511.5 - 1) * 2.5);
    shaper.curve = curve;
    const g = c.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(level * 0.8, t + 0.005);
    g.gain.setTargetAtTime(level * 0.45, t + 0.05, 0.35);
    g.gain.setTargetAtTime(0, t + length - 0.02, 0.012);
    shaper.connect(g).connect(out);
    const o = osc(c, 'sine', f * 2.2, t, t + length + 0.08, shaper);
    o.frequency.exponentialRampToValueAtTime(f, t + 0.04);
  }

  function key(c, out, sound, t, f, length, level) {
    if (sound === 'bell') {
      osc(c, 'sine', f, t, t + 1.4, env(c, out, t, level, 1.3));
      osc(c, 'sine', f * 2.76, t, t + 0.6, env(c, out, t, level * 0.3, 0.45));
    } else if (sound === 'piano') {
      osc(c, 'triangle', f, t, t + 1.1, env(c, out, t, level, 1));
      osc(c, 'sine', f * 2, t, t + 0.5, env(c, out, t, level * 0.35, 0.4));
    } else {
      const flt = c.createBiquadFilter();
      flt.type = 'lowpass';
      const pad = sound === 'pad', pluck = sound === 'pluck';
      const dur = pad ? length + 0.9 : pluck ? 0.35 : length + 0.15;
      flt.frequency.setValueAtTime(pad ? 1200 : 4000, t);
      if (pluck) flt.frequency.exponentialRampToValueAtTime(500, t + 0.25);
      flt.connect(env(c, out, t, level * (pad ? 0.5 : 0.45), dur, pad ? 0.2 : 0.005));
      const stop = t + dur + 0.3;
      osc(c, sound === 'lead' ? 'square' : 'sawtooth', f, t, stop, flt);
      osc(c, 'sawtooth', f * 1.006, t, stop, flt);
    }
  }

  /* Render a list of patterns to one stereo AudioBuffer. samples: Map id -> {data, sr} */
  async function render(m, order, samples, tail) {
    const sr = 48000, step = 60 / m.bpm / 4;
    const steps = order.reduce((n, name) => n + m.patterns[name].bars * 16, 0);
    const c = new OfflineAudioContext(2, Math.ceil((steps * step + tail) * sr), sr);
    const out = c.createDynamicsCompressor();
    out.threshold.value = -6; out.ratio.value = 8; out.attack.value = 0.003; out.release.value = 0.1;
    out.connect(c.destination);
    const white = noise(c);
    const custom = {};
    for (const [id, ref] of Object.entries(m.samples)) {
      const s = samples.get(ref.buf);
      if (!s) continue;
      custom[id] = c.createBuffer(1, s.data.length, s.sr);
      custom[id].getChannelData(0).set(s.data);
    }
    const events = [];
    let at = 0;
    for (const name of order) {
      const p = m.patterns[name];
      for (let i = 0; i < p.bars * 16; i++, at++) events.push({ p, i, t: at * step + (i % 2 ? step * m.swing * 0.5 : 0) });
    }
    events.forEach(({ p, i, t }, n) => {
      for (const [id] of DRUMS) {
        const v = p.drums[id][i];
        for (let r = 0; r < v; r++) {
          const when = t + (r * step) / v;
          if (custom[id]) {
            const s = c.createBufferSource(), g = c.createGain();
            s.buffer = custom[id]; g.gain.value = m.levels[id];
            s.connect(g).connect(out);
            s.start(when);
          } else drum(c, white, out, id, when, m.levels[id]);
        }
      }
      if (p.bass[i] !== null) {
        let len = 1;
        while (len < 12 && n + len < events.length && events[n + len].p.bass[events[n + len].i] === null) len++;
        bass(c, out, t, freq(m, p.bass[i], 24), len * step, m.levels.bass);
      }
      for (const d of p.keys[i]) key(c, out, m.sound, t, freq(m, d, 60 + 12 * m.octave), step * 2, m.levels.keys);
    });
    return c.startRendering();
  }

  root.BEAT = { DRUMS, SOUNDS, NAMES, fresh, resize, parseOrder, render };
})(typeof self !== 'undefined' ? self : this);
