interface Schedule {
  timeZone: string;
  digest: string | null;
  quietStart: string;
  quietEnd: string;
  groupSeconds: number;
}

function quiet(time: string, { quietStart:start, quietEnd:end }: Schedule): boolean {
  // All settings and clock values use zero-padded 24-hour HH:mm.
  return start < end ? time >= start && time < end : start > end && (time >= start || time < end);
}

export function planDelivery(now: Date, schedule: Schedule, immediateRestock: boolean) {
  const { timeZone, digest, groupSeconds } = schedule;
  const plan = (at: Date, mode: string) => ({deliverAt:at.toISOString(), mode, timeZone});
  if (immediateRestock) return plan(now,'immediate-restock');

  const formatter = new Intl.DateTimeFormat('en-GB', { timeZone, hourCycle:'h23', hour:'2-digit', minute:'2-digit' });
  const clock = (date: Date) => formatter.format(date);
  const grouped = new Date(now.getTime() + groupSeconds * 1000);
  const held = quiet(clock(now),schedule);
  if (!digest && !held && !quiet(clock(grouped),schedule)) return plan(grouped,groupSeconds ? 'grouped' : 'immediate');

  // Walk real minutes, including DST gaps and repeated hours. Once the digest
  // minute occurs, hold it until the first allowed minute, even across midnight.
  const from = digest || held ? now : grouped;
  let waiting = !digest;
  const start = (Math.floor(from.getTime()/60000)+1)*60000;
  for (let minute=0; minute<3*1440; minute++) {
    const at = new Date(start+minute*60000);
    const time = clock(at);
    if (time === digest) waiting=true;
    if (waiting && !quiet(time,schedule)) return plan(at,digest ? 'digest' : 'after-quiet-hours');
  }
  throw new Error('No delivery time is available for this schedule.');
}
