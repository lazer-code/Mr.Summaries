/**
 * Preprocesses Obsidian-authored Markdown tables so GFM table parsing
 * does not break on constructs supported by Obsidian plugins:
 * - Unescaped pipes (`|`) inside inline/display math (`$...$`, `$$...$$`)
 *   e.g. `| $|x|$ |` -> `| $\|x\|$ |`
 * - Unescaped pipes (`|`) inside wikilinks (`[[Note|alias]]`)
 *   e.g. `| [[Note|alias]] |` -> `| [[Note\|alias]] |`
 */

import { visit } from 'unist-util-visit';

const MATH_PIPE_SENTINEL = '\uE000';

const isTableSeparatorLine = (line: string): boolean => {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  // Strip optional outer pipes and split by unescaped pipes
  const inner = trimmed.replace(/^\|/, '').replace(/\|$/, '');
  const cells = inner.split('|').map((c) => c.trim());
  if (cells.length === 0) return false;
  return cells.every((c) => /^:?-{3,}:?$/.test(c) || /^:?-+:?$/.test(c));
};

const looksLikeTableRow = (line: string): boolean => {
  const trimmed = line.trim();
  if (!trimmed) return false;
  // Must contain at least one pipe
  return trimmed.includes('|');
};

/**
 * Escapes unescaped `|` characters inside math spans (`$...$`, `$$...$$`)
 * and wikilink spans (`[[...]]`) on a single table row line.
 * Leaves code spans (`` `...` ``) and already-escaped `\|` untouched.
 */
const escapePipesInTableRow = (line: string): string => {
  let result = '';
  let i = 0;
  const len = line.length;

  while (i < len) {
    const ch = line[i];

    // Preserve escaped characters as-is (e.g. \| or \$)
    if (ch === '\\' && i + 1 < len) {
      result += ch + line[i + 1];
      i += 2;
      continue;
    }

    // Inline code span: skip until matching backtick fence
    if (ch === '`') {
      let tickCount = 0;
      while (i + tickCount < len && line[i + tickCount] === '`') tickCount++;
      const fence = '`'.repeat(tickCount);
      const closeIdx = line.indexOf(fence, i + tickCount);
      if (closeIdx !== -1) {
        result += line.slice(i, closeIdx + tickCount);
        i = closeIdx + tickCount;
        continue;
      }
      result += fence;
      i += tickCount;
      continue;
    }

    // Wikilink: [[target|alias]] -> [[target\|alias]]
    if (ch === '[' && line[i + 1] === '[') {
      const closeIdx = line.indexOf(']]', i + 2);
      if (closeIdx !== -1) {
        const inner = line.slice(i + 2, closeIdx);
        let escapedInner = '';
        for (let k = 0; k < inner.length; k++) {
          if (inner[k] === '\\' && k + 1 < inner.length) {
            escapedInner += inner[k] + inner[k + 1];
            k++;
          } else if (inner[k] === '|') {
            escapedInner += '\\|';
          } else {
            escapedInner += inner[k];
          }
        }
        result += '[[' + escapedInner + ']]';
        i = closeIdx + 2;
        continue;
      }
    }

    // Math span: $$...$$ or $...$
    if (ch === '$') {
      const isDouble = line[i + 1] === '$';
      const delim = isDouble ? '$$' : '$';
      const start = i + delim.length;

      // Find matching closing delimiter (not escaped)
      let closeIdx = -1;
      for (let j = start; j < len; j++) {
        if (line[j] === '\\' && j + 1 < len) {
          j++;
          continue;
        }
        if (isDouble && line[j] === '$' && line[j + 1] === '$') {
          closeIdx = j;
          break;
        }
        if (!isDouble && line[j] === '$') {
          // Ensure currency-like "$19.60 ... $20.00" isn't mistakenly treated as math
          // if there's whitespace right after opening $ or right before closing $
          const innerStart = line[start];
          const innerEnd = line[j - 1];
          if (j > start && innerStart !== ' ' && innerEnd !== ' ') {
            closeIdx = j;
            break;
          }
        }
      }

      if (closeIdx !== -1) {
        const inner = line.slice(start, closeIdx);
        let escapedInner = '';
        for (let k = 0; k < inner.length; k++) {
          if (inner[k] === '\\' && k + 1 < inner.length) {
            escapedInner += inner[k] + inner[k + 1];
            k++;
          } else if (inner[k] === '|') {
            escapedInner += MATH_PIPE_SENTINEL;
          } else {
            escapedInner += inner[k];
          }
        }
        result += delim + escapedInner + delim;
        i = closeIdx + delim.length;
        continue;
      }
    }

    result += ch;
    i++;
  }

  return result;
};

export function preprocessObsidianTables(markdown: string): string {
  if (!markdown || !markdown.includes('|')) return markdown;

  const lines = markdown.split(/\r?\n/);
  const output: string[] = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // Track fenced code blocks so we never alter their contents
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
      }
      output.push(line);
      i++;
      continue;
    }

    if (inFence) {
      output.push(line);
      i++;
      continue;
    }

    // Detect start of a GFM table: header row + separator row
    if (
      i + 1 < lines.length &&
      looksLikeTableRow(line) &&
      isTableSeparatorLine(lines[i + 1])
    ) {
      output.push(escapePipesInTableRow(line));
      output.push(lines[i + 1]);
      i += 2;
      while (i < lines.length && looksLikeTableRow(lines[i])) {
        output.push(escapePipesInTableRow(lines[i]));
        i++;
      }
      continue;
    }

    output.push(line);
    i++;
  }

  return output.join('\n');
}

/**
 * Remark plugin that restores MATH_PIPE_SENTINEL back to literal `|`
 * inside math (and any fallback text) nodes after remark-gfm splits table rows.
 */
export function remarkRestoreMathPipes() {
  return (tree: any) => {
    visit(tree, (node: any) => {
      if (typeof node?.value === 'string' && node.value.includes(MATH_PIPE_SENTINEL)) {
        node.value = node.value.split(MATH_PIPE_SENTINEL).join('|');
      }
      if (Array.isArray(node?.data?.hChildren)) {
        for (const hChild of node.data.hChildren) {
          if (typeof hChild?.value === 'string' && hChild.value.includes(MATH_PIPE_SENTINEL)) {
            hChild.value = hChild.value.split(MATH_PIPE_SENTINEL).join('|');
          }
        }
      }
    });
  };
}
