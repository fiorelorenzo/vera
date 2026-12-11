/** An address the service gave, drawn as a link or sent to only when it is https: anything else is not a place to leave the head for. */
export const httpsUrl = (value: unknown): string | undefined =>
  typeof value === 'string' && /^https:\/\/[^\s"'<>]+$/.test(value) ? value : undefined;

/** Leaves the head for an address (GitHub's own pages). Its own module so a spec can stand in for the navigation. */
export const leaveTo = (address: string): void => {
  window.location.assign(address);
};
