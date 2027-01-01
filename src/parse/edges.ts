/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { ATXHeadingSyntax, BlockQuoteSyntax, type BlockSyntax, BulletListSyntax, CalloutSyntax, ExpressionBlockSyntax, FencedCodeBlockSyntax, FootnoteDefinitionSyntax, FrontMatterSyntax, HTMLBlockSyntax, HTMLTagBlockSyntax, IndentedCodeBlockSyntax, LinkReferenceDefinitionSyntax, ListItemSyntax, MathBlockSyntax, OrderedListSyntax, ParagraphSyntax, SetextHeadingSyntax, TableSyntax, ThematicBreakSyntax } from '../syntax/index.js';
import { after } from '../unparse/frames.js';
import { frontMatterFence, opensAfterMarker } from '../unparse/markers.js';
import { Closing, type ListPattern, type Opening, type Unparsed } from '../unparse/unparsed.js';

/** Edges belong to the body read from the file, before editor spelling can change. */
export function readBody(node: BlockSyntax | FrontMatterSyntax, text: string, pattern: ListPattern | null = null): Unparsed {
  const body = text.slice(node.bodyStart, node.bodyEnd);
  let first = readOpening(node);
  // A first line that can stand at the start of a file records the front matter fence it is.
  if (
    first && (node instanceof ThematicBreakSyntax || node instanceof ParagraphSyntax ||
      node instanceof SetextHeadingSyntax)
  )
    first = { ...first, frontMatter: frontMatterFence(body) };
  return { body, opening: first, closing: readClosing(node, 0, pattern) };
}

/** Follow only first children. Asking them for both edges would double the
 * work at every level of a chain of single-child containers. */
function readOpening(node: BlockSyntax | FrontMatterSyntax): Opening | null {
  if (node instanceof FrontMatterSyntax) return opening('thematicBreak', true, 0);
  const at = node.spelling.spacesBeforeBlock;
  if (node instanceof ParagraphSyntax || node instanceof SetextHeadingSyntax)
    return node.bodyStart === node.bodyEnd ? null : opening(node.startsLinkTitle ? 'linkTitle' : 'text', false, at);
  if (node instanceof ATXHeadingSyntax) return opening('atxHeading', true, at);
  if (node instanceof ThematicBreakSyntax) return opening('thematicBreak', !node.canSetext, at);
  if (node instanceof FencedCodeBlockSyntax || node instanceof MathBlockSyntax || node instanceof ExpressionBlockSyntax)
    return opening('fence', true, at);
  if (node instanceof IndentedCodeBlockSyntax) return opening('indentedCode', false, 4);
  if (node instanceof HTMLBlockSyntax) return opening('html', node.startCondition !== 7, at);
  if (node instanceof HTMLTagBlockSyntax) return opening('html', false, at);
  if (node instanceof LinkReferenceDefinitionSyntax) return opening('definition', false, at);
  if (node instanceof TableSyntax) return opening('table', true, at);
  if (node instanceof BulletListSyntax || node instanceof OrderedListSyntax)
    return readOpening(node.children[0]);
  if (node instanceof BlockQuoteSyntax || node instanceof CalloutSyntax)
    return opening('blockQuote', node instanceof CalloutSyntax || childrenOpenAfterMarker(node.children, node.spelling.start), at);
  if (node instanceof FootnoteDefinitionSyntax)
    return opening('footnoteDefinition', !node.spelling.startsOnLabelLine || childrenOpenAfterMarker(node.children, node.spelling.start), at);
  if (node instanceof ListItemSyntax) {
    const spelling = node.spelling;
    const first = node.children[0];
    const empty = node.checked === null && (!first || node.children.length === 1 &&
        first instanceof ParagraphSyntax && first.bodyStart === first.bodyEnd);
    const interrupts = spelling.startsOnMarkerLine && !empty &&
      (spelling.marker.length === 1 || spelling.marker.slice(0, -1) === '1') &&
      childrenOpenAfterMarker(node.children, spelling.start);
    return opening('listItem', interrupts, at);
  }
  throw new RangeError('No reading opening for ' + node.type);
}

/** Paragraph interruption follows nested markers down to their first content. */
function childrenOpenAfterMarker(children: readonly BlockSyntax[], leading: number): boolean {
  return leading > 0 || !children.length || opensAfterMarker(readOpening(children[0]));
}

function opening(kind: Opening.Kind, interruptsParagraph: boolean, column: number): Opening {
  return { kind, interruptsParagraph, column, frontMatter: null };
}

/** The last child inherits its container's physical continuation column. */
function readClosing(node: BlockSyntax | FrontMatterSyntax, column: number, pattern: ListPattern | null = null): Closing {
  if (
    node instanceof FrontMatterSyntax || node instanceof SetextHeadingSyntax ||
    node instanceof ATXHeadingSyntax || node instanceof ThematicBreakSyntax
  ) return Closing.none;
  if (node instanceof ParagraphSyntax)
    return node.bodyStart === node.bodyEnd ? Closing.none : { ...Closing.none, leaf: 'paragraph' };
  if (node instanceof FencedCodeBlockSyntax || node instanceof MathBlockSyntax || node instanceof ExpressionBlockSyntax) {
    const fence = node instanceof FencedCodeBlockSyntax ? node.spelling.fence : node.spelling;
    return { ...Closing.none, leaf: fence.closingFence === null ? 'fence' : 'none' };
  }
  if (node instanceof IndentedCodeBlockSyntax) return { ...Closing.none, leaf: 'indentedCode' };
  if (node instanceof HTMLBlockSyntax) return { ...Closing.none, leaf: node.closed ? 'none' : 'html' };
  if (node instanceof HTMLTagBlockSyntax) return { ...Closing.none, leaf: 'html' };
  if (node instanceof LinkReferenceDefinitionSyntax)
    return { ...Closing.none, leaf: node.titleField === null ? 'definition' : 'definitionComplete' };
  if (node instanceof TableSyntax) return { ...Closing.none, leaf: 'table' };
  if (node instanceof BulletListSyntax || node instanceof OrderedListSyntax)
    return readClosing(node.children[node.children.length - 1], column, node.spelling.pattern);
  const at = column + node.spelling.spacesBeforeBlock;
  if (node instanceof BlockQuoteSyntax || node instanceof CalloutSyntax) {
    const childColumn = after(node.spelling.whitespaceAfterMarker, at + 1);
    const tail = lastClosing(node.children, childColumn, node.spelling.end);
    return { ...Closing.none, leaf: Closing.paragraph(tail.leaf), openQuote: true };
  }
  if (node instanceof ListItemSyntax) {
    const spelling = node.spelling;
    const markerEnd = at + spelling.marker.length;
    const whitespace = after(spelling.whitespaceAfterMarker, markerEnd) - markerEnd;
    const continuation = markerEnd + (spelling.startsOnMarkerLine && whitespace <= 4 ? Math.max(1, whitespace) : 1);
    const tail = lastClosing(node.children, continuation, spelling.end);
    const leaf = node.checked !== null && node.children.length === 1 ? 'paragraph' : tail.leaf;
    return { ...tail, leaf, continuation, openList: pattern, openQuote: false };
  }
  if (node instanceof FootnoteDefinitionSyntax) {
    const continuation = column + 4;
    return {
      ...lastClosing(node.children, continuation, node.spelling.end),
      continuation,
      openList: null,
      openQuote: false,
    };
  }
  throw new RangeError('No reading closing for ' + node.type);
}

function lastClosing(children: readonly BlockSyntax[], column: number, trailing: number): Closing {
  return trailing > 0 || !children.length ? Closing.none : readClosing(children[children.length - 1], column);
}
