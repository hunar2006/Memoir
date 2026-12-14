// The v0.2.3 fixture notes are dated early December 2026, and handoffs older than
// seven days drop out of context, so a real clock turns the goldens into a time bomb.
// Shift (not freeze) the clock to just after the fixture so timers still run.
const FIXTURE_NOW = Date.parse("2026-12-08T12:00:00Z");
const RealDate = Date;
const offset = FIXTURE_NOW - RealDate.now();
class FixtureDate extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(RealDate.now() + offset);
    else super(...args);
  }
  static now() {
    return RealDate.now() + offset;
  }
}
globalThis.Date = FixtureDate;
