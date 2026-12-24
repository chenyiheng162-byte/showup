// Turns the screens saved by `FRAMES=frames.json npm run test:host` into a video. Needs ffmpeg.
// node test/film.mjs frames.json dist/demo.mp4
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [input, output] = process.argv.slice(2);
const frames = JSON.parse(readFileSync(input, 'utf8'));
const dir = mkdtempSync(join(tmpdir(), 'film-'));
try {
  const list = frames.map(({ seconds, png }, i) => {
    writeFileSync(join(dir, `${i}.png`), Buffer.from(png, 'base64'));
    return `file '${i}.png'\nduration ${seconds}`;
  });
  // ffmpeg versions differ on the last duration: name the file again, then cut at the total.
  writeFileSync(join(dir, 'list.txt'), `${list.join('\n')}\nfile '${frames.length - 1}.png'\n`);
  execFileSync(process.env.FFMPEG || 'ffmpeg', ['-v', 'error', '-y', '-f', 'concat', '-i', join(dir, 'list.txt'),
    '-vf', 'scale=630:-2,fps=10,format=yuv420p', '-c:v', 'libx264', '-crf', '20', '-movflags', '+faststart', '-t', String(frames.reduce((n, f) => n + f.seconds, 0)), '-map_metadata', '-1', output], { stdio: 'inherit' });
} finally {
  rmSync(dir, { recursive: true, force: true });
}
