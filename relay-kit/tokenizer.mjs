import { getEncoding } from 'js-tiktoken';

// The local counter treats user input as ordinary text, including special-token syntax.
const encoder = getEncoding('o200k_base');
export function countPiece(text) {
  return encoder.encode(text, [], []).length;
}
