/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { Node } from 'prosemirror-model';
import { type EditorState, Plugin, PluginKey, type TextSelection } from 'prosemirror-state';
import { Decoration, DecorationSet } from 'prosemirror-view';
import type { decorateBlocks } from '../editor/decoration.js';
import type { KagamiMD } from '../editor/editor.js';
import { type Highlighter, TokenLines } from '../editor/highlight.js';
import { HighlightView, TokenColors } from '../editor/highlightview.js';
import { PluginDesc } from '../editor/plugin.js';
import { CONCEALED, mapRange, revealState, selectedBlocks, type SourcePresentation } from '../editor/reveal.js';
import { Source } from '../source/index.js';
import { type Changes, startState } from '../state/changes.js';
import { FormulaIndex } from '../state/formulas.js';
import { isRevealed, type Revealing } from '../state/normalization.js';
import { formulaPreviews } from './formulaview.js';

/** The document owns the sequence. Selection paints the source independently of the host targets. */
export function formulas(renderer: KagamiMD.Formula): PluginDesc[] {
  const grammar = renderer.grammar;
  return [
    PluginDesc.state(FormulaIndex.plugin),
    PluginDesc.viewState(() => new Plugin({
      key: sourceKey,
      state: revealState((...args) => drawSource(...args, !!grammar), selectedBlocks, 'settled'),
      props: { decorations: state => sourceKey.getState(state)?.decorations },
    })),
    PluginDesc.viewState(editor => grammar && editor ? formulaColors(editor.highlighter, grammar) : null),
    PluginDesc.viewState(() => formulaPreviews(renderer)),
  ];
}

const sourceKey = new PluginKey<SourcePresentation>('formula-source');

/** A click reveals the written braces with the ordinary constituent rules. */
function drawSource(_node: Node, position: number, state: EditorState, selection: TextSelection | null, visible: Revealing, highlight: boolean): Decoration[] {
  const decorations: Decoration[] = [];
  for (const range of FormulaIndex.get(state).at(position)) {
    const from = position + range.from;
    const to = position + range.to;
    switch (range.value.type) {
      case 'block':
        if (!selection || selection.from >= to || selection.to <= from) continue;
        decorations.push(Decoration.node(from, to, { class: 'md-expression-editing' }));
        break;
      case 'inline':
        if (!isRevealed(visible, { from, to })) {
          decorations.push(Decoration.inline(from, to, { class: CONCEALED }, { concealed: true }));
          continue;
        }
        break;
    }
    if (highlight && range.value.source) {
      const start = position + range.entry;
      const end = start + range.value.source.length + (range.gaps ? range.gaps.length : 0);
      decorations.push(Decoration.inline(start, end, { class: 'md-expression-body' }, { body: range.value, gaps: range.gaps }));
    }
  }
  return decorations;
}

/** Pending bodies follow edits. The view receives the net change since its
 * previous publication, including any selection that triggered a correction. */
interface FormulaColors {
  readonly pending: DecorationSet;
  readonly decorations: DecorationSet;
  readonly added: ReadonlyMap<number, Decoration>;
  readonly removed: readonly number[];
}

const colorKey = new PluginKey<FormulaColors>('formula-colors');

/** The source presentation already accounts for outer constituents, pointer
 * gestures and settled edits. Use its exact body ranges for loading and painting. */
function formulaColors(highlighter: Highlighter, grammar: KagamiMD.GrammarSource): Plugin<FormulaColors> {
  return new Plugin<FormulaColors>({
    key: colorKey,
    state: {
      init(_, state) {
        const source = sourceKey.getState(state)!;
        const added = visibleBodies(state, source.selection ? [source.selection] : []);
        return { pending: DecorationSet.create(state.doc, Array.from(added.values())), decorations: DecorationSet.empty, added, removed: [] };
      },
      apply(tr, value, before, state) {
        const result = tr.getMeta(colorKey) as ReadonlyMap<number, readonly Highlighter.Token[]> | undefined;
        if (result) {
          // All formulas in a view wait for the same grammar. Only unresolved
          // bodies are in this batch, including when tokenization failed.
          const finished = value.pending.find(undefined, undefined, spec => result.has(spec.body.id));
          const colors = new TokenColors(value.decorations, 'md-formula-token');
          for (const target of finished) {
            const body: KagamiMD.Formula.Occurrence = target.spec.body;
            const tokens = result.get(body.id)!;
            const gaps: readonly number[] | null = target.spec.gaps;
            colors.paint(target.from, target.to, body.id, gaps ? splitTokens(tokens, gaps) : tokens);
          }
          return { pending: value.pending.remove(finished), decorations: colors.apply(state.doc), added: new Map(), removed: [] };
        }
        if (!Source.get(state).settled) return value;
        const edit = Source.settlement(tr);
        const start = startState(tr, before);
        const previous = colorKey.getState(start)!;
        if (!edit && sourceKey.getState(start)!.decorations === sourceKey.getState(state)!.decorations) return previous;
        return updateColors(previous, start, state, edit);
      },
    },
    props: { decorations: state => colorKey.getState(state)!.decorations },
    view(view) {
      const blocks = new Map<number, TokenLines>();
      const colors = new HighlightView<number>(
        view,
        highlighter,
        result => view.dispatch(view.state.tr.setMeta('addToHistory', false).setMeta(colorKey, result)),
      );

      /** Preserve line tokens across revisions of a visible block. */
      function request(body: KagamiMD.Formula.Occurrence): void {
        if (body.type === 'block' && !blocks.has(body.id)) blocks.set(body.id, new TokenLines());
        colors.request(body.id, (lease, signal) => lease.formula(body.source, grammar, signal, blocks.get(body.id)));
      }

      for (const target of colorKey.getState(view.state)!.pending.find()) request(target.spec.body);
      colors.update();
      return {
        update(_, previous) {
          const next = colorKey.getState(view.state)!;
          if (next !== colorKey.getState(previous)) {
            for (const id of next.removed) {
              colors.cancel(id);
              if (!next.added.has(id)) blocks.delete(id);
            }
            for (const target of next.added.values()) request(target.spec.body);
          }
          colors.update();
        },
        destroy() {
          colors.destroy();
          blocks.clear();
        },
      };
    },
  });
}

/** Merge two ordered streams in one pass. A token crossing a gap paints
 * both sides but never the extra source character between them. */
function splitTokens(tokens: readonly Highlighter.Token[], gaps: readonly number[]): Highlighter.Token[] {
  const result: Highlighter.Token[] = [];
  let skipped = 0;
  for (const { from, to, style } of tokens) {
    let start = from;
    while (skipped < gaps.length && gaps[skipped]! < to) {
      const gap = gaps[skipped]!;
      if (gap > start) {
        result.push({ from: start + skipped, to: gap + skipped, style });
        start = gap;
      }
      skipped++;
    }
    result.push({ from: start + skipped, to: to + skipped, style });
  }
  return result;
}

/** A selection endpoint can reveal an entire link or emphasis span. Include
 * its full textblock once, even for many disjoint edits in that field. */
function visibleBodies(state: EditorState, ranges: readonly decorateBlocks.Range[]): Map<number, Decoration> {
  const doc = Source.get(state).doc;
  const source = sourceKey.getState(state)!.decorations;
  const result = new Map<number, Decoration>();
  let through = -1;
  for (const range of ranges.toSorted((a, b) => a.from - b.from)) {
    if (range.to <= through) continue;
    const from = doc.resolve(range.from);
    const to = doc.resolve(range.to);
    const start = from.parent.isTextblock ? from.start() : range.from;
    const end = to.parent.isTextblock ? to.end() : range.to;
    for (const target of source.find(Math.max(through, start), end, spec => spec.body)) result.set(target.spec.body.id, target);
    through = end;
  }
  return result;
}

/** Follow the changed fields and the difference between the two selections.
 * A preceding insertion can move every visible formula without changing any of them. */
function updateColors(value: FormulaColors, before: EditorState, state: EditorState, edit?: Changes): FormulaColors {
  const prior = sourceKey.getState(before)!.selection;
  const current = sourceKey.getState(state)!.selection;
  const mapped = edit ? mapRange(prior, edit.mapping) : prior;
  const unchanged = mapped?.from === current?.from && mapped?.to === current?.to;
  const refresh = unchanged ? [] : selectedBlocks(mapped, current);
  const previous = edit ? refresh.map(range => mapRange(range, edit.inverse)!) : refresh;
  const oldRanges = [...previous];
  const newRanges = [...refresh];
  if (edit) {
    for (const range of edit.ranges) {
      oldRanges.push(range);
      newRanges.push({ from: range.start, to: range.end });
    }
  }
  const old = visibleBodies(before, oldRanges);
  const next = visibleBodies(state, newRanges);
  const colors = new TokenColors(value.decorations, 'md-formula-token');
  const removed: Decoration[] = [];
  // Bodies and changes are in document order. A replacement with identical
  // text can still collapse the token boundaries inside it.
  const ranges = edit?.ranges ?? [];
  let index = 0;
  for (const [id, target] of old) {
    while (index < ranges.length && ranges[index].to <= target.from) index++;
    const touched = index < ranges.length && ranges[index].from < target.to;
    const replacement = next.get(id);
    if (!touched && replacement && keepsColors(target, replacement, edit)) {
      next.delete(id);
      continue;
    }
    removed.push(target);
    colors.clear(target.from, target.to, span => {
      if (!replacement || !edit || target.spec.gaps !== replacement.spec.gaps) return true;
      return edit.mapping.map(span.from, 1) < replacement.from || edit.mapping.map(span.to, -1) > replacement.to;
    });
  }
  if (!edit && !next.size && !removed.length) return value;
  let pending = value.pending.remove(removed);
  let decorations = colors.apply(Source.get(before).doc);
  if (edit) {
    pending = pending.map(edit.mapping, state.doc);
    decorations = decorations.map(edit.mapping, state.doc);
  }
  return {
    pending: pending.add(state.doc, Array.from(next.values())),
    decorations,
    added: next,
    removed: removed.map(target => target.spec.body.id),
  };
}

/** The same revision can move without changing the range its tokens cover. */
function keepsColors(before: Decoration, after: Decoration, edit?: Changes): boolean {
  if (before.spec.body !== after.spec.body || before.spec.gaps !== after.spec.gaps) return false;
  if (!edit) return before.from === after.from && before.to === after.to;
  return edit.mapping.map(before.from, 1) === after.from && edit.mapping.map(before.to, -1) === after.to;
}
