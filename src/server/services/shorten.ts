/** Cuts text to at most max characters, the last one being "…". Counts whole characters, so an emoji is never cut in half. */
export function shorten(text: string, max: number): string {
  const characters = [...text];
  return characters.length > max ? `${characters.slice(0, max - 1).join("")}…` : text;
}
