/**
 * ASCII string operations, for the places specs ask for them rather than Unicode's.
 */

/**
 * Lowercase ASCII letters only.
 *
 * @param input - The string.
 * @returns The string with A-Z mapped to a-z.
 */
export function asciiLowercase(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const unit = input.charCodeAt(i);
    out += unit >= 0x41 && unit <= 0x5a ? String.fromCodePoint(unit + 0x20) : input.charAt(i);
  }
  return out;
}
