/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { Emitter, type Event } from '@llvkagami/event';
import type { Mark, MarkType, Node } from 'prosemirror-model';
import { Plugin, type PluginView, TextSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { compositionState } from '../state/input.js';
import { normalizationKey, normalizeTextSelection } from '../state/normalization.js';
import { schema } from '../types/schema.js';
import type { DOMNode } from './dom.js';
import type { KagamiMD } from './editor.js';
import { renderedSourceRange } from './renderedsource.js';
import { beginOwnedPointerSelection, finishPointerSelection } from './selection.js';

const REFERENCE_SELECTOR = [
  '.md-inline-link',
  '.md-full-reference-link',
  '.md-collapsed-reference-link',
  '.md-shortcut-reference-link',
  '.md-autolink',
  '.md-literal-autolink',
  '.md-wikilink',
  '.md-tag',
].join(', ');

type Target =
  | { readonly type: 'link'; readonly from: number; readonly to: number; readonly destination: string; }
  | {
    readonly type: 'wikilink';
    readonly from: number;
    readonly to: number;
    readonly destination: string;
    readonly alias: string | null;
  }
  | { readonly type: 'tag'; readonly from: number; readonly to: number; readonly tag: string; };

type TargetType = Target['type'];

interface ModifierState {
  readonly modKey: boolean;
  readonly blocked: boolean;
}

interface PressState {
  readonly doc: Node;
  readonly targetFrom: number;
  readonly startX: number;
  readonly startY: number;
  anchorPos: number | null;
  dragging: boolean;
}

/** Whether a ProseMirror mark represents one of Kagami's navigable Markdown or GFM link forms. */
export function isLinkMarkType(type: MarkType): boolean {
  return type === schema.marks.inlineLink ||
    type === schema.marks.fullReferenceLink ||
    type === schema.marks.collapsedReferenceLink ||
    type === schema.marks.shortcutReferenceLink ||
    type === schema.marks.autolink ||
    type === schema.marks.literalAutolink;
}

/** View-owned click modes, cursor state, and pure-JSON click delivery for links, wikilinks, and tags. */
export class ReferenceController {
  private readonly linkClick: KagamiMD.ClickMode;
  private readonly wikilinkClick: KagamiMD.ClickMode;
  private readonly tagClick: KagamiMD.ClickMode;
  private readonly _onDidClick = new Emitter<KagamiMD.ReferenceClickEvent>({
    onDidAddFirstListener: () => this.syncCursorAttributes(),
    onDidRemoveLastListener: () => {
      if (!this.editor.isDisposed()) this.syncCursorAttributes();
    },
  });
  private modifiers: ModifierState = { modKey: false, blocked: false };
  private linkPointer = false;
  private wikilinkPointer = false;
  private tagPointer = false;

  get onDidClick(): Event<KagamiMD.ReferenceClickEvent> {
    return this._onDidClick.event;
  }

  constructor(private readonly editor: KagamiMD, spec: KagamiMD.View.Spec) {
    this.linkClick = spec.link?.click ?? 'none';
    if (!editor.state.wikilinkEnabled) {
      if (spec.wikilink?.click !== undefined && spec.wikilink.click !== 'none') {
        console.warn('Cannot set a wikilink click mode when wikilink syntax is disabled.');
      }
      this.wikilinkClick = 'none';
    } else {
      this.wikilinkClick = spec.wikilink?.click ?? 'none';
    }
    if (!editor.state.tagEnabled) {
      if (spec.tag?.click !== undefined && spec.tag.click !== 'none') {
        console.warn('Cannot set a tag click mode when tag syntax is disabled.');
      }
      this.tagClick = 'none';
    } else {
      this.tagClick = spec.tag?.click ?? 'none';
    }
  }

  /** Create the ProseMirror plugin coordinating click suppression, drag fallback, and pointer state. */
  plugin(): Plugin {
    let viewController: ReferencePluginView | null = null;
    return new Plugin({
      props: {
        handleDOMEvents: {
          mousedown: (_view, event) => viewController?.mouseDown(event) ?? false,
          click: (_view, event) => viewController?.click(event) ?? false,
        },
      },
      view: view => {
        viewController = new ReferencePluginView(this, view);
        return viewController;
      },
    });
  }

  /** Synchronize pointer cursor attributes on the editor root for current read-only, listener, and key state. */
  syncCursorAttributes(): void {
    const link = this.isActive('link', this.modifiers);
    const wikilink = this.isActive('wikilink', this.modifiers);
    const tag = this.isActive('tag', this.modifiers);
    if (link !== this.linkPointer) {
      this.linkPointer = link;
      setPointerAttribute(this.editor.dom, 'data-link-pointer', link);
    }
    if (wikilink !== this.wikilinkPointer) {
      this.wikilinkPointer = wikilink;
      setPointerAttribute(this.editor.dom, 'data-wikilink-pointer', wikilink);
    }
    if (tag !== this.tagPointer) {
      this.tagPointer = tag;
      setPointerAttribute(this.editor.dom, 'data-tag-pointer', tag);
    }
  }

  /** @internal */
  updateModifiers(modifiers: ModifierState): void {
    if (modifiers.modKey === this.modifiers.modKey && modifiers.blocked === this.modifiers.blocked) return;
    this.modifiers = modifiers;
    this.syncCursorAttributes();
  }

  /** @internal */
  isActive(type: TargetType, modifiers: ModifierState): boolean {
    if (modifiers.blocked || !this._onDidClick.hasListeners()) return false;
    switch (type) {
      case 'link':
        return this.canTrigger(this.linkClick, modifiers.modKey);
      case 'wikilink':
        return this.editor.state.wikilinkEnabled && this.canTrigger(this.wikilinkClick, modifiers.modKey);
      case 'tag':
        return this.editor.state.tagEnabled && this.canTrigger(this.tagClick, modifiers.modKey);
    }
  }

  /** @internal */
  dispatchTarget(target: Target, modKey: boolean): void {
    if (this.editor.isDisposed()) return;
    switch (target.type) {
      case 'link':
        this._onDidClick.fire(Object.freeze({ type: 'link', destination: target.destination, modKey }));
        return;
      case 'wikilink':
        this._onDidClick.fire(Object.freeze({
          type: 'wikilink',
          destination: target.destination,
          alias: target.alias,
          modKey,
        }));
        return;
      case 'tag':
        this._onDidClick.fire(Object.freeze({ type: 'tag', tag: target.tag, modKey }));
        return;
    }
  }

  destroy(): void {
    this._onDidClick.dispose();
    this.modifiers = { modKey: false, blocked: false };
    this.syncCursorAttributes();
  }

  private canTrigger(mode: KagamiMD.ClickMode, modKey: boolean): boolean {
    switch (mode) {
      case 'none':
        return false;
      case 'click':
        return true;
      case 'mod-click':
        return this.editor.isReadOnly() || modKey;
    }
  }
}

class ReferencePluginView implements PluginView {
  private window: Window & typeof globalThis;
  private press: PressState | null = null;
  private suppressNextClick = false;

  constructor(private readonly controller: ReferenceController, private readonly view: EditorView) {
    this.window = view.dom.ownerDocument.defaultView!;
    this.connect();
  }

  update(view: EditorView): void {
    const nextWindow = view.dom.ownerDocument.defaultView!;
    if (nextWindow !== this.window) {
      this.disconnect();
      this.window = nextWindow;
      this.connect();
    }
    if (this.press && (this.press.doc !== view.state.doc || !view.dom.isConnected)) {
      this.cancelPress();
    }
  }

  destroy(): void {
    this.disconnect();
  }

  mouseDown(event: MouseEvent): boolean {
    this.suppressNextClick = false;
    const modifiers = readModifiers(this.window, event);
    this.controller.updateModifiers(modifiers);
    if (event.button !== 0 || event.defaultPrevented || this.view.composing || modifiers.blocked) return false;
    const target = this.resolveActiveTarget(event.target, modifiers);
    if (!target) return false;
    event.preventDefault();
    this.press = {
      doc: this.view.state.doc,
      targetFrom: target.from,
      anchorPos: null,
      startX: event.clientX,
      startY: event.clientY,
      dragging: false,
    };
    return true;
  }

  click(event: MouseEvent): boolean {
    if (this.suppressNextClick) {
      this.suppressNextClick = false;
      event.preventDefault();
      return true;
    }
    const modifiers = readModifiers(this.window, event);
    this.controller.updateModifiers(modifiers);
    if (event.button !== 0 || event.defaultPrevented || event.detail > 1 || this.view.composing || modifiers.blocked) {
      return false;
    }
    const target = this.resolveActiveTarget(event.target, modifiers);
    if (!target) return false;
    event.preventDefault();
    this.controller.dispatchTarget(target, modifiers.modKey);
    return true;
  }

  private connect(): void {
    const win = this.window;
    win.addEventListener('keydown', this.keyChanged, true);
    win.addEventListener('keyup', this.keyChanged, true);
    win.addEventListener('mousemove', this.mouseMoved);
    win.addEventListener('mouseup', this.mouseUp, true);
    win.addEventListener('pointercancel', this.cancel);
    win.addEventListener('blur', this.windowBlurred);
  }

  private disconnect(): void {
    this.cancelPress();
    const win = this.window;
    win.removeEventListener('keydown', this.keyChanged, true);
    win.removeEventListener('keyup', this.keyChanged, true);
    win.removeEventListener('mousemove', this.mouseMoved);
    win.removeEventListener('mouseup', this.mouseUp, true);
    win.removeEventListener('pointercancel', this.cancel);
    win.removeEventListener('blur', this.windowBlurred);
  }

  private resolveActiveTarget(eventTarget: EventTarget | null, modifiers: ModifierState): Target | null {
    const pos = targetPosition(this.view, eventTarget);
    if (pos === null || pos < 0 || pos > this.view.state.doc.content.size) return null;
    const resolved = this.view.state.doc.resolve(pos);
    if (!resolved.parent.isTextblock) return null;
    const piece = resolved.nodeAfter;
    if (!piece) return null;
    const blockStart = resolved.start();
    const candidates: Target[] = [];
    for (const mark of piece.marks) {
      const candidate = buildTarget(resolved.parent, blockStart, mark);
      if (candidate) candidates.push(candidate);
    }
    candidates.sort((a, b) => (a.to - a.from) - (b.to - b.from));
    for (const candidate of candidates) {
      if (this.controller.isActive(candidate.type, modifiers)) return candidate;
    }
    return null;
  }

  private extendDrag(event: MouseEvent): void {
    const press = this.press;
    if (!press) return;
    if ((event.buttons & 1) === 0 || this.view.state.doc !== press.doc || !this.view.dom.isConnected) {
      this.cancelPress();
      return;
    }
    const distance = Math.max(Math.abs(event.clientX - press.startX), Math.abs(event.clientY - press.startY));
    if (!press.dragging && distance <= 4) return;
    event.preventDefault();
    if (!press.dragging) {
      press.dragging = true;
      const startCoords = this.view.posAtCoords({ left: press.startX, top: press.startY });
      press.anchorPos = startCoords ? startCoords.pos : press.targetFrom;
      beginOwnedPointerSelection(this.view, this.view.state.selection);
    }
    const coords = this.view.posAtCoords({ left: event.clientX, top: event.clientY });
    if (!coords || press.anchorPos === null) return;
    const doc = this.view.state.doc;
    const selection = TextSelection.between(doc.resolve(press.anchorPos), doc.resolve(coords.pos));
    if (!selection.eq(this.view.state.selection)) {
      this.view.dispatch(
        this.view.state.tr.setSelection(selection).setMeta('addToHistory', false).setMeta('pointer', true),
      );
    }
    this.view.focus();
  }

  private keyChanged = (event: KeyboardEvent): void => {
    this.controller.updateModifiers(readModifiers(this.window, event));
  };

  private mouseMoved = (event: MouseEvent): void => {
    this.controller.updateModifiers(readModifiers(this.window, event));
    if (this.press) this.extendDrag(event);
  };

  private mouseUp = (event: MouseEvent): void => {
    this.controller.updateModifiers(readModifiers(this.window, event));
    const press = this.press;
    if (!press || event.button !== 0) return;
    event.preventDefault();
    if (press.dragging) {
      this.extendDrag(event);
      this.suppressNextClick = true;
      finishDragSelection(this.view);
    }
    this.press = null;
  };

  private cancel = (): void => {
    this.cancelPress();
  };

  private windowBlurred = (): void => {
    this.cancelPress();
    this.controller.updateModifiers({ modKey: false, blocked: false });
  };

  private cancelPress(): void {
    const press = this.press;
    this.press = null;
    this.suppressNextClick = false;
    if (press?.dragging && !this.view.isDestroyed) {
      finishPointerSelection(this.view, false);
    }
  }
}

function finishDragSelection(view: EditorView): void {
  const state = view.state;
  const gestureSelection = normalizationKey.getState(state)?.gestureSelection ?? null;
  finishPointerSelection(view, false);
  const after = view.state;
  if (
    !view.composing && !compositionState(after)?.isComposing &&
    after.selection instanceof TextSelection && !after.selection.empty
  ) {
    const normalized = normalizeTextSelection(after.selection, gestureSelection);
    if (normalized) {
      view.dispatch(after.tr.setSelection(normalized).setMeta('addToHistory', false));
    }
  }
}

function setPointerAttribute(element: HTMLElement, name: string, active: boolean): void {
  if (active) element.setAttribute(name, 'true');
  else element.removeAttribute(name);
}

function readModifiers(win: Window, event: MouseEvent | KeyboardEvent): ModifierState {
  const apple = /Mac|iP(hone|[oa]d)/.test(win.navigator.platform);
  if (apple) {
    return { modKey: event.metaKey, blocked: event.shiftKey || event.altKey || event.ctrlKey };
  }
  return { modKey: event.ctrlKey, blocked: event.shiftKey || event.altKey || event.metaKey };
}

function targetPosition(view: EditorView, eventTarget: EventTarget | null): number | null {
  const node = eventTarget as DOMNode | null;
  if (!node || !view.dom.contains(node)) return null;
  const element = node.nodeType === 1 ? node as Element : node.parentElement;
  if (!element) return null;
  for (let scan: Element | null = element; scan && scan !== view.dom; scan = scan.parentElement) {
    const range = renderedSourceRange(scan);
    if (range && range.from < range.to) return range.from;
  }
  const syntaxElement = element.closest(REFERENCE_SELECTOR);
  if (!syntaxElement || !view.dom.contains(syntaxElement)) return null;
  return view.posAtDOM(syntaxElement, 0, 1);
}

function buildTarget(textblock: Node, blockStart: number, mark: Mark): Target | null {
  if (isLinkMarkType(mark.type)) {
    const range = findOccurrenceExtent(textblock, blockStart, mark.type, mark.attrs.occurrence);
    if (!range) return null;
    return {
      type: 'link',
      from: range.from,
      to: range.to,
      destination: mark.attrs.destination as string,
    };
  }
  if (mark.type === schema.marks.wikilink) {
    const range = findOccurrenceExtent(textblock, blockStart, mark.type, mark.attrs.occurrence);
    if (!range) return null;
    return {
      type: 'wikilink',
      from: range.from,
      to: range.to,
      destination: mark.attrs.destination as string,
      alias: mark.attrs.displayText as string | null,
    };
  }
  if (mark.type === schema.marks.tag) {
    return buildTagTarget(textblock, blockStart, mark.attrs.occurrence as number);
  }
  return null;
}

function findOccurrenceExtent(
  textblock: Node,
  blockStart: number,
  markType: MarkType,
  occurrence: number,
): { readonly from: number; readonly to: number; } | null {
  let from = -1;
  let to = -1;
  textblock.forEach((child, offset) => {
    for (const mark of child.marks) {
      if (mark.type === markType && mark.attrs.occurrence === occurrence) {
        if (from < 0) from = blockStart + offset;
        to = blockStart + offset + child.nodeSize;
      }
    }
  });
  return from >= 0 ? { from, to } : null;
}

function buildTagTarget(textblock: Node, blockStart: number, occurrence: number): Target | null {
  let from = -1;
  let to = -1;
  let name = '';
  textblock.forEach((child, offset) => {
    const mark = schema.marks.tag.isInSet(child.marks);
    if (!mark || mark.attrs.occurrence !== occurrence) return;
    if (from < 0) from = blockStart + offset;
    to = blockStart + offset + child.nodeSize;
    if (!schema.marks.meta.isInSet(child.marks)) name += child.text ?? '';
  });
  if (from < 0 || !name) return null;
  return { type: 'tag', from, to, tag: name };
}
