import type { Edit } from './types.ts';

/**
 * Character-level diff with LCS.
 *
 * The returned edit script is meant to be applied *sequentially* to the
 * original string: `delete` removes N code points starting at `index`,
 * `insert` inserts text at `index`, and `index` refers to the string state
 * after the previous edit has already been applied.
 */
export function charDiff(before: string, after: string): Edit[] {
  if (before === after) return [];

  const a = Array.from(before);
  const b = Array.from(after);

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;

  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  if (midA.length === 0 && midB.length === 0) return [];
  if (midA.length === 0) return [{ type: 'insert', index: start, text: midB.join('') }];
  if (midB.length === 0) return [{ type: 'delete', index: start, text: midA.join('') }];

  // Guard against pathological inputs; still produces a valid (if coarse) script.
  if (midA.length * midB.length > 4_000_000) {
    return [
      { type: 'delete', index: start, text: midA.join('') },
      { type: 'insert', index: start, text: midB.join('') },
    ];
  }

  const n = midA.length;
  const m = midB.length;
  const cols = m + 1;
  const dp = new Uint32Array((n + 1) * cols);

  for (let i = n - 1; i >= 0; i--) {
    const row = i * cols;
    const nextRow = (i + 1) * cols;
    for (let j = m - 1; j >= 0; j--) {
      if (midA[i] === midB[j]) {
        dp[row + j] = dp[nextRow + j + 1] + 1;
      } else {
        const skipA = dp[nextRow + j];
        const skipB = dp[row + j + 1];
        dp[row + j] = skipA >= skipB ? skipA : skipB;
      }
    }
  }

  const edits: Edit[] = [];
  let pos = start;
  let pendingDelete = '';
  let pendingInsert = '';

  const flush = () => {
    if (pendingDelete) {
      edits.push({ type: 'delete', index: pos, text: pendingDelete });
      pendingDelete = '';
    }
    if (pendingInsert) {
      edits.push({ type: 'insert', index: pos, text: pendingInsert });
      pos += Array.from(pendingInsert).length;
      pendingInsert = '';
    }
  };

  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (midA[i] === midB[j]) {
      flush();
      pos++;
      i++;
      j++;
    } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
      pendingDelete += midA[i++];
    } else {
      pendingInsert += midB[j++];
    }
  }
  while (i < n) pendingDelete += midA[i++];
  while (j < m) pendingInsert += midB[j++];
  flush();

  return edits;
}

/** Apply a sequential edit script; useful for tests and server-side sanity checks. */
export function applyEdits(text: string, edits: Edit[]): string {
  const chars = Array.from(text);
  for (const edit of edits) {
    if (edit.type === 'delete') {
      chars.splice(edit.index, Array.from(edit.text).length);
    } else {
      chars.splice(edit.index, 0, ...Array.from(edit.text));
    }
  }
  return chars.join('');
}

/** Convert a code-point index to a UTF-16 offset (DOM Range offsets). */
export function codePointToUtf16(text: string, index: number): number {
  if (index <= 0) return 0;
  const chars = Array.from(text);
  if (index >= chars.length) return text.length;
  return chars.slice(0, index).join('').length;
}
