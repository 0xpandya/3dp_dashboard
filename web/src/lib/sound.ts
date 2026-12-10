// Short "ding" for new requests, synthesised with WebAudio (no audio file to download).
// Browsers only allow sound after a user gesture, so the admin taps "Sound on" once.
let ctx: AudioContext | null = null;

export function unlockSound(): boolean {
  try {
    ctx = ctx || new AudioContext();
    if (ctx.state === "suspended") void ctx.resume();
    return true;
  } catch {
    return false;
  }
}

export function soundEnabled(): boolean {
  return localStorage.getItem("qp_sound") === "1" && !!ctx;
}

export function ding() {
  if (!ctx || localStorage.getItem("qp_sound") !== "1") return;
  const t = ctx.currentTime;
  for (const [i, f] of [880, 1320].entries()) {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.frequency.value = f;
    o.type = "sine";
    g.gain.setValueAtTime(0.0001, t + i * 0.15);
    g.gain.exponentialRampToValueAtTime(0.3, t + i * 0.15 + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.15 + 0.35);
    o.connect(g).connect(ctx.destination);
    o.start(t + i * 0.15);
    o.stop(t + i * 0.15 + 0.4);
  }
  navigator.vibrate?.(150);
}
