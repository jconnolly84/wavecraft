# WaveCraft

**Record and edit sound in your browser.** WaveCraft is a free, multi-track audio recorder and editor for schools. Record voice-overs, podcasts and radio adverts, edit them on a timeline, add effects and export an MP3.

**Use it here:** https://jconnolly84.github.io/wavecraft/

Everything runs on your own computer. Your recordings are never uploaded.

## What it can do

- **Record** from any microphone, with a 3, 2, 1 count-in, a level meter and a microphone check. You hear your other tracks while you record, and WaveCraft lines the recording up with them.
- **Multi-track timeline**: as many tracks as you like, each with volume, left/right balance, Mute and Solo.
- **Edit**: cut, copy, paste, delete, silence, trim, split and duplicate. Drag clips to move them (even onto another track), drag their edges to trim them and drag the dots to fade in or out. Undo and redo everything.
- **Effects** with Preview: amplify, normalise, fades, even out the volume, noise reduction, remove rumble, shorten long silences, speed, tempo, pitch, reverse, echo, reverb, bass/middle/treble, and voice effects (robot, telephone, megaphone, chipmunk, deep voice, underwater).
- **Music under voice**: turns the music down automatically whenever someone is talking.
- **Sounds**: add silence, a tone, a beep (to bleep out a word) or noise.
- **Templates**: Voice-over, Podcast and Radio advert.
- **Import** MP3, WAV, M4A, OGG and the sound from MP4 videos (button or drag and drop).
- **Export** MP3 or WAV, of everything or just the selection.
- **Save project** as a `.wavecraft` file to carry on later, plus an automatic recovery copy in the browser.

## Keyboard shortcuts

| Key | Does |
| --- | --- |
| Space | Play / pause |
| R | Record / stop |
| Home / End | Go to the start / end |
| L | Loop the selection |
| Ctrl+Z / Ctrl+Y | Undo / redo |
| Ctrl+X / C / V | Cut / copy / paste |
| Delete | Delete the selection |
| Ctrl+A | Select everything |
| Ctrl+I | Split |
| Ctrl+D | Duplicate onto a new track |
| Ctrl+L / Ctrl+T | Silence / trim |
| Ctrl+S | Save project |
| Ctrl+1 / Ctrl+3 | Zoom in / out |
| Ctrl+E / Ctrl+F | Zoom to the selection / fit everything |

## For developers

Built with TypeScript, Vite and the browser's Web Audio API (no framework).

```
npm install
npm run dev      # http://localhost:5193
npm run build    # into dist/
```

Pushing to `main` builds and publishes the site with GitHub Actions.

Libraries: [JSZip](https://stuk.github.io/jszip/) (project files) and [lamejs](https://github.com/breezystack/lamejs) (MP3 export, LGPL-3.0, loaded as its own file). Their licences are in `public/licences.txt`.

## Licence

MIT © James Connolly (iMedia Genius). See [LICENSE](LICENSE).
