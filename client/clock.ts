/**
 * A clock time in the reader's zone, such as "17:40", with the weekday when it is not today. Only
 * in the app: the daemon's zone is not the reader's, so texts made there say how long instead
 * (`inTime` in shared/claude-texts.ts).
 */
export function clock(at: number, now: number): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  const sameDay = new Date(now).toDateString() === date.toDateString();
  return sameDay ? time : `${date.toLocaleDateString("en-GB", { weekday: "short" })} ${time}`;
}
