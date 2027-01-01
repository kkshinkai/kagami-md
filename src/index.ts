/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

export { KagamiMD } from './editor/editor.js';
export type { TextMateGrammar } from './editor/textmate.js';
export type { EditorLoc, SourceLoc } from './source/index.js';
export { KagamiState } from './state/state.js';

// Lifecycle and synchronous event primitives.
export * from '@llvkagami/event';
export * from '@llvkagami/lifecycle';

// The demonstration widgets and standard widget aggregator.
export { calloutIcons, CompletionList, createIcon, frontmatterValueTypeIcons, icons, KagamiWidgets, List, Menu, Picker, Popup } from './widget/index.js';
