import confetti from 'canvas-confetti';

const reduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const COLORS = ['#b3261e', '#e9c46a', '#1f6b4a', '#f4ede1', '#d23a2f'];

export function burst() {
  if (reduced()) return;
  confetti({ particleCount: 110, spread: 75, origin: { y: 0.55 }, colors: COLORS, disableForReducedMotion: true });
}

export function celebrate() {
  if (reduced()) return;
  const end = Date.now() + 1400;
  (function frame() {
    confetti({ particleCount: 4, angle: 60, spread: 60, origin: { x: 0 }, colors: COLORS, disableForReducedMotion: true });
    confetti({ particleCount: 4, angle: 120, spread: 60, origin: { x: 1 }, colors: COLORS, disableForReducedMotion: true });
    if (Date.now() < end) requestAnimationFrame(frame);
  })();
}
