/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { blockPreview } from '../schema/blockpreview.js';
import { callout, calloutTriggerSource } from '../schema/callout.js';
import { codeBlock } from '../schema/code.js';
import { codeSpan } from '../schema/codespan.js';
import { formulas } from '../schema/formula.js';
import { frontmatter } from '../schema/frontmatter.js';
import { heading } from '../schema/heading.js';
import { html } from '../schema/html.js';
import { image } from '../schema/image.js';
import { baseKeymap } from '../schema/keymap.js';
import { link } from '../schema/link.js';
import { list } from '../schema/list.js';
import { mark } from '../schema/mark.js';
import { math } from '../schema/math.js';
import { tag, tagTriggerSource } from '../schema/tag.js';
import { wikilinkTriggerSource } from '../schema/wikilink.js';
import { Source } from '../source/index.js';
import { BindingState } from '../state/bindings.js';
import { correction } from '../state/correction.js';
import { historyPlugin } from '../state/history.js';
import { parserPlugin } from '../state/parser.js';
import type { KagamiState } from '../state/state.js';
import { trailingWhitespace } from '../state/trailingwhitespace.js';
import { tables } from '../table/table.js';
import { tablePaste } from '../table/tablepaste.js';
import { blockDrag } from './blockdrag.js';
import { blockView } from './blockview.js';
import { clipboard } from './clipboard.js';
import { drawSelection } from './drawselection.js';
import { input } from './input.js';
import { layout } from './layout.js';
import { type CompiledPlugins, PluginDesc, PluginRank } from './plugin.js';
import { reveal } from './reveal.js';
import type { TriggerPrompt, TriggerSource } from './trigger.js';

/** Compile the editor's document, view-state, and view plugins for the given state options. */
export function compilePlugins(spec: KagamiState.Spec = {}): CompiledPlugins {
  const sources: TriggerSource<TriggerPrompt>[] = [];
  const tagPlugins: PluginDesc[] = [];
  if (spec.tag != null) {
    sources.push(tagTriggerSource);
    tagPlugins.push(...tag());
  }
  if (spec.wikilink != null) {
    sources.push(wikilinkTriggerSource);
  }
  sources.push(calloutTriggerSource);
  return PluginDesc.compile([
    PluginDesc.state(Source.plugin, PluginRank.Highest),
    PluginDesc.state(state => parserPlugin(state?.parser), PluginRank.Highest),
    PluginDesc.state(BindingState.plugin, PluginRank.Highest),
    PluginDesc.state(historyPlugin, PluginRank.Highest),
    PluginDesc.view(layout, PluginRank.Highest),
    ...mark(),
    ...frontmatter(),
    PluginDesc.state(trailingWhitespace),
    PluginDesc.state(correction),
    ...input(),
    PluginDesc.view(editor => editor ? editor.references.plugin() : null),
    PluginDesc.view(editor => editor ? editor.widgets.plugin() : null),
    ...list(),
    PluginDesc.viewState(() => blockDrag(blockPreview)),
    ...callout(),
    PluginDesc.viewState(editor => editor ? editor.triggers.plugin(sources) : null),
    PluginDesc.viewState(() => clipboard({ paste: [tablePaste] })),
    PluginDesc.viewState(reveal),
    ...tagPlugins,
    ...codeSpan(),
    ...html(),
    ...image(),
    ...codeBlock(),
    ...link(),
    PluginDesc.viewState(baseKeymap),
    ...heading(),
    ...tables(),
    ...math(),
    ...(spec.formula ? formulas(spec.formula) : []),
    // Direct view props precede all state plugins, even those of higher rank.
    // The generic frame must follow dedicated node views in both lists.
    PluginDesc.viewState(() => blockView(), PluginRank.Lowest),
    PluginDesc.view(editor => editor?.drawnSelection ? drawSelection() : null, PluginRank.Lowest),
  ]);
}
