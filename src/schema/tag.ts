/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { Node } from 'prosemirror-model';
import { type EditorState, Plugin, PluginKey, TextSelection } from 'prosemirror-state';
import { Decoration } from 'prosemirror-view';
import { PluginDesc } from '../editor/plugin.js';
import { CAPSULE_START, META, REVEALED, revealState, type SourcePresentation } from '../editor/reveal.js';
import { triggerRange, type TriggerSource } from '../editor/trigger.js';
import { MarkRun } from '../state/markrun.js';
import { isRevealed, type Revealing } from '../state/normalization.js';
import { TagSyntax, WikiEmbedSyntax, WikilinkSyntax } from '../syntax/index.js';
import { schema } from '../types/schema.js';
import { CompletionField } from './completionfield.js';

/** Present tags as source capsules with native text editing. */
export function tag(): PluginDesc[] {
  return [PluginDesc.viewState(tagPresentation)];
}

/** Tags are recognized and checked by the parser before their spelling is inserted. */
export const tagTriggerSource: TriggerSource = {
  type: 'tag',
  /** Recognize a tag at the caret outside other parser-owned occurrences. */
  match(state) {
    const field = CompletionField.read(state);
    if (!field) return null;
    const before = field.source.slice(0, field.caret);
    const from = before.lastIndexOf('#');
    const wiki = before.lastIndexOf('[[');
    if (!field.starts(from) || wiki > from) return null;
    if (
      field.syntax.some(token =>
        (token instanceof WikilinkSyntax || token instanceof WikiEmbedSyntax) &&
        token.start <= field.caret && field.caret <= token.end
      )
    ) return null;
    // A parser-owned name leaves a bare # and '# ' available to heading input.
    const found = field.syntax.find(token => token instanceof TagSyntax && token.start === from);
    if (!(found instanceof TagSyntax) || field.caret > found.end) return null;
    if (field.tokens.some(token => token.end > from && token.start < field.caret && token.type !== schema.marks.tag))
      return null;
    const query = field.source.slice(from + 1, field.caret);
    if (!query) return null;
    // Body completion owns one separator. YAML padding belongs to the stored value.
    const separator = field.mode !== 'yamlScalar' && field.source[found.end] === ' ';
    return { query, from: field.start + from, to: field.start + found.end + (separator ? 1 : 0), openerLength: 1 };
  },
  apply(value, prompt, state) {
    const field = CompletionField.read(state);
    if (!field || !value || /[\r\n]/u.test(value)) return null;
    const replacement = field.mode === 'yamlScalar' ? `#${value}` : `#${value} `;
    const candidate = field.replace(prompt.from, prompt.to, replacement);
    if (!candidate) return null;
    const from = prompt.from - field.start;
    const valid = candidate.syntax.some(token =>
      token instanceof TagSyntax && token.start === from &&
      candidate.source.slice(token.start, token.end) === `#${value}`
    );
    return valid ? candidate.apply() : null;
  },
  same: () => true,
  snapshot: (id, prompt, rect) => ({
    type: 'tag',
    id,
    range: triggerRange(prompt.from, prompt.to),
    query: prompt.query,
    rect,
  }),
};

/** Source visibility follows the shared pointer and composition lifetime. */
export function tagPresentation(): Plugin<SourcePresentation> {
  return new Plugin({
    key: presentationKey,
    state: revealState(draw),
    props: {
      decorations(state) { return presentationKey.getState(state)?.decorations ?? null; },
      handleDoubleClick(view, position) {
        if (!view.editable) return false;
        const found = at(view.state, position).find(range => range.from <= position && range.to >= position);
        if (!found) return false;
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, found.from, found.to)));
        return true;
      },
    },
  });
}

interface TagRange {
  from: number;
  to: number;
  nameFrom: number;
  /** The `/` and `-` of the name, by offset: text may break a line after them, a tag may not. */
  joints: { offset: number; slash: boolean; }[];
}

const presentationKey = new PluginKey<SourcePresentation>('tag-interaction');

/** Read each marked name and its joints, even if other marks split the text. */
function readTags(node: Node, start: number): TagRange[] {
  const tags: TagRange[] = [];
  const { tag, meta } = node.type.schema.marks;
  for (const run of MarkRun.read(node, type => type === tag)) {
    const range: TagRange = { from: start + run.from, to: start + run.to, nameFrom: -1, joints: [] };
    run.forEach((child, offset) => {
      if (meta!.isInSet(child.marks)) return;
      const local = offset - run.from;
      if (range.nameFrom < 0) range.nameFrom = local;
      const text = child.text ?? '';
      for (let index = 0; index < text.length; index++) {
        const character = text[index];
        if (character === '/' || character === '-') range.joints.push({ offset: local + index, slash: character === '/' });
      }
    });
    if (range.nameFrom >= 0) tags.push(range);
  }
  return tags;
}

/** The tags of the field at this position, or none outside a textblock. */
function at(state: EditorState, position: number): readonly TagRange[] {
  const resolved = state.doc.resolve(position);
  return resolved.parent.isTextblock ? readTags(resolved.parent, resolved.start()) : [];
}

/** Paint capsule starts and wrap points in this field. */
function draw(node: Node, position: number, _state: EditorState, _selection: TextSelection | null, visible: Revealing): Decoration[] {
  const decorations: Decoration[] = [];
  for (const range of readTags(node, position + 1)) {
    const { from, nameFrom } = range;
    const source = isRevealed(visible, range) ? `${META} ${REVEALED}` : META;
    decorations.push(Decoration.inline(from, from + nameFrom, { class: `${source} ${CAPSULE_START}` }));
    for (const { offset, slash } of range.joints) {
      const joint = slash ? 'md-tag-joint md-tag-slash' : 'md-tag-joint';
      decorations.push(Decoration.inline(from + offset, from + offset + 1, { class: joint }));
    }
  }
  return decorations;
}
