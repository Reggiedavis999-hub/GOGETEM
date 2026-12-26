/* GOGETEM Booth - beat maker screen. Talks to the studio through window.Booth. */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const B = window.Booth, BEAT = window.BEAT;
  const NOTE = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  let loop = null, timer = 0, version = 0;

  const m = () => B.project().machine;
  const pattern = () => m().patterns[m().edit];

  function cell(step, label, value, onClick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `cell${step % 4 === 0 ? ' beatstart' : ''}${value ? ' on' : ''}`;
    b.textContent = value > 1 ? String(value) : '';
    b.setAttribute('aria-label', `${label}, step ${step + 1}`);
    b.setAttribute('aria-pressed', String(!!value));
    b.addEventListener('click', () => { onClick(); draw(); changed(); });
    return b;
  }

  function row(label, cells, extra) {
    const r = document.createElement('div');
    r.className = 'gridrow';
    const name = document.createElement('span');
    name.className = 'lane';
    // the + goes on the far left so it is nowhere near step 1
    if (extra) name.append(extra);
    name.append(label);
    r.append(name, ...cells);
    return r;
  }

  function sampleButton(id, label) {
    const wrap = document.createElement('label');
    wrap.className = 'file mini';
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'audio/*';
    input.setAttribute('aria-label', `Load your own ${label} sound`);
    input.addEventListener('change', async () => {
      const file = input.files[0];
      if (!file) return;
      try {
        m().samples[id] = await B.addSample(file);
        draw(); changed();
      } catch (err) { B.say('This browser cannot read that sound. Try a WAV.', true); }
    });
    wrap.append(m().samples[id] ? '★' : '＋', input);
    return wrap;
  }

  function draw() {
    const d = m(), p = pattern(), steps = p.bars * 16;
    const all = Array.from({ length: steps }, (_, i) => i);
    const scale = window.DSP.SCALES[d.scale];
    const degrees = Array.from({ length: scale.length + 1 }, (_, i) => scale.length - i);
    const noteName = (deg) => NOTE[(d.key + scale[deg % scale.length]) % 12];

    $('bpm').value = d.bpm; $('swing').value = d.swing; $('bkey').value = d.key; $('bscale').value = d.scale;
    $('sound').value = d.sound; $('octave').value = d.octave; $('bars').value = p.bars; $('order').value = d.order;
    document.querySelectorAll('[data-pattern]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.pattern === d.edit)));

    $('drumGrid').replaceChildren(...BEAT.DRUMS.map(([id, label]) => row(label, all.map((i) => cell(i, label, p.drums[id][i], () => {
      const max = id === 'hat' || id === 'snare' ? 3 : 1;
      p.drums[id][i] = p.drums[id][i] >= max ? 0 : p.drums[id][i] + 1;
    })), sampleButton(id, label))));

    $('bassGrid').replaceChildren(...degrees.map((deg) => row(noteName(deg), all.map((i) => cell(i, `808 ${noteName(deg)}`, p.bass[i] === deg ? 1 : 0, () => {
      p.bass[i] = p.bass[i] === deg ? null : deg;
    })))));

    $('keyGrid').replaceChildren(...degrees.map((deg) => row(noteName(deg), all.map((i) => cell(i, `Melody ${noteName(deg)}`, p.keys[i].includes(deg) ? 1 : 0, () => {
      p.keys[i] = p.keys[i].includes(deg) ? p.keys[i].filter((x) => x !== deg) : [...p.keys[i], deg];
    })))));

    $('levels').replaceChildren(...Object.keys(d.levels).map((id) => {
      const label = document.createElement('label'), s = document.createElement('input');
      s.type = 'range'; s.min = 0; s.max = 1; s.step = 0.05; s.value = d.levels[id];
      s.addEventListener('change', () => { d.levels[id] = Number(s.value); changed(); });
      label.append(id === 'bass' ? '808' : id === 'keys' ? 'melody' : id, s);
      return label;
    }));
  }

  function changed() {
    B.beatEdited();
    B.save();
    if (!loop) return;
    clearTimeout(timer);
    timer = setTimeout(startLoop, 150);
  }

  /* Loop the pattern being edited. Re-rendered on every change, keeping its place. */
  async function startLoop() {
    const mine = ++version;
    const ctx = await B.audio();
    const p = pattern(), length = p.bars * 16 * (60 / m().bpm / 4);
    // render two passes and loop the second so ringing notes carry over the loop point
    const buffer = await BEAT.render(m(), [m().edit, m().edit], B.buffers, 0);
    if (mine !== version) return;
    const phase = loop ? ((ctx.currentTime - loop.t0) % loop.length) % length : 0;
    stopSource();
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    source.loopStart = length;
    source.loopEnd = length * 2;
    source.connect(ctx.destination);
    source.start(0, length + phase);
    loop = { source, length, t0: ctx.currentTime - phase };
    $('loopBtn').textContent = '■ Stop loop';
  }

  function stopSource() {
    if (loop) loop.source.stop();
  }

  function stopLoop() {
    version++;
    clearTimeout(timer);
    stopSource();
    loop = null;
    $('loopBtn').textContent = '▶ Loop pattern';
  }

  let entered = false, noBeat = false, view = null;

  const hearLabel = () => { $('setupPlay').textContent = B.isPlaying() ? '■ Stop beat' : '▶ Hear the beat'; };
  const loopSafely = () => startLoop().catch((err) => B.say(`No sound: ${err.message}`, true));

  function setupState() {
    const name = B.project().beatName;
    $('setupBeatInfo').textContent = name ? `Beat ready: ${name}` : noBeat ? 'Recording with no beat.' : 'No beat picked yet.';
    $('enter').disabled = !(name || noBeat);
    $('setupPlay').hidden = !name;
    hearLabel();
  }

  /* fromHistory: the browser's Back or Forward got us here, so do not add another entry */
  function show(which, fromHistory) {
    const came = view;
    view = which;
    if (came === null) history.replaceState({ view: which }, '');
    else if (!fromHistory && came !== which) history.pushState({ view: which }, '');
    if (which === 'beat') B.stop(); else stopLoop();
    if (which === 'setup') B.stop();
    // the preview from setup must not carry on into the yo, where recording starts at the cursor
    if (came === 'setup' && which !== 'setup') B.stop().then(() => $('rtz').click());
    if (which === 'studio') entered = true;
    $('setupView').hidden = which !== 'setup';
    $('beatView').hidden = which !== 'beat';
    $('studioView').hidden = which !== 'studio';
    $('tabs').hidden = which === 'setup' && !entered;
    for (const [id, name] of [['tabBeat', 'beat'], ['tabStudio', 'studio'], ['tabSetup', 'setup']]) $(id).setAttribute('aria-pressed', String(which === name));
    if (which === 'beat') draw();
    if (which === 'studio') B.redraw();
    if (which === 'setup') { $('setupName').value = B.project().name === 'Untitled' ? '' : B.project().name; setupState(); }
    ($('projName').closest('label') || $('projName')).hidden = which === 'setup';
    document.querySelector('header').hidden = which === 'studio';
    $('back').hidden = which === 'setup';
    window.scrollTo(0, 0);
    if (which === 'studio' && came !== 'studio') window.studioEntrance();
    if (which === 'beat' && came !== 'beat') loopSafely();
  }

  $('setupName').addEventListener('change', (e) => B.rename(e.target.value.trim()));
  $('setupBeat').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    const ok = await B.loadBeat(file);
    if (ok) noBeat = false;
    setupState();
    if (ok) { await B.play(); hearLabel(); }
  });
  $('setupPlay').addEventListener('click', async () => {
    if (B.isPlaying()) await B.stop(); else await B.play();
    hearLabel();
  });
  $('setupTest').addEventListener('click', async () => {
    try {
      const ctx = await B.audio();
      [440, 554, 659].forEach((hz, i) => {
        const o = ctx.createOscillator(), g = ctx.createGain(), at = ctx.currentTime + i * 0.25;
        o.frequency.value = hz;
        g.gain.setValueAtTime(0.4, at);
        g.gain.exponentialRampToValueAtTime(0.001, at + 0.22);
        o.connect(g).connect(ctx.destination);
        o.start(at); o.stop(at + 0.25);
      });
      B.say('You should hear three notes. If not, check the volume and which speaker or headphones your device is using.');
    } catch (err) { B.say(`No sound: ${err.message}`, true); }
  });
  $('back').addEventListener('click', () => history.back());
  window.addEventListener('popstate', (e) => { if (e.state && e.state.view) show(e.state.view, true); });
  $('setupMake').addEventListener('click', () => { entered = true; $('tabs').hidden = false; show('beat'); });
  $('setupNone').addEventListener('click', () => { B.removeBeat(); noBeat = true; setupState(); });
  $('setupMic').addEventListener('click', () => B.connectMic());
  $('enter').addEventListener('click', () => show('studio'));
  $('resume').addEventListener('click', () => show('studio'));
  $('startNew').addEventListener('click', () => B.newJoint());
  $('tabSetup').addEventListener('click', () => { if (!B.recording()) show('setup'); });
  show('setup');
  B.ready().then(() => { $('resume').hidden = $('startNew').hidden = !B.hasSong(); if (B.hasSong()) $('resume').textContent = `Continue “${B.project().name}”`; setupState(); });

  $('bkey').append(...NOTE.map((n, i) => new Option(n, i)));
  $('sound').append(...BEAT.SOUNDS.map((s) => new Option(s[0].toUpperCase() + s.slice(1), s)));
  const bind = (id, fn) => $(id).addEventListener('change', (e) => { fn(e.target.value); draw(); changed(); });
  bind('bpm', (v) => { m().bpm = Math.max(60, Math.min(220, Number(v) || 140)); });
  bind('swing', (v) => { m().swing = Number(v); });
  bind('bkey', (v) => { m().key = Number(v); });
  bind('bscale', (v) => { m().scale = v; });
  bind('sound', (v) => { m().sound = v; });
  bind('octave', (v) => { m().octave = Number(v); });
  bind('bars', (v) => { BEAT.resize(pattern(), Number(v)); });
  bind('order', (v) => { m().order = BEAT.parseOrder(v).join(' ') || m().edit; });
  document.querySelectorAll('[data-pattern]').forEach((b) => b.addEventListener('click', () => {
    m().edit = b.dataset.pattern; draw(); changed();
  }));
  $('copyPattern').addEventListener('click', () => {
    const next = BEAT.NAMES[(BEAT.NAMES.indexOf(m().edit) + 1) % BEAT.NAMES.length];
    if (!confirm(`Copy pattern ${m().edit} over pattern ${next}?`)) return;
    m().patterns[next] = JSON.parse(JSON.stringify(pattern()));
    m().edit = next; draw(); changed();
  });
  $('clearPattern').addEventListener('click', () => {
    if (!confirm(`Clear pattern ${m().edit}?`)) return;
    const p = pattern();
    for (const [id] of BEAT.DRUMS) p.drums[id].fill(0);
    p.bass.fill(null);
    p.keys = p.keys.map(() => []);
    draw(); changed();
  });
  $('loopBtn').addEventListener('click', () => { if (loop) stopLoop(); else startLoop(); });
  $('useBeat').addEventListener('click', async () => {
    stopLoop();
    await B.useMachineBeat();
    show('studio');
  });
  $('exportBeat').addEventListener('click', async () => {
    B.say('Exporting beat…');
    const buffer = await BEAT.render(m(), BEAT.parseOrder(m().order), B.buffers, 2);
    B.downloadWav(buffer, 'beat');
    B.say('Beat exported. Check your Downloads or Files.');
  });
  $('tabBeat').addEventListener('click', () => { if (!B.recording()) show('beat'); });
  $('tabStudio').addEventListener('click', () => show('studio'));
  B.onLoad(() => { stopLoop(); draw(); noBeat = false; $('resume').hidden = $('startNew').hidden = true; show('setup'); });
})();
