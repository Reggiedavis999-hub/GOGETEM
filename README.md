# GOGETEM Booth

Beat maker, vocal recorder, effects rack and mixer that runs in a web browser.

## Run it on a Windows PC or Mac
1. Unzip the folder.
2. With Python installed, open a terminal in the folder and run `python serve.py` (Mac: `python3 serve.py`).
3. Open `http://localhost:8080` in Chrome, Edge or Safari.

## Run it on iPhone, iPad or Android
Phones only allow the mic on a secure `https://` address, so upload the folder to a web host
(Vercel, Netlify, or your own site) and open that link. Then use "Add to Home Screen".

## Session
1. **Make beat**: build patterns A-D, set the song order, tap "Record over this beat". Or load a beat file.
2. **Connect mic**, pick your interface and input, wear headphones.
3. **Auto-set timing** once per device and interface.
4. Arm a track, hit Record. For a punch-in set IN and OUT first.
5. Open "Mix & effects" for presets, auto-tune and effects.
6. "Fix my vocal" sets level, gate, EQ, de-ess and compression from your take.
   To comp: set IN and OUT around a line, open "Takes", tap "Use IN–OUT" on the best one.
7. Pick a master loudness, then export the mix and stems. "Save project file" is your backup.

## Limits
- It cannot load VST or AU plugins; browsers do not allow it. Effects are built in.
- Auto-tune is applied on playback and export, not in your headphones while you record.
- "Hear myself" has some delay. Use your interface's direct-monitor knob if it has one.
- Songs are saved inside the browser on that one device. Clearing browser data deletes them.
