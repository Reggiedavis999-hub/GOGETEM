/* GOGETEM Booth - recorder, mixer, storage and export. */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const uid = () => Math.random().toString(36).slice(2, 10);
  const KEYS = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

  const newTrack = (name) => ({
    id: uid(), name, vol: 0.9, pan: 0, mute: false, solo: false, clips: [], takes: [],
    fx: { lowcut: true, low: 0, mid: 1, high: 2, comp: 0.4, reverb: 0.12, delay: 0, tune: 0, key: 0, scale: 'minor', pitch: 0, drive: 0, phone: false, chorus: 0, doubler: 0, gain: 0, gate: null, deess: 0 }
  });
  const freshProject = () => {
    const lead = newTrack('Lead');
    return { name: 'Untitled', machine: window.BEAT.fresh(), beatSource: '', beatName: '', beatVol: 0.8, latency: 0, preroll: 3, armed: lead.id, tracks: [lead] };
  };

  let project = freshProject();
  const buffers = new Map();      // id -> { data: Float32Array, sr }
  const tuned = new Map();        // "id|key|scale|amount" -> Float32Array
  const cleaned = new Map();      // gated and de-essed copies
  let beatBlob = null, beat = null;
  let busyMic = false;
  let ctx = null, stream = null, micNode = null, capture = null, monitorGain = null;
  let playing = null;             // { t0, from, sources, graphs }
  let take = null;                // recording in progress
  let restored = null;
  let playhead = 0, punchIn = null, punchOut = null, busy = false;
  const undoStack = [];

  const say = (msg, isError) => {
    $('status').textContent = msg;
    $('status').classList.toggle('error', !!isError);
    $('status').classList.remove('faded');
    clearTimeout(say.timer);
    // ordinary messages get out of the way; problems stay put
    if (!isError) say.timer = setTimeout(() => $('status').classList.add('faded'), 6000);
  };
  const fmt = (s) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;

  /* ---------- audio engine ---------- */
  async function audio() {
    if (!ctx) {
      ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
    }
    // iPhone: 'playback' uses the loud speaker and ignores the silent switch
    session(stream ? 'play-and-record' : 'playback');
    if (ctx.state !== 'running') {
      // some phones never settle resume(); do not let that freeze the buttons
      await Promise.race([ctx.resume(), new Promise((r) => setTimeout(r, 1500))]);
      if (ctx.state !== 'running') throw new Error('the phone blocked audio. Tap Play again');
    }
    return ctx;
  }

  function session(type) {
    try { if (navigator.audioSession) navigator.audioSession.type = type; } catch (err) { /* not supported */ }
  }

  async function connectMic(raw) {
    if (!window.isSecureContext || !navigator.mediaDevices) {
      say('The mic needs a secure address (https:// or localhost). Opening the file directly will not work.', true);
      return false;
    }
    try {
      await audio();
      session('play-and-record');
      if (stream) stream.getTracks().forEach((t) => t.stop());
      const id = $('device').value;
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: id ? { exact: id } : undefined,
          echoCancellation: !!project.noPhones && raw !== true,
          noiseSuppression: !!project.noPhones && raw !== true, autoGainControl: false,
          channelCount: { ideal: 2 }
        }
      });
      if (!capture) {
        await ctx.audioWorklet.addModule('capture-worklet.js');
        capture = new AudioWorkletNode(ctx, 'capture', { numberOfOutputs: 1 });
        capture.port.onmessage = onCapture;
        const sink = ctx.createGain();
        sink.gain.value = 0;
        capture.connect(sink).connect(ctx.destination);
        monitorGain = ctx.createGain();
        monitorGain.connect(ctx.destination);
      }
      if (micNode) micNode.disconnect();
      micNode = ctx.createMediaStreamSource(stream);
      micNode.connect(capture);
      micNode.connect(monitorGain);
      setMonitor();
      capture.port.postMessage({ channel: $('channel').value });
      let mics = await listMics(stream.getAudioTracks()[0].getSettings().deviceId || id);
      // iPhone: stay on the phone's own mic, earbuds or not, so takes always sound the same
      const own = !id && !busyMic && mics.find((d) => /iphone|ipad/i.test(d.label));
      if (own && own.deviceId !== stream.getAudioTracks()[0].getSettings().deviceId) {
        $('device').value = own.deviceId;
        busyMic = true;
        const ok = await connectMic(raw);
        busyMic = false;
        return ok;
      }
      route = mics.map((d) => d.label).sort().join('|') || 'default';
      applySync();
      say(`Mic connected: ${stream.getAudioTracks()[0].label || 'default input'}. Talk and watch the level bar.`);
      return true;
    } catch (err) {
      stream = null;
      say(`Mic did not connect (${err.name}). Allow microphone access for this site and check the cable.`, true);
      return false;
    }
  }

  async function listMics(selected) {
    const mics = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
    $('device').replaceChildren(...mics.map((d, i) => new Option(d.label || `Mic ${i + 1}`, d.deviceId)));
    if (mics.some((d) => d.deviceId === selected)) $('device').value = selected;
    return mics;
  }

  /* A mic was plugged in or pulled out. */
  async function micsChanged() {
    if (!stream) return;
    if (take) { say('Your mic setup changed during a take. Stop, then check the Mic menu.', true); return; }
    if (/iphone|ipad/i.test($('device').selectedOptions[0]?.text || '')) { $('device').value = ''; await connectMic(); return; }
    const before = $('device').value;
    const mics = await listMics(before);
    const lost = !mics.some((d) => d.deviceId === before) || stream.getAudioTracks()[0].readyState === 'ended';
    if (lost) { $('device').value = ''; await connectMic(); }
    else say('Mic list updated. Pick the one you want under Mic.');
  }

  function setMonitor() {
    if (!monitorGain) return;
    const on = $('monitor').checked;
    // left/right pick is applied to recording; monitoring passes the interface signal through
    monitorGain.gain.value = on ? 1 : 0;
  }

  function onCapture(e) {
    const m = e.data;
    if ('peak' in m) $('meter').value = $('setupMeter').value = $('inMeter').value = Math.min(1, m.peak);
    else if (m.done) { if (take && take.onDone) take.onDone(); }
    else if (take) take.chunks.push(m);
  }

  function impulse(c) {
    const len = Math.round(c.sampleRate * 1.6);
    const ir = c.createBuffer(2, len, c.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const d = ir.getChannelData(ch);
      let seed = 12345 + ch * 999;
      for (let i = 0; i < len; i++) {
        seed = (seed * 16807) % 2147483647;
        d[i] = ((seed / 2147483647) * 2 - 1) * Math.pow(1 - i / len, 3);
      }
    }
    return ir;
  }

  function buildMaster(c) {
    const input = c.createGain();
    const limiter = c.createDynamicsCompressor();
    limiter.threshold.value = -2; limiter.knee.value = 0; limiter.ratio.value = 20;
    limiter.attack.value = 0.002; limiter.release.value = 0.12;
    input.connect(limiter).connect(c.destination);
    const verb = c.createConvolver();
    verb.buffer = impulse(c);
    verb.connect(input);
    const delay = c.createDelay(1), fb = c.createGain(), echoOut = c.createGain();
    delay.delayTime.value = Math.min(1, 45 / project.machine.bpm); // dotted eighth at beat tempo fb.gain.value = 0.32; echoOut.gain.value = 0.8;
    delay.connect(fb).connect(delay);
    delay.connect(echoOut).connect(input);
    return { input, verb, delay, out: limiter };
  }

  function buildChain(c, master) {
    const f = (type, freq) => { const n = c.createBiquadFilter(); n.type = type; n.frequency.value = freq; return n; };
    const g = {
      trim: c.createGain(), hp: f('highpass', 90), low: f('lowshelf', 200), mid: f('peaking', 3000), high: f('highshelf', 9000),
      comp: c.createDynamicsCompressor(), vol: c.createGain(), pan: c.createStereoPanner(),
      rev: c.createGain(), echo: c.createGain()
    };
    g.mid.Q.value = 0.9;
    g.comp.attack.value = 0.005; g.comp.release.value = 0.15; g.comp.knee.value = 8;
    g.trim.connect(g.hp);
    g.drive = c.createWaveShaper();
    g.drive.oversample = '2x';
    g.phoneHp = f('highpass', 10); g.phoneLp = f('lowpass', 20000);
    g.hp.connect(g.phoneHp).connect(g.phoneLp).connect(g.low).connect(g.mid).connect(g.high).connect(g.comp).connect(g.drive).connect(g.vol).connect(g.pan).connect(master.input);
    // chorus: one slowly moving copy. doubler: two short copies, hard left and right.
    g.chorus = c.createGain(); g.double = c.createGain();
    const wobble = c.createDelay(0.1), lfo = c.createOscillator(), depth = c.createGain();
    wobble.delayTime.value = 0.018; lfo.frequency.value = 1.1; depth.gain.value = 0.004;
    lfo.connect(depth).connect(wobble.delayTime);
    lfo.start();
    g.pan.connect(g.chorus).connect(wobble).connect(master.input);
    g.pan.connect(g.double);
    for (const [time, side] of [[0.017, -0.9], [0.029, 0.9]]) {
      const d = c.createDelay(0.1), p = c.createStereoPanner();
      d.delayTime.value = time; p.pan.value = side;
      g.double.connect(d).connect(p).connect(master.input);
    }
    g.pan.connect(g.rev).connect(master.verb);
    g.pan.connect(g.echo).connect(master.delay);
    return g;
  }

  const audible = (t) => !t.mute && (t.solo || !project.tracks.some((x) => x.solo));

  function applyMix(g, t) {
    g.trim.gain.value = Math.pow(10, t.fx.gain / 20);
    g.hp.frequency.value = t.fx.lowcut ? 90 : 10;
    g.low.gain.value = t.fx.low;
    g.mid.gain.value = t.fx.mid;
    g.high.gain.value = t.fx.high;
    g.comp.threshold.value = -36 * t.fx.comp;
    g.comp.ratio.value = 1 + 5 * t.fx.comp;
    g.vol.gain.value = audible(t) ? t.vol : 0;
    g.pan.pan.value = t.pan;
    g.rev.gain.value = t.fx.reverb;
    g.echo.gain.value = t.fx.delay;
    g.chorus.gain.value = t.fx.chorus;
    g.double.gain.value = t.fx.doubler;
    g.phoneHp.frequency.value = t.fx.phone ? 500 : 10;
    g.phoneLp.frequency.value = t.fx.phone ? 3000 : 20000;
    if (g.driveAmount !== t.fx.drive) {
      g.driveAmount = t.fx.drive;
      const k = 1 + t.fx.drive * 12, curve = new Float32Array(1024);
      for (let i = 0; i < 1024; i++) curve[i] = Math.tanh((i / 511.5 - 1) * k) / Math.tanh(k);
      g.drive.curve = t.fx.drive ? curve : null;
    }
  }

  function refreshLive() {
    if (!playing) return;
    for (const t of project.tracks) {
      const g = playing.graphs.get(t.id);
      if (g) applyMix(g, t);
    }
    if (playing.beatGain) playing.beatGain.gain.value = beatLevel();
  }

  /* ---------- pitch correction ---------- */
  let worker = null, jobId = 0;
  const jobs = new Map();
  const tuneKey = (id, fx) => `${id}|${fx.key}|${fx.scale}|${fx.tune}|${fx.pitch}`;
  const needsPitch = (fx) => fx.tune || fx.pitch;

  function tuneBuffer(data, sr, fx) {
    if (!worker) {
      worker = new Worker('dsp.js');
      worker.onmessage = (e) => { jobs.get(e.data.job)(e.data.out); jobs.delete(e.data.job); };
    }
    return new Promise((resolve) => {
      const job = ++jobId;
      jobs.set(job, resolve);
      worker.postMessage({ job, data, sr, key: fx.key, scale: fx.scale, amount: fx.tune, semitones: fx.pitch });
    });
  }

  async function prepareTuning() {
    for (const t of project.tracks) {
      if (!needsPitch(t.fx)) continue;
      for (const c of t.clips) {
        const k = tuneKey(c.buf, t.fx);
        if (tuned.has(k)) continue;
        say(`Tuning ${t.name}…`);
        const b = buffers.get(c.buf);
        tuned.set(k, await tuneBuffer(b.data, b.sr, t.fx));
        say('Pitch correction ready.');
      }
    }
  }

  /* Flatten a track's clips into one mono buffer. */
  function renderTrack(c, t) {
    if (!t.clips.length) return null;
    const sr = c.sampleRate;
    const end = Math.max(...t.clips.map((k) => k.start + k.dur));
    const buf = c.createBuffer(1, Math.ceil(end * sr) + 1, sr);
    const out = buf.getChannelData(0);
    for (const clip of t.clips) {
      const b = buffers.get(clip.buf);
      let src = (needsPitch(t.fx) && tuned.get(tuneKey(clip.buf, t.fx))) || b.data;
      if (t.fx.gate !== null || t.fx.deess) {
        const k = `${tuneKey(clip.buf, t.fx)}|${t.fx.gate}|${t.fx.deess}`;
        if (!cleaned.has(k)) cleaned.set(k, DSP.cleanup(src, b.sr, t.fx.gate, t.fx.deess));
        src = cleaned.get(k);
      }
      const at = Math.round(clip.start * sr), n = Math.round(clip.dur * sr), fade = Math.round(sr * 0.006);
      for (let i = 0; i < n && at + i < out.length; i++) {
        const p = (clip.offset + i / sr) * b.sr, j = Math.floor(p);
        if (j >= src.length - 1) break;
        const g = Math.min(1, i / fade, (n - i) / fade);
        out[at + i] += (src[j] + (src[j + 1] - src[j]) * (p - j)) * g;
      }
    }
    return buf;
  }

  /* Keep a phone from sleeping in the middle of a take. */
  let wakeLock = null;
  async function stayAwake(on) {
    try {
      if (on && navigator.wakeLock) wakeLock = await navigator.wakeLock.request('screen');
      else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
    } catch (err) { wakeLock = null; /* low-power mode can refuse; recording still works */ }
  }

  /* ---------- transport ---------- */
  function songLength() {
    let len = beat ? beat.duration : 0;
    for (const t of project.tracks) for (const c of t.clips) len = Math.max(len, c.start + c.dur);
    return len;
  }

  // without headphones the beat plays quieter while you record, so less of it reaches the mic
  const beatLevel = () => project.beatVol * (take && project.noPhones ? 0.45 : 1);

  function startSources(from) {
    const master = buildMaster(ctx);
    analyser = ctx.createAnalyser();
    master.out.connect(analyser);
    const t0 = ctx.currentTime + 0.12;
    const state = { t0, from, master, sources: [], voices: new Map(), graphs: new Map(), beatGain: null };
    const launch = (buffer, dest) => {
      if (from >= buffer.duration) return;
      const s = ctx.createBufferSource();
      s.buffer = buffer;
      s.connect(dest);
      s.start(t0, from);
      state.sources.push(s);
      return s;
    };
    if (beat) {
      state.beatGain = ctx.createGain();
      state.beatGain.gain.value = beatLevel();
      state.beatGain.connect(master.input);
      launch(beat, state.beatGain);
    }
    for (const t of project.tracks) {
      const g = buildChain(ctx, master);
      applyMix(g, t);
      state.graphs.set(t.id, g);
      const gate = ctx.createGain();
      gate.connect(g.trim);
      g.gate = gate;
      const buf = renderTrack(ctx, t);
      if (buf) state.voices.set(t.id, launch(buf, gate));
    }
    return state;
  }

  function halt() {
    if (!playing) return;
    playing.sources.forEach((s) => { try { s.stop(); } catch (e) { /* already ended */ } });
    playing.master.input.disconnect();
    playing.master.verb.disconnect();
    playing.master.delay.disconnect();
    playing = null;
  }

  /* Re-lay the vocals against the running beat, without stopping anything else. */
  function retrack() {
    if (!playing || take) return;
    for (const t of project.tracks) {
      const g = playing.graphs.get(t.id);
      if (!g) continue;
      const buf = renderTrack(ctx, t);
      const when = Math.max(ctx.currentTime + 0.05, playing.t0), from = playing.from + (when - playing.t0);
      const old = playing.voices.get(t.id);
      if (old) { try { old.stop(when); } catch (e) { /* already ended */ } }
      playing.voices.delete(t.id);
      if (!buf || from >= buf.duration) continue;
      const s = ctx.createBufferSource();
      s.buffer = buf;
      s.connect(g.gate);
      s.start(when, Math.max(0, from));
      playing.sources.push(s);
      playing.voices.set(t.id, s);
    }
  }

  const position = () => (playing ? playing.from + Math.max(0, ctx.currentTime - playing.t0) : playhead);

  async function play() {
    if (busy || take) return;
    busy = true;
    try {
      await audio();
      halt();
      await refreshBeat();
      await prepareTuning();
      if (playhead >= songLength() - 0.05) playhead = 0;
      if (songLength() === 0) { say('Nothing to play yet. Load a beat or record.'); return; }
      playing = startSources(playhead);
      say('Playing.');
    } catch (err) {
      say(`Could not play: ${err.message}`, true);
    } finally { busy = false; }
  }

  async function record() {
    if (busy || take) return;
    setLoop(null);
    busy = true;
    try {
      if (!stream && !(await connectMic())) return;
      await audio();
      const track = project.tracks.find((t) => t.id === project.armed);
      if (!track) { say('Arm a track first.', true); return; }
      if (playing) playhead = position();
      halt();
      await refreshBeat();
      await prepareTuning();
      const punch = punchIn !== null && punchOut !== null;
      const recFrom = punch ? punchIn : playhead;
      const from = punch ? Math.max(0, punchIn - project.preroll) : playhead;
      take = { track: track.id, chunks: [], recFrom, recTo: punch ? punchOut : null, stopping: false };
      capture.port.postMessage({ channel: $('channel').value });
      capture.port.postMessage({ on: true });
      playing = startSources(from);
      take.t0 = playing.t0;
      take.from = from;
      const gate = playing.graphs.get(track.id).gate.gain;
      gate.setValueAtTime(1, ctx.currentTime);
      gate.setValueAtTime(0, playing.t0 + (recFrom - from));
      if (punch) gate.setValueAtTime(1, playing.t0 + (punchOut - from));
      document.body.classList.add('recording');
      stayAwake(true);
      say(punch ? `Punching ${track.name}: ${fmt(punchIn)} to ${fmt(punchOut)}.` : `Recording ${track.name}. Press Stop when done.`);
    } catch (err) {
      take = null;
      if (capture) capture.port.postMessage({ on: false });
      halt();
      document.body.classList.remove('recording');
      say(`Could not record: ${err.message}`, true);
    } finally { busy = false; }
  }

  async function stop() {
    if (!take) {
      setLoop(null);
      if (playing) playhead = position();
      halt();
      return;
    }
    if (take.stopping) return;
    take.stopping = true;
    const stoppedAt = position();
    const lat = project.latency / 1000;
    // keep the mic open a moment so the delayed end of the line is not lost
    await new Promise((r) => setTimeout(r, project.latency + 60));
    await new Promise((r) => { take.onDone = r; capture.port.postMessage({ on: false }); });
    halt();
    document.body.classList.remove('recording');
    stayAwake(false);
    finishTake(take, take.recTo === null ? stoppedAt : Math.min(stoppedAt, take.recTo), lat);
    take = null;
    render();
    save();
  }

  function finishTake(tk, endAt, lat) {
    const sr = ctx.sampleRate;
    const length = Math.round((endAt - tk.recFrom) * sr);
    if (length < sr * 0.1 || !tk.chunks.length) {
      playhead = tk.recFrom;
      say('Take was too short, nothing saved.');
      return;
    }
    const data = new Float32Array(length);
    for (const chunk of tk.chunks) {
      const at = Math.round((chunk.frame / sr - tk.t0 + tk.from - lat - tk.recFrom) * sr);
      for (let i = 0; i < chunk.data.length; i++) {
        const k = at + i;
        if (k >= 0 && k < length) data[k] = chunk.data[i];
      }
    }
    const track = project.tracks.find((t) => t.id === tk.track);
    const id = uid(), dur = length / sr;
    buffers.set(id, { data, sr });
    pushUndo();
    track.clips = DSP.cutRegion(track.clips, tk.recFrom, tk.recFrom + dur, uid);
    const clipId = uid();
    track.clips.push({ id: clipId, buf: id, start: tk.recFrom, offset: 0, dur, lat: Math.round(lat * 1000) });
    picked = clipId; selected = track.id;
    track.takes.push({ id: uid(), buf: id, start: tk.recFrom, dur });
    playhead = tk.recFrom;
    let peak = 0;
    for (let i = 0; i < data.length; i++) peak = Math.max(peak, Math.abs(data[i]));
    if (peak < 0.005) say('Take saved but it is silent. Check the Channel setting and the interface gain.', true);
    else if (peak > 0.99) say('Take saved but it clipped. Turn the interface gain down and redo it.', true);
    else if (readSync()[route] === undefined) say('Take saved. If your voice sounds late, tap "Sync my voice" and record again.');
    else say(`Take ${track.takes.length} saved on ${track.name}.`);
  }

  /* ---------- voice sync ----------
     How late a take lands depends on the speaker or headphones in use, so it is measured, saved
     on this device (not in the song), and put back for every new song. */
  const SYNC = 'yo-voice-sync';
  let route = 'default';
  const readSync = () => { try { return JSON.parse(localStorage.getItem(SYNC)) || {}; } catch (err) { return {}; } };
  function keepSync(ms) {
    const all = readSync();
    all[route] = all.last = ms;
    try { localStorage.setItem(SYNC, JSON.stringify(all)); } catch (err) { /* private mode */ }
  }
  function applySync() {
    const all = readSync(), ms = all[route] ?? all.last;
    if (ms !== undefined) { project.latency = ms; $('latency').value = ms; }
    showSync();
  }
  function showSync() {
    const all = readSync(), ms = all[route] ?? (route === 'default' ? all.last : undefined), here = ms !== undefined;
    for (const id of ['syncBtn', 'setupSync']) {
      $(id).textContent = here ? `✓ Voice synced (${ms} ms) · tap to redo` : '🎯 Sync my voice (stops the delay)';
      $(id).classList.toggle('gold', !here);
    }
  }

  /* Eight clicks; you clap on each. Through a speaker the mic hears the clicks by itself. */
  async function calibrate() {
    if (busy || take) return;
    halt();
    busy = true;
    try {
      // echo cancelling would erase the clicks and claps, so measure with it off
      if ((!stream || project.noPhones) && !(await connectMic(true))) return;
      await audio();
      say('Get ready: CLAP on every click you hear. 8 clicks.');
      const sr = ctx.sampleRate, gap = 0.8;
      const click = ctx.createBuffer(1, Math.round(sr * 0.012), sr);
      click.getChannelData(0).forEach((_, i, d) => { d[i] = Math.sin((2 * Math.PI * 1500 * i) / sr) * 0.9; });
      take = { chunks: [] };
      capture.port.postMessage({ on: true });
      const t0 = ctx.currentTime + 1.5;
      for (let n = 0; n < 8; n++) {
        const s = ctx.createBufferSource();
        s.buffer = click;
        s.connect(ctx.destination);
        s.start(t0 + n * gap);
      }
      await new Promise((r) => setTimeout(r, (1.5 + 8 * gap + 0.3) * 1000));
      await new Promise((r) => { take.onDone = r; capture.port.postMessage({ on: false }); });
      const hits = [];
      for (let n = 2; n < 8; n++) {   // the first two are for finding the rhythm
        const a = Math.round((t0 + n * gap) * sr), win = new Float32Array(Math.round(sr * 0.65));
        for (const c of take.chunks) {
          c.data.forEach((v, i) => { const k = c.frame + i - a; if (k >= 0 && k < win.length) win[k] = Math.abs(v); });
        }
        const peak = win.reduce((m, v) => Math.max(m, v), 0);
        if (peak < 0.03) continue;
        hits.push((win.findIndex((v) => v > peak * 0.4) / sr) * 1000);
      }
      take = null;
      hits.sort((x, y) => x - y);
      const mid = hits.slice(1, -1);   // drop the earliest and latest clap
      if (hits.length < 5 || mid[mid.length - 1] - mid[0] > 90) {
        say('Could not get a clean read. Somewhere quiet, turn it up, clap sharp on each click, and try again.', true);
        return;
      }
      project.latency = Math.max(0, Math.min(600, Math.round(mid[Math.floor(mid.length / 2)])));
      $('latency').value = project.latency;
      keepSync(project.latency);
      showSync();
      say(`Voice synced: ${project.latency} ms. New takes will land on the beat.`);
      save();
    } finally {
      take = null;
      busy = false;
      if (project.noPhones && stream) await connectMic();
    }
  }

  /* ---------- drawing ---------- */
  const RULER = 30, LANE = 128;
  let pps = 18, selected = null, analyser = null;

  let zoom = 1, pinch = null, loopRange = null;
  let picked = null, drag = null;   // picked = id of the selected vocal clip
  const span = () => (drag && drag.span) || Math.max(songLength() + 10, 30);
  const lanesLeft = () => $('lanes').getBoundingClientRect().left;   // screen x of time 0
  const fitPps = () => { const total = span(); return Math.max($('scroller').clientWidth / total, Math.min(18, 3600 / total)); };

  /* anchorX: the screen position that should stay put while zooming (default: the cursor or the middle) */
  function setZoom(next, anchorX, anchorTime) {
    const wrap = $('scroller');
    if (!wrap.clientWidth) return;
    const view = wrap.getBoundingClientRect();
    if (anchorX === undefined) {
      const at = (playing ? position() : playhead) * pps - wrap.scrollLeft;
      anchorX = view.left + (at >= 0 && at <= wrap.clientWidth ? at : wrap.clientWidth / 2);
    }
    const t = anchorTime ?? (anchorX - lanesLeft()) / pps;
    zoom = Math.max(1, Math.min(400 / fitPps(), next));
    drawAll();
    wrap.scrollLeft = t * pps - (anchorX - view.left);
    drawAll();
  }

  function setLoop(range) {
    loopRange = range;
    $('loopClip').setAttribute('aria-pressed', String(!!range));
    $('loopClip').textContent = range ? '🔁 Looping this part · tap to stop' : '🔁 Loop this part while I move it';
  }

  function findClip(id) {
    for (const t of project.tracks) {
      const c = t.clips.find((k) => k.id === id);
      if (c) return { t, c };
    }
    return null;
  }

  function moveClip({ t, c }, start) {
    // a late take at the very start must still move earlier, so a clip may hang off the front
    const next = Math.max(0.2 - c.dur, start), delta = next - c.start;
    c.start = next;
    c.shift = (c.shift || 0) + delta;
    // keep the take list lined up when this is the only piece of that take
    if (t.clips.filter((k) => k.buf === c.buf).length === 1) {
      for (const tk of t.takes) if (tk.buf === c.buf) tk.start = c.start - c.offset;
    }
  }

  function showClipBar() {
    const hit = picked && findClip(picked);
    $('clipBar').hidden = !hit;
    if (!hit) { picked = null; return; }
    const ms = Math.round((hit.c.shift || 0) * 1000);
    $('clipInfo').textContent = `${hit.t.name}: starts ${fmt(Math.max(0, hit.c.start))}${ms ? `, moved ${Math.abs(ms)} ms ${ms < 0 ? 'earlier' : 'later'}` : ''}. Drag it or nudge it.`;
    $('keepFix').hidden = !ms || Math.abs(ms) > 600;
  }

  function changed() {
    render(); save();
    retrack();
  }

  function nudge(ms) {
    const hit = picked && findClip(picked);
    if (take || !hit) return;
    pushUndo();
    moveClip(hit, hit.c.start + ms / 1000);
    changed();
  }

  /* the clip under a finger or mouse, if any */
  function clipAt(e) {
    const r = $('timeline').getBoundingClientRect();
    const time = (e.clientX - lanesLeft()) / pps;
    const t = project.tracks[Math.floor((e.clientY - r.top - RULER) / LANE) - 1];
    if (!t || e.clientY - r.top < RULER) return null;
    const c = [...t.clips].reverse().find((k) => time >= k.start && time <= k.start + k.dur);
    return c ? { t, c } : null;
  }

  /* true when a touch or click is meant for the cursor: on the time ruler, or on the line itself */
  function onCursor(e) {
    const r = $('timeline').getBoundingClientRect(), x = e.clientX - lanesLeft();
    if (e.clientY - r.top < RULER) return true;
    const hit = clipAt(e);
    return Math.abs(x - (playing ? position() : playhead) * pps) <= 16 && !(hit && hit.c.id === picked);
  }

  function wireTimeline() {
    const canvas = $('timeline');
    let scrub = null;
    const scrubTo = (e) => {
      const wrap = $('scroller'), view = wrap.getBoundingClientRect();
      playhead = Math.max(0, Math.min(span(), (e.clientX - lanesLeft()) / pps));
      // dragging to either edge scrolls the timeline along
      if (e.clientX > view.right - 24) wrap.scrollLeft += 10;
      else if (e.clientX < view.left + 24) wrap.scrollLeft -= 10;
    };
    const endScrub = () => { const was = scrub; scrub = null; if (was && was.resume) play(); };
    // on touch screens, hold the scroll still only when the finger is on the selected clip
    const spread = (e) => Math.max(20, Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY));
    const middle = (e) => (e.touches[0].clientX + e.touches[1].clientX) / 2;
    canvas.addEventListener('touchstart', (e) => {
      if (e.touches.length === 2) {
        e.preventDefault();
        // the first finger may already be moving a clip or the cursor: finish that first
        if (drag && drag.moved) changed();
        drag = down = null;
        endScrub();
        pinch = { dist: spread(e), zoom, time: (middle(e) - lanesLeft()) / pps };
        return;
      }
      const hit = clipAt(e.touches[0]);
      if (!take && ((hit && hit.c.id === picked) || onCursor(e.touches[0]))) e.preventDefault();
    }, { passive: false });
    canvas.addEventListener('touchmove', (e) => {
      if (!pinch || e.touches.length < 2) return;
      e.preventDefault();
      setZoom(pinch.zoom * spread(e) / pinch.dist, middle(e), pinch.time);
    }, { passive: false });
    for (const type of ['touchend', 'touchcancel']) canvas.addEventListener(type, (e) => { if (e.touches.length === 0) pinch = null; });
    canvas.addEventListener('gesturestart', (e) => e.preventDefault());   // no page zoom on iPhone
    $('scroller').addEventListener('wheel', (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      setZoom(zoom * Math.exp(-e.deltaY / 200), e.clientX);
    }, { passive: false });
    let scrollFrame = 0;
    $('scroller').addEventListener('scroll', () => { cancelAnimationFrame(scrollFrame); scrollFrame = requestAnimationFrame(drawAll); });
    let down = null;
    canvas.addEventListener('pointerdown', (e) => {
      if (pinch || !e.isPrimary) return;
      down = { x: e.clientX, y: e.clientY };
      if (!take && onCursor(e)) {
        down = null;
        scrub = { resume: !!playing };
        halt();
        canvas.setPointerCapture(e.pointerId);
        scrubTo(e);
        return;
      }
      const hit = clipAt(e);
      if (!hit || hit.c.id !== picked || take) return;
      drag = { x: e.clientX, start: hit.c.start, span: span(), moved: false };
      canvas.setPointerCapture(e.pointerId);
    });
    canvas.addEventListener('pointermove', (e) => {
      if (pinch || !e.isPrimary) return;
      if (scrub) { scrubTo(e); return; }
      if (!drag) return;
      const hit = findClip(picked), dx = e.clientX - drag.x;
      if (!hit || (!drag.moved && Math.abs(dx) < 4)) return;
      if (!drag.moved) { pushUndo(); drag.moved = true; }
      moveClip(hit, Math.min(drag.start + dx / pps, drag.span - 0.5));
      showClipBar();
      cancelAnimationFrame(drag.frame);
      drag.frame = requestAnimationFrame(drawAll);
      // let him hear it against the beat while the finger is still moving it
      if (playing && !(Date.now() - drag.heard < 220)) { drag.heard = Date.now(); retrack(); }
    });
    canvas.addEventListener('pointerup', (e) => {
      if (scrub) { endScrub(); return; }
      const was = drag, at = down;
      drag = down = null;
      if (was && was.moved) { changed(); return; }
      if (!at || Math.hypot(e.clientX - at.x, e.clientY - at.y) > 8) return;
      const hit = clipAt(e);
      if (hit) { picked = hit.c.id; selected = hit.t.id; render(); return; }
      picked = null;
      seekFromClick(e);
      render();
    });
    canvas.addEventListener('pointercancel', () => {
      endScrub();
      const was = drag;
      drag = down = null;
      if (was && was.moved) changed();
    });
  }

  function drawAll() {
    const wrap = $('scroller');
    if (!wrap.clientWidth) return;
    const total = span();
    pps = fitPps() * zoom;
    const w = Math.round(total * pps), height = RULER + LANE * (project.tracks.length + 1);
    $('lanes').style.width = `${w}px`;
    const vw = Math.min(w, wrap.clientWidth), left = Math.max(0, Math.min(wrap.scrollLeft, w - vw));
    const canvas = $('timeline'), dpr = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(15e6 / (vw * height)));
    canvas.width = vw * dpr; canvas.height = height * dpr;
    canvas.style.width = `${vw}px`; canvas.style.height = `${height}px`;
    canvas.style.marginLeft = `${left}px`;
    const g = canvas.getContext('2d');
    g.scale(dpr, dpr);
    g.translate(-left, 0);
    g.fillStyle = 'rgba(7,8,12,.55)'; g.fillRect(0, 0, w, height);
    for (let i = 0; i <= project.tracks.length; i++) { g.fillStyle = i % 2 ? 'rgba(18,21,31,.45)' : 'rgba(10,12,18,.35)'; g.fillRect(0, RULER + i * LANE, w, LANE - 2); }
    g.fillStyle = '#171a22'; g.fillRect(0, 0, w, RULER);
    g.font = '10px system-ui'; g.textBaseline = 'middle';
    const step = [0.1, 0.25, 0.5, 1, 2, 5, 10].find((s) => s * pps >= 55) || 10;
    for (let t = Math.floor(left / pps / step) * step; t < Math.min(total, (left + vw) / pps); t += step) {
      g.fillStyle = '#2b2b33'; g.fillRect(Math.round(t * pps), 0, 1, height);
      g.fillStyle = '#8a8a92'; g.fillText(fmt(t), t * pps + 4, RULER / 2);
    }
    const lane = (i, pieces, color) => {
      const top = RULER + i * LANE + 6, hh = LANE - 16, mid = top + hh / 2;
      for (const p of pieces) {
        const x0 = Math.floor(p.start * pps), x1 = Math.ceil((p.start + p.dur) * pps);
        const body = g.createLinearGradient(0, top, 0, top + hh);
        body.addColorStop(0, color + '55'); body.addColorStop(1, color + '14');
        g.fillStyle = body; g.fillRect(x0, top, x1 - x0, hh);
        g.fillStyle = color; g.fillRect(x0, top, x1 - x0, 3);
        g.strokeStyle = color + '99'; g.lineWidth = 1; g.strokeRect(x0 + 0.5, top + 0.5, x1 - x0 - 1, hh - 1);
        const wave = g.createLinearGradient(0, top, 0, top + hh);
        wave.addColorStop(0, color); wave.addColorStop(0.5, '#ffffff'); wave.addColorStop(1, color);
        g.fillStyle = wave;
        for (let x = Math.max(x0, Math.floor(left)); x < Math.min(x1, left + vw + 1); x++) {
          const t = x / pps - p.start;
          const from = Math.max(0, Math.floor((p.offset + t) * p.sr));
          const to = Math.min(p.data.length, Math.floor((p.offset + t + 1 / pps) * p.sr));
          let peak = 0;
          for (let k = from; k < to; k += 16) peak = Math.max(peak, Math.abs(p.data[k]));
          const size = Math.max(1, Math.min(1, peak) * (hh - 8));
          g.fillRect(x, mid - size / 2, 1, size);
        }
        if (p.id && p.id === picked) { g.strokeStyle = '#fff'; g.lineWidth = 2; g.strokeRect(x0 + 1, top + 1, Math.max(2, x1 - x0 - 2), hh - 2); }
      }
    };
    lane(0, beat ? [{ start: 0, offset: 0, dur: beat.duration, data: beat.getChannelData(0), sr: beat.sampleRate }] : [], '#2fc4f5');
    project.tracks.forEach((t, i) => lane(i + 1, t.clips.map((c) => ({ ...c, ...buffers.get(c.buf) })), '#e8bd45'));
    if (punchIn !== null) {
      g.fillStyle = 'rgba(210,40,63,.25)';
      g.fillRect(punchIn * pps, 0, Math.max(2, ((punchOut ?? punchIn) - punchIn) * pps), height);
    }
  }

  function deleteTrack(t) {
    if (take) return;
    halt();
    pushUndo();
    project.tracks = project.tracks.filter((x) => x.id !== t.id);
    if (!project.tracks.length) project.tracks = [newTrack('Lead')];
    if (!project.tracks.some((x) => x.id === project.armed)) project.armed = project.tracks[0].id;
    render(); save();
    say(`Deleted ${t.name}. Tap Undo to bring it back.`);
  }

  function showNoPhones() {
    for (const id of ['noPhBtn', 'setupNoPh']) $(id).setAttribute('aria-pressed', String(!!project.noPhones));
  }

  function headCard(t) {
    const button = (text, label, on, fn, cls = '') => {
      const b = el('button', { type: 'button', textContent: text, ariaLabel: label, className: cls });
      if (on !== null) b.setAttribute('aria-pressed', String(on));
      b.addEventListener('click', fn);
      return b;
    };
    const change = (fn) => () => { if (take) return; fn(); selected = t.id; render(); refreshLive(); save(); };
    const volume = slider('Vol', t, 'vol', 0, 1.5, 0.01), pan = slider('Pan', t, 'pan', -1, 1, 0.05);
    volume.className = pan.className = 'slim';
    return el('div', { className: `head${selected === t.id ? ' sel' : ''}` },
      el('div', { className: 'hname' },
        button(t.name, `Open ${t.name} effects and takes`, null, () => { selected = t.id; render(); $('trackPanel').scrollIntoView({ behavior: 'smooth' }); }, 'name'),
        button(`Takes ${t.takes.length}`, `Takes on ${t.name}`, null, () => { selected = t.id; openTakes.add(t.id); render(); $('trackPanel').scrollIntoView({ behavior: 'smooth' }); })),
      el('div', { className: 'hbtns' },
        button('ARM', `Arm ${t.name}`, project.armed === t.id, change(() => { project.armed = t.id; }), 'arm'),
        button('M', `Mute ${t.name}`, t.mute, change(() => { t.mute = !t.mute; })),
        button('S', `Solo ${t.name}`, t.solo, change(() => { t.solo = !t.solo; })),
        button('DEL', `Delete ${t.name}`, null, () => deleteTrack(t), 'del')),
      volume, pan);
  }

  function el(tag, props = {}, ...kids) {
    const n = Object.assign(document.createElement(tag), props);
    n.append(...kids);
    return n;
  }

  function slider(label, obj, key, min, max, step, after) {
    const input = el('input', { type: 'range', min, max, step });
    input.value = obj[key];
    input.addEventListener('input', () => { obj[key] = Number(input.value); refreshLive(); });
    input.addEventListener('change', () => { if (after) after(); save(); });
    return el('label', {}, label, input);
  }

  function retune() {
    if (playing && !take) { playhead = position(); halt(); play(); }
  }

  function trackCard(t) {
    const nameIn = el('input', { className: 'tname', value: t.name, ariaLabel: 'Track name' });
    nameIn.addEventListener('change', () => { t.name = nameIn.value || 'Track'; save(); });
    const toggle = (text, on, fn) => {
      const b = el('button', { type: 'button', textContent: text });
      b.setAttribute('aria-pressed', String(on));
      b.addEventListener('click', () => { if (take) return; fn(); render(); refreshLive(); save(); });
      return b;
    };
    const lowcut = el('input', { type: 'checkbox', checked: t.fx.lowcut });
    lowcut.addEventListener('change', () => { t.fx.lowcut = lowcut.checked; refreshLive(); save(); });
    const select = (label, options, value, fn) => {
      const s = el('select', {}, ...options.map(([v, text]) => new Option(text, v)));
      s.value = value;
      s.addEventListener('change', () => { fn(s.value); save(); retune(); });
      return el('label', {}, label, s);
    };
    const del = el('button', { type: 'button', textContent: 'Delete', className: 'danger' });
    del.addEventListener('click', () => deleteTrack(t));
    const fx = el('details', {},
      el('summary', { textContent: 'Mix & effects' }),
      el('div', { className: 'fx' },
        slider('Input level', t.fx, 'gain', -12, 18, 1), slider('De-ess', t.fx, 'deess', 0, 1, 0.05, retune),
        slider('Volume', t, 'vol', 0, 1.5, 0.01), slider('Pan L/R', t, 'pan', -1, 1, 0.05),
        slider('Low', t.fx, 'low', -12, 12, 1), slider('Presence', t.fx, 'mid', -12, 12, 1),
        slider('Air', t.fx, 'high', -12, 12, 1), slider('Compression', t.fx, 'comp', 0, 1, 0.05),
        slider('Reverb', t.fx, 'reverb', 0, 0.8, 0.02), slider('Echo', t.fx, 'delay', 0, 0.8, 0.02),
        el('label', {}, 'Cut rumble', lowcut),
        slider('Grit', t.fx, 'drive', 0, 1, 0.05), slider('Chorus', t.fx, 'chorus', 0, 0.8, 0.05),
        slider('Doubler', t.fx, 'doubler', 0, 0.8, 0.05), slider('Voice pitch', t.fx, 'pitch', -12, 12, 1, retune),
        phoneBox(t),
        select('Preset', [['', 'Choose…'], ...Object.keys(PRESETS).map((k) => [k, k])], '', (v) => {
          if (!PRESETS[v]) return;
          Object.assign(t.fx, { low: 0, mid: 1, high: 2, comp: 0.4, reverb: 0.12, delay: 0, tune: 0, pitch: 0, drive: 0, phone: false, chorus: 0, doubler: 0, deess: 0, gate: null, gain: 0 }, PRESETS[v]);
          setTimeout(render, 0);
        }),
        slider('Auto-tune', t.fx, 'tune', 0, 1, 0.05, retune),
        select('Key', KEYS.map((k, i) => [i, k]), t.fx.key, (v) => { t.fx.key = Number(v); }),
        select('Scale', [['minor', 'Minor'], ['major', 'Major'], ['harmonic', 'Harmonic minor'], ['chromatic', 'Chromatic']], t.fx.scale, (v) => { t.fx.scale = v; })
      ),
      el('div', { className: 'row' }, del)
    );
    fx.open = openFx.has(t.id);
    fx.addEventListener('toggle', () => { fx.open ? openFx.add(t.id) : openFx.delete(t.id); });
    return el('article', { className: `track${project.armed === t.id ? ' armed' : ''}` },
      el('div', { className: 'row' }, nameIn,
        toggle('Arm', project.armed === t.id, () => { project.armed = t.id; }),
        toggle('Mute', t.mute, () => { t.mute = !t.mute; }),
        toggle('Solo', t.solo, () => { t.solo = !t.solo; })),
      el('div', { className: 'row' }, chainButton(t)), takeList(t), fx);
  }

  const openFx = new Set();
  const openTakes = new Set();
  let preview = null;

  /* Put all of a take, or only its IN-OUT part, on the track. */
  function useTake(t, tk, section) {
    if (take) return;
    let from = tk.start, to = tk.start + tk.dur;
    if (section) {
      if (punchIn === null || punchOut === null) { say('Set IN and OUT around the line first.', true); return; }
      from = Math.max(from, punchIn); to = Math.min(to, punchOut);
      if (to - from < 0.05) { say('That take does not cover the IN to OUT section.', true); return; }
    }
    halt();
    pushUndo();
    t.clips = DSP.cutRegion(t.clips, from, to, uid);
    t.clips.push({ id: uid(), buf: tk.buf, start: from, offset: from - tk.start, dur: to - from });
    render(); save();
    say(section ? 'Line swapped in.' : 'Take is now on the track.');
  }

  async function auditionTake(tk) {
    if (take) return;
    await audio();
    halt();
    if (preview) preview.stop();
    const b = buffers.get(tk.buf);
    const buf = ctx.createBuffer(1, b.data.length, b.sr);
    buf.getChannelData(0).set(b.data);
    preview = ctx.createBufferSource();
    preview.buffer = buf;
    preview.connect(ctx.destination);
    const offset = punchIn !== null ? Math.max(0, punchIn - tk.start) : 0;
    preview.start(0, Math.min(offset, buf.duration), punchOut !== null ? Math.max(0.05, punchOut - tk.start - offset) : undefined);
  }

  function takeList(t) {
    const button = (text, fn) => {
      const b = el('button', { type: 'button', textContent: text });
      b.addEventListener('click', fn);
      return b;
    };
    const rows = t.takes.map((tk, i) => el('div', { className: 'row take' },
      el('span', { textContent: `Take ${i + 1} · ${fmt(Math.max(0, tk.start))}–${fmt(tk.start + tk.dur)}` }),
      button('▶ Hear', () => auditionTake(tk)),
      button('Use all', () => useTake(t, tk, false)),
      button('Use IN–OUT', () => useTake(t, tk, true))));
    const box = el('details', {}, el('summary', { textContent: `Takes (${t.takes.length})` }), ...rows);
    box.open = openTakes.has(t.id);
    box.addEventListener('toggle', () => { box.open ? openTakes.add(t.id) : openTakes.delete(t.id); });
    return box;
  }

  function autoChain(t) {
    if (take) return;
    const pieces = t.clips.map((c) => {
      const b = buffers.get(c.buf);
      return b.data.subarray(Math.floor(c.offset * b.sr), Math.floor((c.offset + c.dur) * b.sr));
    });
    if (!pieces.length) { say('Record something on this track first.', true); return; }
    say('Listening to your take…');
    setTimeout(() => {
      const found = DSP.analyzeVocal(pieces, buffers.get(t.clips[0].buf).sr);
      if (!found) { say('Could not hear a voice on this track.', true); return; }
      const { clipped, ...chain } = found;
      Object.assign(t.fx, chain, { lowcut: true, reverb: t.fx.reverb || 0.12 });
      render(); refreshLive(); save();
      if (playing) { playhead = position(); halt(); play(); }
      say(`Chain set: ${chain.gain >= 0 ? '+' : ''}${chain.gain} dB level, compression ${Math.round(chain.comp * 100)}%, de-ess ${Math.round(chain.deess * 100)}%.${clipped ? ' This take clipped, so lower the gain and recut it.' : ''}`, clipped);
    }, 30);
  }

  function chainButton(t) {
    const b = el('button', { type: 'button', textContent: '✨ Fix my vocal', className: 'gold' });
    b.addEventListener('click', () => autoChain(t));
    return b;
  }

  const PRESETS = {
    'Clean lead': {},
    'Hard tune': { tune: 1, comp: 0.6, high: 3, reverb: 0.18, delay: 0.12 },
    'Melodic': { tune: 0.7, chorus: 0.15, reverb: 0.3, delay: 0.2 },
    'Phone ad-lib': { phone: true, drive: 0.3, delay: 0.25 },
    'Deep voice': { pitch: -4, low: 3, comp: 0.5 },
    'Wide hook': { tune: 0.5, doubler: 0.5, reverb: 0.25, high: 3 }
  };

  function phoneBox(t) {
    const box = el('input', { type: 'checkbox', checked: t.fx.phone });
    box.addEventListener('change', () => { t.fx.phone = box.checked; refreshLive(); save(); });
    return el('label', {}, 'Phone filter', box);
  }

  function render() {
    $('projName').value = project.name;
    $('beatName').textContent = project.beatName || 'No beat loaded';
    $('beatVol').value = project.beatVol;
    $('latency').value = project.latency;
    $('preroll').value = project.preroll;
    if (!project.tracks.some((t) => t.id === selected)) selected = project.armed;
    $('tracks').replaceChildren(...project.tracks.map(headCard));
    $('trackPanel').replaceChildren(trackCard(project.tracks.find((t) => t.id === selected) || project.tracks[0]));
    $('punchInfo').textContent = punchIn === null ? 'Off. Records from the playhead until you press Stop.'
      : punchOut === null ? `IN at ${fmt(punchIn)}. Now set OUT.`
        : `On: replaces ${fmt(punchIn)} to ${fmt(punchOut)} on the armed track.`;
    $('delBeat').hidden = !project.beatName;
    showNoPhones();
    showClipBar();
    drawAll();
  }

  function seekTo(s) {
    if (take) return;
    const was = !!playing;
    halt();
    playhead = Math.max(0, s);
    if (was) play();
  }

  function seekFromClick(e) {
    seekTo((e.clientX - lanesLeft()) / pps);
  }

  function tick() {
    const pos = position();
    const total = Math.max(songLength(), 30);
    $('time').textContent = fmt(pos);
    $('cursor').style.transform = `translateX(${pos * pps}px)`;
    const wrap = $('scroller'), x = pos * pps;
    if (playing && !drag && !pinch && (x > wrap.scrollLeft + wrap.clientWidth - 12 || x < wrap.scrollLeft)) wrap.scrollLeft = Math.max(0, x - 20);
    let level = 0;
    if (playing && analyser) {
      const d = new Float32Array(analyser.fftSize);
      analyser.getFloatTimeDomainData(d);
      for (const v of d) level = Math.max(level, Math.abs(v));
    }
    $('outMeter').value = Math.min(1, level);
    const label = playing && !take ? '❚❚ Pause' : '▶ Play';
    if ($('play').textContent !== label) $('play').textContent = label;
    $('seek').max = total;
    if (document.activeElement !== $('seek')) $('seek').value = pos;
    if (loopRange && playing && !take && pos >= loopRange.b) { halt(); playhead = loopRange.a; play(); }
    if (take && !take.stopping && take.recTo !== null && pos >= take.recTo) stop();
    else if (!take && playing && pos >= songLength() + 0.5) { halt(); playhead = 0; }
    requestAnimationFrame(tick);
  }

  /* ---------- undo + storage ---------- */
  function pushUndo() {
    undoStack.push({
      tracks: JSON.stringify(project.tracks), armed: project.armed,
      beat, beatBlob, beatSource: project.beatSource, beatName: project.beatName
    });
    if (undoStack.length > 30) undoStack.shift();
  }

  const dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open('gogetem-booth', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const idb = async (mode, fn) => {
    const db = await dbp;
    return new Promise((resolve, reject) => {
      const tx = db.transaction('kv', mode);
      const req = fn(tx.objectStore('kv'));
      tx.oncomplete = () => resolve(req && req.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  };
  const stored = new Set();

  async function save() {
    try {
      for (const [id, b] of buffers) {
        if (stored.has(id)) continue;
        await idb('readwrite', (s) => s.put(b, `buf:${id}`));
        stored.add(id);
      }
      await idb('readwrite', (s) => { s.put(project, 'project'); return s.put(beatBlob, 'beat'); });
    } catch (err) {
      say('Could not save on this device (storage full or private mode). Use "Save project file".', true);
    }
  }

  async function decode(blob) {
    const c = ctx || new OfflineAudioContext(1, 1, 48000);
    return c.decodeAudioData(await blob.arrayBuffer());
  }

  async function restore() {
    try {
      const p = await idb('readonly', (s) => s.get('project'));
      if (!p) return;
      for (const t of p.tracks) {
        for (const c of [...t.clips, ...(t.takes || [])]) {
          const b = await idb('readonly', (s) => s.get(`buf:${c.buf}`));
          if (b) { buffers.set(c.buf, b); stored.add(c.buf); }
        }
        t.clips = t.clips.filter((c) => buffers.has(c.buf));
        if (t.takes) t.takes = t.takes.filter((c) => buffers.has(c.buf));
      }
      project = upgrade(p);
      beatBlob = (await idb('readonly', (s) => s.get('beat'))) || null;
      if (beatBlob) beat = await decode(beatBlob);
      for (const s of Object.values(project.machine.samples)) {
        const b = await idb('readonly', (st) => st.get(`buf:${s.buf}`));
        if (b) { buffers.set(s.buf, b); stored.add(s.buf); }
      }
      if (project.beatSource === 'maker') await renderMachine();
      say(`Picked up where you left off: ${project.name}. Tap Connect mic to record.`);
    } catch (err) {
      say('Saved song could not be opened on this device.', true);
    }
  }

  /* ---------- beat maker bridge ---------- */
  let beatStale = false;
  const loadListeners = [];
  const loaded = () => loadListeners.forEach((fn) => fn());

  function upgrade(p) {
    const blank = freshProject();
    for (const t of p.tracks) {
      t.fx = { ...newTrack('').fx, ...t.fx };
      // songs saved before take lanes: rebuild the list from the clips
      if (!t.takes) {
        t.takes = [...new Set(t.clips.map((c) => c.buf))].map((buf) => {
          const c = t.clips.find((k) => k.buf === buf), b = buffers.get(buf);
          return { id: uid(), buf, start: c.start - c.offset, dur: b ? b.data.length / b.sr : c.offset + c.dur };
        });
      }
    }
    return { ...blank, ...p, machine: p.machine || blank.machine };
  }

  async function renderMachine() {
    const m = project.machine;
    beat = await window.BEAT.render(m, window.BEAT.parseOrder(m.order), buffers, 2);
    beatStale = false;
  }

  async function refreshBeat() {
    if (project.beatSource === 'maker' && beatStale) await renderMachine();
  }

  async function addSample(file) {
    const decoded = await decode(file);
    const id = uid();
    buffers.set(id, { data: Float32Array.from(decoded.getChannelData(0).subarray(0, decoded.sampleRate * 5)), sr: decoded.sampleRate });
    return { buf: id, name: file.name };
  }

  window.Booth = {
    project: () => project,
    buffers, audio, save, say, addSample, stop, play,
    isPlaying: () => !!playing, connectMic, loadBeat, removeBeat, newJoint,
    rename: (name) => { project.name = name || 'Untitled'; $('projName').value = project.name; save(); },
    hasSong: () => !!(project.beatName || project.tracks.some((t) => t.clips.length)),
    ready: () => restored,
    redraw: () => render(),
    recording: () => !!take,
    beatEdited: () => { beatStale = true; },
    onLoad: (fn) => loadListeners.push(fn),
    downloadWav: (buffer, label) => download(window.DSP.encodeWav([buffer.getChannelData(0), buffer.getChannelData(1)], buffer.sampleRate), `${safeName()} - ${label}.wav`, 'audio/wav'),
    async useMachineBeat() {
      halt();
      say('Building your beat…');
      project.beatSource = 'maker';
      project.beatName = `Booth beat, ${project.machine.bpm} BPM`;
      beatBlob = null;
      await renderMachine();
      playhead = 0;
      render(); save();
      say('Beat is loaded. Arm a track and hit Record.');
    }
  };

  async function loadBeat(file) {
    if (!file || take) return false;
    say('Loading beat…');
    try {
      const decoded = await decode(file);
      halt();
      beat = decoded; beatBlob = file; project.beatSource = 'file'; project.beatName = file.name; playhead = 0;
      render(); save();
      say(`Beat loaded: ${file.name}`);
      return true;
    } catch (err) {
      say('This phone cannot read that audio file. Try an MP3 or WAV.', true);
      return false;
    }
  }

  function removeBeat() {
    if (take) return;
    halt();
    if (project.beatName) pushUndo();
    beat = beatBlob = null; project.beatSource = ''; project.beatName = ''; playhead = 0;
    render(); save();
  }

  /* ---------- files ---------- */
  function download(data, name, type) {
    const url = URL.createObjectURL(new Blob([data], { type }));
    const a = el('a', { href: url, download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  const safeName = () => (project.name.replace(/[\\/:*?"<>|]+/g, '-').trim() || 'song');

  let mastered = null;

  async function bounce(tracks, withBeat) {
    const sr = 48000;
    const c = new OfflineAudioContext(2, Math.ceil((songLength() + 2) * sr), sr);
    const master = buildMaster(c);
    const launch = (buffer, dest) => { const s = c.createBufferSource(); s.buffer = buffer; s.connect(dest); s.start(0); };
    if (withBeat && beat) {
      const g = c.createGain();
      g.gain.value = project.beatVol;
      g.connect(master.input);
      launch(beat, g);
    }
    for (const t of tracks) {
      const buf = renderTrack(c, t);
      if (!buf) continue;
      const g = buildChain(c, master);
      applyMix(g, t);
      if (!withBeat) g.vol.gain.value = t.vol;
      launch(buf, g.trim);
    }
    const out = await c.startRendering();
    const chans = [out.getChannelData(0), out.getChannelData(1)];
    const target = Number($('masterTarget').value);
    if (withBeat && target) {
      say('Mastering…');
      await new Promise((r) => setTimeout(r, 30));
      mastered = DSP.master(chans, sr, target);
      return DSP.encodeWav(chans, sr);
    }
    let peak = 0;
    for (const d of chans) for (let i = 0; i < d.length; i++) peak = Math.max(peak, Math.abs(d[i]));
    if (peak > 0.98) for (const d of chans) for (let i = 0; i < d.length; i++) d[i] *= 0.98 / peak;
    return DSP.encodeWav(chans, sr);
  }

  async function exporting(fn) {
    if (busy || take) return;
    if (!songLength()) { say('Nothing to export yet.'); return; }
    busy = true;
    try {
      await refreshBeat();
      await prepareTuning();
      say('Exporting…');
      mastered = null;
      await fn();
      say(`Export done${mastered === null ? '' : `, mastered to ${mastered.toFixed(1)} LUFS`}. Check your Downloads or Files.`);
    } catch (err) {
      say(`Export failed: ${err.message}`, true);
    } finally { busy = false; }
  }

  /* Project file: [4-byte header length][JSON header][audio bytes] */
  function backup() {
    const used = [...new Set([...project.tracks.flatMap((t) => [...t.clips, ...t.takes].map((c) => c.buf)), ...Object.values(project.machine.samples).map((s) => s.buf)])];
    const header = new TextEncoder().encode(JSON.stringify({
      app: 'gogetem-booth', project,
      buffers: used.map((id) => ({ id, sr: buffers.get(id).sr, length: buffers.get(id).data.length })),
      beat: beatBlob ? { size: beatBlob.size, type: beatBlob.type } : null
    }));
    const size = new Uint32Array([header.length]);
    const parts = [size, header, ...used.map((id) => buffers.get(id).data)];
    if (beatBlob) parts.push(beatBlob);
    download(new Blob(parts), `${safeName()}.booth`, 'application/octet-stream');
  }

  async function openProject(file) {
    try {
      const len = new Uint32Array(await file.slice(0, 4).arrayBuffer())[0];
      const h = JSON.parse(await file.slice(4, 4 + len).text());
      if (h.app !== 'gogetem-booth') throw new Error('wrong file');
      let o = 4 + len;
      for (const b of h.buffers) {
        const data = new Float32Array(await file.slice(o, o + b.length * 4).arrayBuffer());
        buffers.set(b.id, { data, sr: b.sr });
        o += b.length * 4;
      }
      halt();
      beatBlob = h.beat ? file.slice(o, o + h.beat.size, h.beat.type) : null;
      beat = beatBlob ? await decode(beatBlob) : null;
      project = upgrade(h.project);
      if (project.beatSource === 'maker') await renderMachine();
      loaded();
      playhead = 0; punchIn = punchOut = null; undoStack.length = 0;
      render(); save();
      say(`Opened ${project.name}.`);
    } catch (err) {
      say('That is not a Booth project file, or it is damaged.', true);
    }
  }

  /* ---------- wiring ---------- */
  $('connect').addEventListener('click', () => connectMic());
  if (navigator.mediaDevices) navigator.mediaDevices.addEventListener('devicechange', micsChanged);
  $('device').addEventListener('change', () => { if (stream && !take) connectMic(); });
  $('channel').addEventListener('change', () => { if (capture) capture.port.postMessage({ channel: $('channel').value }); });
  $('monitor').addEventListener('change', setMonitor);
  $('latency').addEventListener('change', (e) => { project.latency = Math.max(0, Math.min(600, Number(e.target.value) || 0)); keepSync(project.latency); showSync(); save(); });
  $('preroll').addEventListener('change', (e) => { project.preroll = Math.max(0, Math.min(10, Number(e.target.value) || 0)); save(); });
  for (const id of ['calibrate', 'syncBtn', 'setupSync']) $(id).addEventListener('click', calibrate);
  for (const id of ['noPhBtn', 'setupNoPh']) {
    $(id).addEventListener('click', async () => {
      if (take || busy) return;
      project.noPhones = !project.noPhones;
      if (project.noPhones && $('monitor').checked) $('monitor').click();
      showNoPhones(); save();
      if (stream) await connectMic();
      say(project.noPhones ? 'No-headphones mode ON. The beat drops while you record and the phone filters it out of the mic. Headphones still sound better.' : 'Headphones mode. Full vocal quality.');
    });
  }
  $('projName').addEventListener('change', (e) => { project.name = e.target.value || 'Untitled'; save(); });
  $('beatFile').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; loadBeat(f); });
  $('beatVol').addEventListener('input', (e) => { project.beatVol = Number(e.target.value); refreshLive(); });
  $('beatVol').addEventListener('change', save);
  $('seek').addEventListener('input', (e) => seekTo(Number(e.target.value)));
  $('rtz').addEventListener('click', () => seekTo(0));
  $('play').addEventListener('click', () => { if (playing && !take) stop(); else play(); });
  $('rec').addEventListener('click', record);
  $('stop').addEventListener('click', stop);
  $('setIn').addEventListener('click', () => { punchIn = position(); if (punchOut !== null && punchOut <= punchIn) punchOut = null; render(); });
  $('setOut').addEventListener('click', () => {
    const p = position();
    if (punchIn === null || p <= punchIn + 0.2) { say('Set IN first, then move later in the song and set OUT.', true); return; }
    punchOut = p; render();
  });
  $('clearPunch').addEventListener('click', () => { punchIn = punchOut = null; render(); });
  $('addTrack').addEventListener('click', () => {
    if (take) return;
    pushUndo();
    const t = newTrack(['Doubles', 'Ad-libs', 'Hook'][project.tracks.length - 1] || `Track ${project.tracks.length + 1}`);
    project.tracks.push(t);
    project.armed = t.id;
    render(); save();
  });
  $('undo').addEventListener('click', () => {
    if (take) return;
    if (!undoStack.length) { say('Nothing to undo yet.'); return; }
    const was = undoStack.pop();
    const sameSong = playing && was.beat === beat && JSON.parse(was.tracks).every((t) => playing.graphs.has(t.id));
    if (!sameSong) halt();
    project.tracks = JSON.parse(was.tracks);
    project.armed = was.armed;
    project.beatSource = was.beatSource; project.beatName = was.beatName;
    beat = was.beat; beatBlob = was.beatBlob;
    if (!project.tracks.some((t) => t.id === project.armed)) project.armed = project.tracks[0].id;
    render(); save();
    retrack();
    say('Undone.');
  });
  $('exportMix').addEventListener('click', () => exporting(async () => {
    download(await bounce(project.tracks, true), `${safeName()} - mix.wav`, 'audio/wav');
  }));
  $('exportStems').addEventListener('click', () => exporting(async () => {
    for (const t of project.tracks.filter((x) => x.clips.length)) {
      download(await bounce([t], false), `${safeName()} - ${t.name.replace(/[\\/:*?"<>|]+/g, '-')}.wav`, 'audio/wav');
    }
  }));
  $('backup').addEventListener('click', backup);
  $('openFile').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f && !take) openProject(f); });
  async function newJoint() {
    if (take || !confirm(`Start a new joint? This clears “${project.name}” off this device. To keep it, tap Cancel, continue it and tap Save first.`)) return;
    halt();
    await idb('readwrite', (s) => s.clear());
    project = freshProject();
    buffers.clear(); tuned.clear(); stored.clear();
    beat = beatBlob = null; playhead = 0; punchIn = punchOut = null; undoStack.length = 0;
    applySync();
    loaded(); render(); say('New joint. Name it and pick a beat.');
  }
  $('newProj').addEventListener('click', newJoint);
  document.addEventListener('keydown', (e) => {
    if (/INPUT|SELECT|BUTTON|SUMMARY/.test(e.target.tagName)) return;
    if (e.code === 'Space') { e.preventDefault(); if (playing || take) stop(); else play(); }
    const mod = e.ctrlKey || e.metaKey;
    if (!mod && (e.key === 'r' || e.key === 'R')) record();
    if ($('studioView').hidden) return;
    if (mod && (e.key === 'z' || e.key === 'Z')) { e.preventDefault(); $('undo').click(); }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      seekTo((playing ? position() : playhead) + (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 0.1 : 1));
    }
    if (e.key === 'Home') { e.preventDefault(); $('rtz').click(); }
    if ((e.key === 'Delete' || e.key === 'Backspace') && picked && !take) {
      const hit = findClip(picked);
      if (!hit) return;
      e.preventDefault();
      pushUndo();
      hit.t.clips = hit.t.clips.filter((c) => c !== hit.c);
      picked = null;
      changed();
      say('Vocal clip removed. Ctrl+Z brings it back.');
    }
  });
  window.addEventListener('resize', drawAll);
  $('zoomIn').addEventListener('click', () => setZoom(zoom * 1.8));
  $('zoomOut').addEventListener('click', () => setZoom(zoom / 1.8));
  $('zoomFit').addEventListener('click', () => setZoom(1));
  $('loopClip').addEventListener('click', async () => {
    if (loopRange) { setLoop(null); return; }
    const hit = picked && findClip(picked);
    if (!hit || take) return;
    const a = Math.max(0, hit.c.start - 0.5);
    setLoop({ a, b: a + Math.max(2, Math.min(8, hit.c.dur + 1)) });
    halt(); playhead = a; await play();
  });
  wireTimeline();
  for (const b of document.querySelectorAll('[data-step]')) b.addEventListener('click', () => seekTo((playing ? position() : playhead) + Number(b.dataset.step)));
  for (const b of document.querySelectorAll('[data-nudge]')) b.addEventListener('click', () => nudge(Number(b.dataset.nudge)));
  $('keepFix').addEventListener('click', () => {
    const hit = picked && findClip(picked);
    if (!hit) return;
    const base = hit.c.lat ?? project.latency;
    project.latency = Math.max(0, Math.min(600, Math.round(base - (hit.c.shift || 0) * 1000)));
    $('latency').value = project.latency;
    keepSync(project.latency); showSync();
    save();
    say(`Next takes will use a ${project.latency} ms timing fix.`);
  });
  $('delBeat').addEventListener('click', () => { removeBeat(); say('Beat deleted. Tap Undo to bring it back.'); });
  $('monBtn').addEventListener('click', () => {
    $('monitor').checked = !$('monitor').checked;
    $('monitor').dispatchEvent(new Event('change'));
  });
  $('monitor').addEventListener('change', () => $('monBtn').setAttribute('aria-pressed', String($('monitor').checked)));
  $('devices').addEventListener('click', () => {
    const panel = $('monitor').closest('details');
    panel.open = true;
    panel.scrollIntoView({ behavior: 'smooth' });
  });
  window.addEventListener('beforeunload', (e) => { if (take) e.preventDefault(); });

  if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('sw.js').catch(() => {});
  window.addEventListener('error', (e) => say(`Something broke: ${e.message}. Send a screenshot of this.`, true));
  window.addEventListener('unhandledrejection', (e) => say(`Something broke: ${e.reason && e.reason.message}. Send a screenshot of this.`, true));
  render(); tick();   // show the studio even if saved data is slow to open
  restored = Promise.race([restore(), new Promise((r) => setTimeout(r, 4000))]).then(() => { applySync(); render(); });
})();
