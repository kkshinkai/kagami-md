/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { ResolvedPos } from 'prosemirror-model';
import { Parser, YAMLFrontMatterSyntax, YAMLScalarSyntax } from '../syntax/index.js';
import type { SourcePiece } from './tree.js';

const yamlParser = new Parser({ target: 'editor' });

/** The node at this position belongs to a key if any enclosing pair uses it in its first slot. */
export function inYAMLKey(at: ResolvedPos): boolean {
  const pair = at.doc.type.schema.nodes.yamlPair;
  for (let depth = at.depth; depth > 0; depth--) {
    if (at.node(depth).type === pair && at.index(depth) === 0) return true;
  }
  return false;
}

/** A scalar inside a collection used as a mapping key still belongs to the key. */
export function isYAMLStringValue(at: ResolvedPos): boolean {
  return at.parent.type === at.doc.type.schema.nodes.yamlScalar && at.parent.attrs.tag === 'string' && !inYAMLKey(at);
}

/** The YAML reader's interpretation of an unquoted scalar field. */
type ScalarTag = 'string' | 'integer' | 'float' | 'boolean' | 'null';

/** One physical line span `[start, end)` inside a YAML block scalar body. */
interface BlockLine {
  readonly start: number;
  readonly end: number;
}

/** Scalar inference belongs to the same YAML reader as file import. */
export function inferYAMLScalar(source: string): ScalarTag {
  if (source.includes('\n') || source.includes('\r')) return 'string';
  const document = yamlParser.parseFile(`---\nvalue: ${source}\n---`).document;
  if (!(document.frontMatter instanceof YAMLFrontMatterSyntax) || document.children.length > 0) return 'string';
  const frontMatterSpelling = document.frontMatter.spelling;
  if (frontMatterSpelling.commentBefore || frontMatterSpelling.trailingComment) return 'string';
  if (document.frontMatter.root.children.length !== 1) return 'string';
  const pair = document.frontMatter.root.children[0]!;
  if (pair.key.spelling.commentBefore || pair.key.spelling.trailingComment) return 'string';
  const value = pair.value;
  if (!(value instanceof YAMLScalarSyntax) || value.spelling.commentBefore || value.spelling.trailingComment) {
    return 'string';
  }
  if (value.tag !== 'string' && value.content !== source) return 'string';
  return value.tag;
}

/** Map a YAML scalar's decoded UTF-16 content to source pieces in `text`. */
export function yamlScalarPieces(scalar: YAMLScalarSyntax, text: string): readonly SourcePiece[] {
  const pieces = deriveScalarPieces(scalar, text);
  let decoded = 0;
  for (const piece of pieces) decoded += piece.length;
  if (decoded === scalar.content.length) return pieces;
  return [fallbackScalarPiece(scalar, text)];
}

/** Compute style-specific source pieces for a YAML scalar before verifying total decoded length. */
function deriveScalarPieces(scalar: YAMLScalarSyntax, text: string): SourcePiece[] {
  switch (scalar.spelling.style) {
    case 'plain': {
      if (!scalar.content.length) return [{ start: scalar.start, end: scalar.start, length: 0 }];
      if (scalar.end - scalar.start === scalar.content.length) {
        return [{ start: scalar.start, end: scalar.end, length: scalar.content.length }];
      }
      return flowScalarPieces(text, scalar.start, scalar.end, 'plain');
    }
    case 'singleQuoted': {
      const innerStart = scalar.start + 1;
      const innerEnd = Math.max(innerStart, scalar.end - 1);
      if (!scalar.content.length) return [{ start: innerStart, end: innerStart, length: 0 }];
      if (innerEnd - innerStart === scalar.content.length) {
        return [{ start: innerStart, end: innerEnd, length: scalar.content.length }];
      }
      return flowScalarPieces(text, innerStart, innerEnd, 'singleQuoted');
    }
    case 'doubleQuoted': {
      const innerStart = scalar.start + 1;
      const innerEnd = Math.max(innerStart, scalar.end - 1);
      if (!scalar.content.length) return [{ start: innerStart, end: innerStart, length: 0 }];
      return flowScalarPieces(text, innerStart, innerEnd, 'doubleQuoted');
    }
    case 'literal':
      return literalBlockScalarPieces(scalar, text);
    case 'folded':
      return foldedBlockScalarPieces(scalar, text);
  }
}

/** Whole-envelope piece used if a malformed input violates expected YAML piece invariants. */
function fallbackScalarPiece(scalar: YAMLScalarSyntax, text: string): SourcePiece {
  switch (scalar.spelling.style) {
    case 'plain':
      return { start: scalar.start, end: scalar.end, length: scalar.content.length };
    case 'singleQuoted':
    case 'doubleQuoted': {
      const innerStart = scalar.start + 1;
      return { start: innerStart, end: Math.max(innerStart, scalar.end - 1), length: scalar.content.length };
    }
    case 'literal':
    case 'folded': {
      const newline = text.indexOf('\n', scalar.start);
      const start = newline >= 0 && newline < scalar.end ? Math.min(newline + 1, scalar.end) : scalar.start;
      return { start, end: scalar.end, length: scalar.content.length };
    }
  }
}

/** Map a flow scalar span `[start, end)` with YAML line folding and quote escapes. */
function flowScalarPieces(
  text: string,
  start: number,
  end: number,
  style: 'plain' | 'singleQuoted' | 'doubleQuoted',
): SourcePiece[] {
  const pieces: SourcePiece[] = [];
  let runStart = start;
  let index = start;
  while (index < end) {
    const code = text.charCodeAt(index);
    if (code === 10) {
      let foldStart = index;
      while (foldStart > runStart && isHorizontalSpace(text.charCodeAt(foldStart - 1))) foldStart--;
      flushPlainRun(pieces, runStart, foldStart);
      let newlines = 0;
      let cursor = index;
      while (cursor < end) {
        const next = text.charCodeAt(cursor);
        if (next === 10) {
          newlines++;
          cursor++;
          continue;
        }
        if (isHorizontalSpace(next)) {
          cursor++;
          continue;
        }
        break;
      }
      const foldedLength = newlines === 1 ? 1 : newlines - 1;
      pieces.push({ start: foldStart, end: cursor, length: foldedLength });
      runStart = cursor;
      index = cursor;
      continue;
    }
    if (style === 'singleQuoted' && code === 39 && index + 1 < end && text.charCodeAt(index + 1) === 39) {
      flushPlainRun(pieces, runStart, index);
      pieces.push({ start: index, end: index + 2, length: 1 });
      index += 2;
      runStart = index;
      continue;
    }
    if (style === 'doubleQuoted' && code === 92 && index + 1 < end) {
      // Flush before an escape so trailing `\ ` escapes are excluded from pre-fold whitespace trimming.
      flushPlainRun(pieces, runStart, index);
      const step = doubleQuotedEscapePiece(text, index, end);
      pieces.push(step);
      index = step.end;
      runStart = index;
      continue;
    }
    index++;
  }
  flushPlainRun(pieces, runStart, end);
  return pieces;
}

/** Decode one backslash escape or continuation break starting at `index` inside a double-quoted scalar. */
function doubleQuotedEscapePiece(text: string, index: number, end: number): SourcePiece {
  const next = text.charCodeAt(index + 1);
  if (next === 10) {
    // Only the escaped break and its immediate continuation indentation collapse to 0 characters;
    // any subsequent newline stays outside so the main loop handles empty-line folding normally.
    let cursor = index + 2;
    while (cursor < end && isHorizontalSpace(text.charCodeAt(cursor))) cursor++;
    return { start: index, end: cursor, length: 0 };
  }
  if (next === 120 && index + 4 <= end) {
    return { start: index, end: index + 4, length: 1 };
  }
  if (next === 117 && index + 6 <= end) {
    return { start: index, end: index + 6, length: 1 };
  }
  if (next === 85 && index + 10 <= end) {
    const codePoint = Number.parseInt(text.slice(index + 2, index + 10), 16);
    const unitCount = codePoint > 0xffff ? 2 : 1;
    return { start: index, end: index + 10, length: unitCount };
  }
  return { start: index, end: index + 2, length: 1 };
}

/** Emit a literal 1-to-1 text piece when non-empty. */
function flushPlainRun(pieces: SourcePiece[], from: number, to: number): void {
  if (to > from) pieces.push({ start: from, end: to, length: to - from });
}

/** Whether a UTF-16 code unit is an ASCII space or horizontal tab. */
function isHorizontalSpace(code: number): boolean {
  return code === 32 || code === 9;
}

/** Partition a YAML literal (`|`) block scalar across physical lines, indent, and trailing chomped breaks. */
function literalBlockScalarPieces(scalar: YAMLScalarSyntax, text: string): SourcePiece[] {
  const { contentStart, lines } = blockScalarLines(scalar, text);
  if (!scalar.content.length || !lines.length) {
    return [{ start: contentStart, end: contentStart, length: 0 }];
  }
  const indent = blockScalarIndent(lines, text, scalar.content);
  const pieces: SourcePiece[] = [];
  let decoded = 0;
  for (const line of lines) {
    if (decoded >= scalar.content.length) break;
    const bodyStart = Math.min(line.end, line.start + indent);
    if (line.end > bodyStart) {
      const take = Math.min(line.end - bodyStart, scalar.content.length - decoded);
      pieces.push({ start: bodyStart, end: bodyStart + take, length: take });
      decoded += take;
    }
    if (decoded < scalar.content.length && line.end < scalar.end) {
      pieces.push({ start: line.end, end: line.end + 1, length: 1 });
      decoded += 1;
    }
  }
  if (!pieces.length) pieces.push({ start: contentStart, end: contentStart, length: 0 });
  return pieces;
}

/** Partition a YAML folded (`>`) block scalar by matching each non-empty content line against decoded text. */
function foldedBlockScalarPieces(scalar: YAMLScalarSyntax, text: string): SourcePiece[] {
  const { contentStart, lines } = blockScalarLines(scalar, text);
  if (!scalar.content.length || !lines.length) {
    return [{ start: contentStart, end: contentStart, length: 0 }];
  }
  const indent = blockScalarIndent(lines, text, scalar.content);
  const pieces: SourcePiece[] = [];
  let decoded = 0;
  let cursor = contentStart;
  for (const line of lines) {
    const sliceStart = Math.min(line.end, line.start + indent);
    if (sliceStart >= line.end) continue;
    const lineText = text.slice(sliceStart, line.end);
    const matchAt = scalar.content.indexOf(lineText, decoded);
    if (matchAt < 0) break;
    if (matchAt > decoded) {
      pieces.push({ start: cursor, end: sliceStart, length: matchAt - decoded });
    }
    pieces.push({ start: sliceStart, end: line.end, length: lineText.length });
    decoded = matchAt + lineText.length;
    cursor = line.end;
  }
  if (decoded < scalar.content.length) {
    pieces.push({ start: cursor, end: scalar.end, length: scalar.content.length - decoded });
  }
  if (!pieces.length) pieces.push({ start: contentStart, end: contentStart, length: 0 });
  return pieces;
}

/** Locate the start offset after the block scalar header newline and split its body lines. */
function blockScalarLines(
  scalar: YAMLScalarSyntax,
  text: string,
): { readonly contentStart: number; readonly lines: BlockLine[]; } {
  const newline = text.indexOf('\n', scalar.start);
  if (newline < 0 || newline >= scalar.end) {
    return { contentStart: scalar.end, lines: [] };
  }
  const contentStart = Math.min(newline + 1, scalar.end);
  const lines: BlockLine[] = [];
  let cursor = contentStart;
  while (cursor < scalar.end) {
    const lineBreak = text.indexOf('\n', cursor);
    const lineEnd = lineBreak >= 0 && lineBreak < scalar.end ? lineBreak : scalar.end;
    lines.push({ start: cursor, end: lineEnd });
    cursor = lineEnd + 1;
  }
  return { contentStart, lines };
}

/** Deduce a block scalar's indentation column from its first non-space source character and decoded content. */
function blockScalarIndent(lines: readonly BlockLine[], text: string, content: string): number {
  for (const line of lines) {
    let pos = line.start;
    while (pos < line.end && text.charCodeAt(pos) === 32) pos++;
    if (pos < line.end) {
      let contentNonSpace = 0;
      while (contentNonSpace < content.length) {
        const ch = content.charCodeAt(contentNonSpace);
        if (ch !== 32 && ch !== 10) break;
        contentNonSpace++;
      }
      let leadingSpaces = 0;
      let back = contentNonSpace - 1;
      while (back >= 0 && content.charCodeAt(back) === 32) {
        leadingSpaces++;
        back--;
      }
      return Math.max(0, (pos - line.start) - leadingSpaces);
    }
  }
  const firstSpaces = lines[0]!.end - lines[0]!.start;
  let contentSpaces = 0;
  while (contentSpaces < content.length && content.charCodeAt(contentSpaces) === 32) contentSpaces++;
  return Math.max(0, firstSpaces - contentSpaces);
}
