/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { Node } from 'prosemirror-model';
import { type EditorState, Plugin, PluginKey, type TextSelection } from 'prosemirror-state';
import { Decoration } from 'prosemirror-view';
import { PluginDesc } from '../editor/plugin.js';
import { CAPSULE_START, revealState, type SourcePresentation } from '../editor/reveal.js';
import { MarkRun } from '../state/markrun.js';
import type { Revealing } from '../state/normalization.js';

/** Present code spans as source capsules with native text editing. */
export function codeSpan(): PluginDesc[] {
  return [PluginDesc.viewState(codeSpanPresentation)];
}

/** Mark the start of every code span. */
function codeSpanPresentation(): Plugin<SourcePresentation> {
  return new Plugin({
    key: presentationKey,
    state: revealState(draw),
    props: { decorations(state) { return presentationKey.getState(state)?.decorations ?? null; } },
  });
}

const presentationKey = new PluginKey<SourcePresentation>('code-span-presentation');

/** The first piece of each occurrence holds its opening backticks: it is the capsule's start. */
function draw(node: Node, position: number, _state: EditorState, _selection: TextSelection | null, _visible: Revealing): Decoration[] {
  const decorations: Decoration[] = [];
  const { codeSpan } = node.type.schema.marks;
  for (const run of MarkRun.read(node, type => type === codeSpan)) {
    const from = position + 1 + run.from;
    decorations.push(Decoration.inline(from, from + run.first.nodeSize, { class: CAPSULE_START }));
  }
  return decorations;
}
