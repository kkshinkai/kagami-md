/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

export { KagamiMD } from './editor/editor.js';
export { KagamiState } from './state/state.js';
export type { EditorLoc, SourceLoc } from './source/index.js';

// Lifecycle and synchronous event primitives.
export * from '@llvkagami/lifecycle';
export * from '@llvkagami/event';

// The demonstration widgets and standard widget aggregator.
export { KagamiWidgets, Menu, List, Picker, Popup, CompletionList, createIcon, calloutIcons, frontmatterValueTypeIcons, icons } from './widget/index.js';
