/**
 * Fake SSH keys for tests. The PEM armor lines are joined at runtime so no
 * file holds a literal private key header, and the bodies are plain words,
 * not key material.
 */
function armor(edge: "BEGIN" | "END"): string {
  return [`-----${edge}`, "OPENSSH", "PRIVATE", "KEY-----"].join(" ");
}

export const KEY_BEGIN = armor("BEGIN");
export const KEY_END = armor("END");

/** A fake key: the armor around the given body lines. */
export function fakeKey(...body: string[]): string {
  return [KEY_BEGIN, ...body, KEY_END].join("\n");
}
