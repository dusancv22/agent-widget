/**
 * Notification sounds, synthesised with the Web Audio API so the app ships no audio files.
 * Two sounds only: one when an agent needs the user, one when an agent finishes.
 */

let context: AudioContext | undefined;

function audio(): AudioContext | undefined {
  try {
    context ??= new AudioContext();
    if (context.state === 'suspended') void context.resume();
    return context;
  } catch {
    return undefined;
  }
}

/** Plays one soft sine note. `start` is the delay in seconds from now. */
function note(frequency: number, start: number, length: number, volume: number): void {
  const ctx = audio();
  if (!ctx) return;
  const at = ctx.currentTime + start;
  const oscillator = ctx.createOscillator();
  const gain = ctx.createGain();
  oscillator.type = 'sine';
  oscillator.frequency.value = frequency;
  gain.gain.setValueAtTime(0, at);
  gain.gain.linearRampToValueAtTime(volume, at + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + length);
  oscillator.connect(gain).connect(ctx.destination);
  oscillator.start(at);
  oscillator.stop(at + length + 0.02);
}

/** Two rising notes: an agent is blocked and waiting for the user. */
export function playAttention(): void {
  note(660, 0, 0.22, 0.16);
  note(880, 0.14, 0.3, 0.16);
}

/** One low, short note: an agent finished its turn. */
export function playDone(): void {
  note(523, 0, 0.35, 0.11);
}
