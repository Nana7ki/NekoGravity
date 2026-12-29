// All public inputs are targets or impulses, never integrated time steps.
export const clamp = (x, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));
export const smooth = (a, b, x) => {
  const t = clamp((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
export const STEP = 1 / 120;

export class Spring {
  constructor(hz, limit = 1, damping = 1) {
    this.w = 2 * Math.PI * hz;
    this.limit = limit;
    this.damping = damping;
    this.x = this.v = 0;
  }
  impulse(speed) {
    if (Number.isFinite(speed)) this.v += clamp(speed, -this.limit * this.w, this.limit * this.w);
  }
  step(target) {
    const { w, limit, x } = this;
    const ratio = Math.abs(x) / limit;
    const wall = smooth(.72, 1, ratio);
    const goal = Number.isFinite(target) ? clamp(target, -limit, limit) : 0;
    // Raise stiffness progressively near the stop. Approach critical damping
    // there even on bouncy channels. Only outward velocity is absorbed.
    const omega = w * (1 + .55 * wall);
    const damping = this.damping + (1 - this.damping) * wall;
    const acceleration = omega ** 2 * (goal - x) - 2 * damping * omega * this.v;
    this.v = clamp(this.v + acceleration * STEP, -w * limit, w * limit);
    if (this.v * x > 0) this.v *= 1 - .34 * wall;
    this.x = clamp(x + this.v * STEP, -limit, limit);
    return this.x;
  }
}

export class FixedClock {
  remainder = 0;
  advance(seconds, tick) {
    if (!Number.isFinite(seconds)) return;
    this.remainder += clamp(seconds, 0, .1);
    while (this.remainder + 1e-10 >= STEP) {
      tick(STEP);
      this.remainder -= STEP;
    }
  }
}
