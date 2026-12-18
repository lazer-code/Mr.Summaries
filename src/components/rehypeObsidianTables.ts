/**
 * Rehype plugin that adds support for Obsidian table plugins:
 *
 * 1. Power Tables (`<span class="ptb" ...>`):
 *    - Hoists cell fill (`background` / `background-color`), text `color`,
 *      `text-align`, `font-weight`, `font-style`, and `text-decoration`
 *      from a wrapping `<span class="ptb">` onto the enclosing `<th>`/`<td>`
 *      so fills cover the entire cell cleanly (just like in Obsidian).
 *    - Applies `data-w` column width metadata (e.g. `data-w="286"`) to the
 *      header/column cell.
 *    - Automatically chooses readable contrasting text color when a Power
 *      Tables background is set without an explicit text color.
 *    - Preserves `data-f` formulas as a hover tooltip (`title`).
 *
 * 2. Table Cell Markdown (Marshall):
 *    - Renders block-level Markdown inside `<th>`/`<td>` cells separated by
 *      `<br>`: headings (`#`–`######`), bullet lists (`-`/`*`/`+`, nested),
 *      numbered lists (`1.`, nested), blockquotes (`>`), horizontal rules
 *      (`---`/`***`/`___`), and fenced code blocks (`` ```lang<br>...<br>``` ``).
 *    - Leaves plain inline-only cells completely untouched.
 *
 * 3. RTL Support (esm):
 *    - Detects Hebrew/Arabic content inside tables and sets `dir="rtl"`
 *      automatically when no explicit `dir` is set.
 *    - Converts GFM `align` attributes into explicit inline `text-align`
 *      styles so typography resets cannot override column alignment.
 */

import { visit } from 'unist-util-visit';

type HastNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, any>;
  children?: HastNode[];
};

const RTL_CHAR_REGEX = /[\u0590-\u05FF\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/;

const parseStyleString = (styleStr?: unknown): Record<string, string> => {
  const map: Record<string, string> = {};
  if (typeof styleStr !== 'string' || !styleStr.trim()) return map;
  styleStr.split(';').forEach((decl) => {
    const colonIdx = decl.indexOf(':');
    if (colonIdx === -1) return;
    const prop = decl.slice(0, colonIdx).trim().toLowerCase();
    const val = decl.slice(colonIdx + 1).trim();
    if (prop && val) {
      map[prop] = val;
    }
  });
  return map;
};

const serializeStyleMap = (map: Record<string, string>): string => {
  return Object.entries(map)
    .filter(([, v]) => Boolean(v))
    .map(([k, v]) => `${k}:${v}`)
    .join(';');
};

const parseRgb = (colorStr: string): [number, number, number] | null => {
  const trimmed = colorStr.trim().toLowerCase();

  // #RGB or #RGBA
  const shortHex = trimmed.match(/^#([0-9a-f]{3})[0-9a-f]?$/);
  if (shortHex) {
    const h = shortHex[1];
    return [
      parseInt(h[0] + h[0], 16),
      parseInt(h[1] + h[1], 16),
      parseInt(h[2] + h[2], 16),
    ];
  }

  // #RRGGBB or #RRGGBBAA
  const longHex = trimmed.match(/^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/);
  if (longHex) {
    const h = longHex[1];
    return [
      parseInt(h.slice(0, 2), 16),
      parseInt(h.slice(2, 4), 16),
      parseInt(h.slice(4, 6), 16),
    ];
  }

  // rgb(r, g, b) / rgba(r, g, b, a)
  const rgbMatch = trimmed.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/);
  if (rgbMatch) {
    return [
      Math.round(parseFloat(rgbMatch[1])),
      Math.round(parseFloat(rgbMatch[2])),
      Math.round(parseFloat(rgbMatch[3])),
    ];
  }

  return null;
};

const getContrastColor = (bgColor: string): string | null => {
  const rgb = parseRgb(bgColor);
  if (!rgb) return null;
  const [r, g, b] = rgb.map((c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance > 0.45 ? '#1A1A1F' : '#F4F4F5';
};

const isPtbSpan = (node: HastNode): boolean => {
  if (node.type !== 'element' || node.tagName !== 'span') return false;
  const cls = node.properties?.className;
  if (Array.isArray(cls)) return cls.includes('ptb');
  if (typeof cls === 'string') return cls.split(/\s+/).includes('ptb');
  return false;
};

const isWhitespaceText = (node: HastNode): boolean => {
  return node.type === 'text' && (!node.value || node.value.trim() === '');
};

const getClassList = (node: HastNode): string[] => {
  const cls = node.properties?.className;
  if (Array.isArray(cls)) return cls.map(String);
  if (typeof cls === 'string') return cls.split(/\s+/).filter(Boolean);
  return [];
};

const addClassName = (node: HastNode, className: string) => {
  node.properties = node.properties || {};
  const list = getClassList(node);
  if (!list.includes(className)) {
    list.push(className);
  }
  node.properties.className = list;
};

const extractPlainTextIgnoringMath = (node: HastNode): string => {
  if (node.type === 'text') return node.value || '';
  if (node.type !== 'element') return '';
  const cls = getClassList(node);
  if (cls.includes('katex') || cls.includes('katex-mathml') || cls.includes('katex-html')) {
    return '';
  }
  if (!node.children) return '';
  return node.children.map(extractPlainTextIgnoringMath).join(' ');
};

const isFencedCodeInsideCell = (node: HastNode): { lang: string; code: string } | null => {
  if (node.type !== 'element' || node.tagName !== 'code') return null;
  if (!node.children || node.children.length === 0) return null;
  const text = node.children
    .map((c) => {
      if (c.type === 'text') return c.value || '';
      if (c.type === 'element' && c.tagName === 'br') return '\n';
      return '';
    })
    .join('');

  // GFM turns ```lang<br>code<br>``` in a table cell into <code>lang<br>code<br></code>
  if (!/<br\s*\/?>/i.test(text) && !text.includes('\n')) return null;

  const normalized = text.replace(/<br\s*\/?>/gi, '\n');
  const firstNl = normalized.indexOf('\n');
  if (firstNl === -1) return null;

  const firstLine = normalized.slice(0, firstNl).trim();
  const rest = normalized.slice(firstNl + 1).replace(/\n$/, '');

  // Treat as fenced code block when the first line is a simple language tag or empty
  if (firstLine === '' || /^[a-zA-Z0-9_+#-]+$/.test(firstLine)) {
    return { lang: firstLine, code: rest };
  }
  return { lang: '', code: normalized.replace(/\n$/, '') };
};

const upgradeCodeBlocksInCell = (children: HastNode[]): HastNode[] => {
  return children.map((child) => {
    const fenced = isFencedCodeInsideCell(child);
    if (fenced) {
      return {
        type: 'element',
        tagName: 'pre',
        properties: { className: ['tcm-pre'] },
        children: [
          {
            type: 'element',
            tagName: 'code',
            properties: fenced.lang ? { className: [`language-${fenced.lang}`] } : {},
            children: [{ type: 'text', value: fenced.code }],
          },
        ],
      };
    }
    return child;
  });
};

const splitChildrenOnBr = (children: HastNode[]): HastNode[][] => {
  const lines: HastNode[][] = [[]];
  for (const child of children) {
    if (child.type === 'element' && child.tagName === 'br') {
      lines.push([]);
    } else if (child.type === 'text' && child.value && child.value.includes('\n')) {
      const parts = child.value.split('\n');
      parts.forEach((part, idx) => {
        if (idx > 0) lines.push([]);
        if (part.length > 0) {
          lines[lines.length - 1].push({ type: 'text', value: part });
        }
      });
    } else {
      lines[lines.length - 1].push(child);
    }
  }
  return lines;
};

const getLeadingText = (lineNodes: HastNode[]): string => {
  if (lineNodes.length === 0) return '';
  const first = lineNodes[0];
  if (first.type === 'text') return first.value || '';
  return '';
};

const stripLeadingFromLine = (lineNodes: HastNode[], count: number): HastNode[] => {
  if (lineNodes.length === 0) return [];
  const first = lineNodes[0];
  if (first.type !== 'text') return lineNodes;
  const remaining = (first.value || '').slice(count);
  const rest = lineNodes.slice(1);
  if (remaining.length > 0) {
    return [{ ...first, value: remaining }, ...rest];
  }
  return rest;
};

const isLineEmpty = (lineNodes: HastNode[]): boolean => {
  return lineNodes.every(isWhitespaceText);
};

const isHorizontalRuleLine = (lineNodes: HastNode[]): boolean => {
  if (lineNodes.length !== 1 || lineNodes[0].type !== 'text') return false;
  return /^\s*(?:---+|\*\*\*+|___+)\s*$/.test(lineNodes[0].value || '');
};

const matchHeadingLine = (lineNodes: HastNode[]): { level: number; content: HastNode[] } | null => {
  const lead = getLeadingText(lineNodes);
  const m = lead.match(/^(\s{0,3})(#{1,6})\s+/);
  if (!m) return null;
  return {
    level: m[2].length,
    content: stripLeadingFromLine(lineNodes, m[0].length),
  };
};

const matchListLine = (
  lineNodes: HastNode[]
): { ordered: boolean; indent: number; content: HastNode[] } | null => {
  const lead = getLeadingText(lineNodes);
  const ulMatch = lead.match(/^(\s*)([-*+])\s+/);
  if (ulMatch) {
    return {
      ordered: false,
      indent: ulMatch[1].replace(/\t/g, '  ').length,
      content: stripLeadingFromLine(lineNodes, ulMatch[0].length),
    };
  }
  const olMatch = lead.match(/^(\s*)(\d+)\.\s+/);
  if (olMatch) {
    return {
      ordered: true,
      indent: olMatch[1].replace(/\t/g, '  ').length,
      content: stripLeadingFromLine(lineNodes, olMatch[0].length),
    };
  }
  return null;
};

const matchBlockquoteLine = (lineNodes: HastNode[]): HastNode[] | null => {
  const lead = getLeadingText(lineNodes);
  const m = lead.match(/^(\s{0,3})>\s?/);
  if (!m) return null;
  return stripLeadingFromLine(lineNodes, m[0].length);
};

const hasBlockMarkdownInLines = (lines: HastNode[][]): boolean => {
  return lines.some(
    (line) =>
      matchHeadingLine(line) !== null ||
      matchListLine(line) !== null ||
      matchBlockquoteLine(line) !== null ||
      isHorizontalRuleLine(line) ||
      line.some((n) => n.type === 'element' && n.tagName === 'pre')
  );
};

const buildNestedList = (
  items: { ordered: boolean; indent: number; content: HastNode[] }[]
): HastNode[] => {
  const rootLists: HastNode[] = [];
  const stack: { list: HastNode; indent: number; ordered: boolean; lastLi: HastNode | null }[] = [];

  for (const item of items) {
    // Pop deeper levels
    while (stack.length > 0 && stack[stack.length - 1].indent > item.indent) {
      stack.pop();
    }

    const top = stack[stack.length - 1];
    if (!top) {
      const list: HastNode = {
        type: 'element',
        tagName: item.ordered ? 'ol' : 'ul',
        properties: {},
        children: [],
      };
      const li: HastNode = {
        type: 'element',
        tagName: 'li',
        properties: {},
        children: item.content,
      };
      list.children!.push(li);
      rootLists.push(list);
      stack.push({ list, indent: item.indent, ordered: item.ordered, lastLi: li });
    } else if (item.indent > top.indent && top.lastLi) {
      const subList: HastNode = {
        type: 'element',
        tagName: item.ordered ? 'ol' : 'ul',
        properties: {},
        children: [],
      };
      const li: HastNode = {
        type: 'element',
        tagName: 'li',
        properties: {},
        children: item.content,
      };
      subList.children!.push(li);
      top.lastLi.children = top.lastLi.children || [];
      top.lastLi.children.push(subList);
      stack.push({ list: subList, indent: item.indent, ordered: item.ordered, lastLi: li });
    } else if (top.ordered !== item.ordered) {
      stack.pop();
      const parent = stack[stack.length - 1];
      const list: HastNode = {
        type: 'element',
        tagName: item.ordered ? 'ol' : 'ul',
        properties: {},
        children: [],
      };
      const li: HastNode = {
        type: 'element',
        tagName: 'li',
        properties: {},
        children: item.content,
      };
      list.children!.push(li);
      if (parent && parent.lastLi) {
        parent.lastLi.children = parent.lastLi.children || [];
        parent.lastLi.children.push(list);
      } else {
        rootLists.push(list);
      }
      stack.push({ list, indent: item.indent, ordered: item.ordered, lastLi: li });
    } else {
      const li: HastNode = {
        type: 'element',
        tagName: 'li',
        properties: {},
        children: item.content,
      };
      top.list.children!.push(li);
      top.lastLi = li;
    }
  }

  return rootLists;
};

const transformTableCellMarkdown = (cell: HastNode) => {
  if (!cell.children || cell.children.length === 0) return;

  // Upgrade any ```lang<br>code<br>``` parsed as inline <code> into <pre><code>
  const upgradedChildren = upgradeCodeBlocksInCell(cell.children);
  const hasPre = upgradedChildren.some((n) => n.type === 'element' && n.tagName === 'pre');
  const hasBr = upgradedChildren.some(
    (n) =>
      (n.type === 'element' && n.tagName === 'br') ||
      (n.type === 'text' && n.value?.includes('\n'))
  );

  // Fast path: leave normal inline-only cells untouched
  if (!hasPre && !hasBr) {
    // Still check single-line heading, hr, list, or blockquote
    const singleLines = splitChildrenOnBr(upgradedChildren);
    if (!hasBlockMarkdownInLines(singleLines)) {
      cell.children = upgradedChildren;
      return;
    }
  }

  const lines = splitChildrenOnBr(upgradedChildren);
  if (!hasBlockMarkdownInLines(lines)) {
    cell.children = upgradedChildren;
    return;
  }

  const blocks: HastNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Skip empty separator lines
    if (isLineEmpty(line)) {
      i++;
      continue;
    }

    // Fenced <pre> block standing alone on a line
    if (line.length === 1 && line[0].type === 'element' && line[0].tagName === 'pre') {
      blocks.push(line[0]);
      i++;
      continue;
    }

    // Horizontal rule
    if (isHorizontalRuleLine(line)) {
      blocks.push({ type: 'element', tagName: 'hr', properties: {}, children: [] });
      i++;
      continue;
    }

    // Heading
    const heading = matchHeadingLine(line);
    if (heading) {
      blocks.push({
        type: 'element',
        tagName: `h${heading.level}`,
        properties: {},
        children: heading.content,
      });
      i++;
      continue;
    }

    // List (gather consecutive list items)
    const firstListItem = matchListLine(line);
    if (firstListItem) {
      const items = [firstListItem];
      i++;
      while (i < lines.length) {
        const nextItem = matchListLine(lines[i]);
        if (nextItem) {
          items.push(nextItem);
          i++;
        } else {
          break;
        }
      }
      blocks.push(...buildNestedList(items));
      continue;
    }

    // Blockquote (gather consecutive > lines)
    const firstQuote = matchBlockquoteLine(line);
    if (firstQuote !== null) {
      const quoteChildren: HastNode[] = [...firstQuote];
      i++;
      while (i < lines.length) {
        const nextQuote = matchBlockquoteLine(lines[i]);
        if (nextQuote !== null) {
          quoteChildren.push({ type: 'element', tagName: 'br', properties: {}, children: [] });
          quoteChildren.push(...nextQuote);
          i++;
        } else {
          break;
        }
      }
      blocks.push({
        type: 'element',
        tagName: 'blockquote',
        properties: {},
        children: quoteChildren,
      });
      continue;
    }

    // Regular paragraph (gather consecutive plain lines until a block/blank line)
    const paraChildren: HastNode[] = [...line];
    i++;
    while (i < lines.length) {
      const nextLine = lines[i];
      if (
        isLineEmpty(nextLine) ||
        isHorizontalRuleLine(nextLine) ||
        matchHeadingLine(nextLine) !== null ||
        matchListLine(nextLine) !== null ||
        matchBlockquoteLine(nextLine) !== null ||
        (nextLine.length === 1 && nextLine[0].type === 'element' && nextLine[0].tagName === 'pre')
      ) {
        break;
      }
      paraChildren.push({ type: 'element', tagName: 'br', properties: {}, children: [] });
      paraChildren.push(...nextLine);
      i++;
    }
    blocks.push({
      type: 'element',
      tagName: 'p',
      properties: {},
      children: paraChildren,
    });
  }

  cell.children = blocks;
  addClassName(cell, 'tcm-cell');
};

const applyPowerTablesToCell = (cell: HastNode): { width?: number } => {
  cell.properties = cell.properties || {};
  const cellStyle = parseStyleString(cell.properties.style);
  let width: number | undefined;

  // Convert GFM HTML align attribute to explicit inline text-align
  if (typeof cell.properties.align === 'string') {
    if (!cellStyle['text-align']) {
      cellStyle['text-align'] = cell.properties.align.toLowerCase();
    }
    delete cell.properties.align;
  }

  const children = cell.children || [];
  const meaningfulChildren = children.filter((c) => !isWhitespaceText(c));

  // Case 1: The cell is wrapped in a single <span class="ptb" ...>...</span>
  if (meaningfulChildren.length === 1 && isPtbSpan(meaningfulChildren[0])) {
    const ptb = meaningfulChildren[0];
    const ptbProps = ptb.properties || {};
    const ptbStyle = parseStyleString(ptbProps.style);

    // Column width (data-w / dataW)
    const rawW = ptbProps.dataW ?? ptbProps['data-w'];
    if (rawW !== undefined && rawW !== '') {
      const parsedW = parseFloat(String(rawW));
      if (!Number.isNaN(parsedW) && parsedW > 0) {
        width = parsedW;
      }
    }

    // Hoist fill background onto the entire cell
    const bg = ptbStyle['background-color'] || ptbStyle['background'];
    if (bg) {
      cellStyle['background-color'] = bg;
      cell.properties['data-ptb-bg'] = 'true';
    }

    // Hoist text color (or auto-contrast when bg is set without explicit color)
    if (ptbStyle['color']) {
      cellStyle['color'] = ptbStyle['color'];
      cell.properties['data-ptb-color'] = 'true';
    } else if (bg) {
      const autoColor = getContrastColor(bg);
      if (autoColor) {
        cellStyle['color'] = autoColor;
        cell.properties['data-ptb-color'] = 'true';
      }
    }

    // Hoist text alignment and font styling
    for (const prop of ['text-align', 'font-weight', 'font-style', 'text-decoration']) {
      if (ptbStyle[prop]) {
        cellStyle[prop] = ptbStyle[prop];
      }
    }

    // Preserve Power Tables formula as subtle tooltip if present
    const formula = ptbProps.dataF ?? ptbProps['data-f'];
    if (typeof formula === 'string' && formula.trim() && !cell.properties.title) {
      cell.properties.title = formula;
    }

    // Unwrap the ptb span so its contents sit cleanly inside the filled cell
    cell.children = ptb.children || [];
  } else {
    // Case 2: Multiple ptb spans or mixed content; keep inline styles inline,
    // still extract any column width metadata from ptb spans.
    for (const child of meaningfulChildren) {
      if (isPtbSpan(child)) {
        const ptbProps = child.properties || {};
        const rawW = ptbProps.dataW ?? ptbProps['data-w'];
        if (rawW !== undefined && rawW !== '') {
          const parsedW = parseFloat(String(rawW));
          if (!Number.isNaN(parsedW) && parsedW > 0) {
            width = parsedW;
          }
        }
        const ptbStyle = parseStyleString(ptbProps.style);
        const bg = ptbStyle['background-color'] || ptbStyle['background'];
        if (bg && !ptbStyle['color']) {
          const autoColor = getContrastColor(bg);
          if (autoColor) {
            ptbStyle['color'] = autoColor;
            ptbProps.style = serializeStyleMap(ptbStyle);
          }
        }
      }
    }
  }

  const finalStyle = serializeStyleMap(cellStyle);
  if (finalStyle) {
    cell.properties.style = finalStyle;
  }

  return { width };
};

export default function rehypeObsidianTables() {
  return (tree: HastNode) => {
    visit(tree, 'element', (node: HastNode) => {
      if (node.tagName !== 'table') return;

      node.properties = node.properties || {};
      addClassName(node, 'obsidian-table');

      // Auto-detect RTL direction for tables (mirrors Obsidian RTL Support plugin)
      if (!node.properties.dir) {
        const plainText = extractPlainTextIgnoringMath(node);
        if (RTL_CHAR_REGEX.test(plainText)) {
          node.properties.dir = 'rtl';
        }
      }

      // Track column widths declared by Power Tables `data-w` attributes
      const colWidths: Record<number, number> = {};

      // Walk rows inside thead/tbody/tfoot
      visit(node, 'element', (row: HastNode) => {
        if (row.tagName !== 'tr' || !row.children) return;
        let colIndex = 0;

        for (const cell of row.children) {
          if (cell.type !== 'element' || (cell.tagName !== 'th' && cell.tagName !== 'td')) {
            continue;
          }

          const { width } = applyPowerTablesToCell(cell);
          if (width !== undefined) {
            colWidths[colIndex] = Math.max(colWidths[colIndex] || 0, width);
          }

          // Render block-level markdown inside cells (Table Cell Markdown plugin)
          transformTableCellMarkdown(cell);

          const colSpan = Number(cell.properties?.colSpan || 1);
          colIndex += Number.isNaN(colSpan) ? 1 : colSpan;
        }
      });

      // Apply tracked column widths to header cells (and colgroup)
      if (Object.keys(colWidths).length > 0) {
        visit(node, 'element', (row: HastNode) => {
          if (row.tagName !== 'tr' || !row.children) return;
          let colIndex = 0;
          for (const cell of row.children) {
            if (cell.type !== 'element' || (cell.tagName !== 'th' && cell.tagName !== 'td')) {
              continue;
            }
            const w = colWidths[colIndex];
            if (w && cell.tagName === 'th') {
              cell.properties = cell.properties || {};
              const style = parseStyleString(cell.properties.style);
              style['width'] = `${w}px`;
              style['min-width'] = `${w}px`;
              cell.properties.style = serializeStyleMap(style);
            }
            const colSpan = Number(cell.properties?.colSpan || 1);
            colIndex += Number.isNaN(colSpan) ? 1 : colSpan;
          }
        });
      }
    });
  };
}
