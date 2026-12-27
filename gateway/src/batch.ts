// One account sends for everybody (the faucet treasury). Two transactions built at the same moment carry the same sequence number:
// one lands, the others time out. So its transactions go one at a time, and the payments asked meanwhile leave together in the next.

/** Runs jobs one after the other; a failed job doesn't stop the next. */
export function inTurn() {
  let last: Promise<unknown> = Promise.resolve();
  return <T>(job: () => Promise<T>): Promise<T> => {
    const run = last.catch(() => {}).then(job);
    last = run;
    return run;
  };
}

/** `send` submits several operations as one transaction, all or nothing. If a group is refused, each is tried alone, so that one
 *  bad payment doesn't cost the others theirs; `refused` tells a refusal (nothing was sent) from an unknown outcome. */
export function batcher<Op>(turn: <T>(job: () => Promise<T>) => Promise<T>, send: (ops: Op[]) => Promise<string>, refused: (e: unknown) => boolean, max = 50) {
  type Waiting = { op: Op; ok: (hash: string) => void; ko: (e: unknown) => void };
  const waiting: Waiting[] = [];
  const flush = async () => {
    const group = waiting.splice(0, max);
    if (!group.length) return; // left with an earlier group
    try {
      const hash = await send(group.map((w) => w.op));
      for (const w of group) w.ok(hash);
    } catch (e) {
      if (group.length === 1 || !refused(e)) return group.forEach((w) => w.ko(e));
      for (const w of group) await send([w.op]).then(w.ok, w.ko);
    }
  };
  return (op: Op) =>
    new Promise<string>((ok, ko) => {
      waiting.push({ op, ok, ko });
      void turn(flush);
    });
}
