/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { Plugin, type Selection, TextSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { compositionState } from '../state/input.js';
import { normalization, type NormalizationChange, normalizationKey, normalizeTextSelection } from '../state/normalization.js';
import { type DOMNode, getSelection } from './dom.js';
import { sourceEditingSelection } from './reveal.js';

/** Retain the source presentation during a native or model-owned selection gesture. */
export function selection(): Plugin {
  const pointer = new PointerSelection();
  return new Plugin({
    ...normalization(sourceEditingSelection),
    // PM's mousemove listener stays on the root until mouseup, even after typing ends the gesture.
    filterTransaction: tr => tr.docChanged || !tr.getMeta('pointer') || !pointer.interrupted,
    props: {
      // Once a structured selection takes over, its decorations alone describe the selected
      // content. Publish that ownership synchronously, independently of the delayed DOM range.
      attributes: (state): Record<string, string> => normalizationKey.getState(state)?.modelOwned ? { 'data-pointer-selection': 'model' } : {},
      handleDOMEvents: {
        pointerdown: (_view, event) => pointer.down(event),
        mousedown: (_view, event) => pointer.mouseDown(event),
        pointermove: (_view, event) => pointer.move(event),
        mousemove: (_view, event) => pointer.mouseMove(event),
        blur: () => pointer.blur(),
      },
    },
    view: view => pointer.attach(view),
  });
}

/** Retain the source presentation for a model-owned selection gesture. */
export function beginOwnedPointerSelection(view: EditorView, origin: Selection): void {
  const pointer = normalizationKey.getState(view.state);
  view.dispatch(
    view.state.tr.setMeta(
      normalizationKey,
      {
        isPointerActive: true,
        isPointerSelecting: true,
        modelOwned: true,
        presentationId: (pointer?.presentationId ?? 0) + 1,
        gestureSelection: origin instanceof TextSelection ? sourceEditingSelection(view.state) : origin,
      } satisfies NormalizationChange,
    ).setMeta('addToHistory', false),
  );
}

export function endOwnedPointerSelection(view: EditorView): void {
  view.dispatch(
    view.state.tr.setMeta(
      normalizationKey,
      {
        isPointerActive: false,
        isPointerSelecting: false,
      } satisfies NormalizationChange,
    ).setMeta('addToHistory', false),
  );
}

/** The releasing gesture owns the interpretation of its final selection. */
export function finishPointerSelection(view: EditorView, normalize: boolean): void {
  const state = view.state;
  const tr = state.tr.setMeta(
    normalizationKey,
    {
      isPointerActive: false,
      isPointerSelecting: false,
    } satisfies NormalizationChange,
  ).setMeta('addToHistory', false);
  if (
    normalize && !view.composing && !compositionState(state)?.isComposing &&
    tr.selection instanceof TextSelection && !tr.selection.empty
  ) {
    const normalized = normalizeTextSelection(tr.selection, normalizationKey.getState(state)?.gestureSelection ?? null);
    if (normalized) tr.setSelection(normalized);
  }
  view.dispatch(tr);
}

interface NativeDrag {
  readonly source: EventTarget;
  readonly end: () => void;
}

interface PointerSession {
  dragStarted: boolean;
  readonly pointerId: number | null;
  readonly pointerType: string;
  hasMouseDown: boolean;
  nativeMouseSelection: boolean;
  nativeDrag: NativeDrag | null;
  readonly startX: number;
  readonly startY: number;
  presentationId: number;
}

/** One view owns its pointer sessions, native listeners and delayed touch release. */
class PointerSelection {
  view!: EditorView;
  session: PointerSession | undefined;
  presentationId = 0;
  pendingRelease: number | undefined;

  window!: Window & typeof globalThis;

  /** The button is still down, but an edit has already ended this selection. */
  get interrupted(): boolean {
    return !!this.session && !normalizationKey.getState(this.view.state)!.isPointerActive;
  }

  attach(view: EditorView): this {
    this.view = view;
    this.connect();
    return this;
  }

  private connect(): void {
    const win = this.window = this.view.dom.ownerDocument.defaultView!;
    // PM installs its mouseup handler on view.root dynamically during mousedown. Window's
    // bubble phase is outside that root, so it follows PM regardless of registration order.
    // A microtask queued by an earlier Document listener is NOT an after-mouseup boundary:
    // native event dispatch can perform a microtask checkpoint between listener callbacks.
    win.addEventListener('mousedown', this.observeMouseDown);
    win.addEventListener('pointerup', this.releaseEvent);
    win.addEventListener('pointercancel', this.releaseEvent);
    win.addEventListener('mouseup', this.releaseEvent);
    win.addEventListener('dragstart', this.dragStart);
    win.addEventListener('drop', this.dragEnd);
    win.addEventListener('dragend', this.dragEnd);
    win.addEventListener('blur', this.windowBlur);
  }

  update(view: EditorView): void {
    if (this.window === view.dom.ownerDocument.defaultView) return;
    this.disconnect();
    this.connect();
    this.release(false);
  }

  destroy(): void {
    this.disconnect();
  }

  private disconnect(): void {
    this.cancelRelease();
    this.clearNativeDrag();
    this.session = undefined;
    const win = this.window;
    win.removeEventListener('mousedown', this.observeMouseDown);
    win.removeEventListener('pointerup', this.releaseEvent);
    win.removeEventListener('pointercancel', this.releaseEvent);
    win.removeEventListener('mouseup', this.releaseEvent);
    win.removeEventListener('dragstart', this.dragStart);
    win.removeEventListener('drop', this.dragEnd);
    win.removeEventListener('dragend', this.dragEnd);
    win.removeEventListener('blur', this.windowBlur);
  }

  begin(event: MouseEvent, pointer: PointerEvent | null): PointerSession {
    this.clearNativeDrag();
    this.presentationId = Math.max(this.presentationId, normalizationKey.getState(this.view.state)?.presentationId ?? 0) + 1;
    const session: PointerSession = {
      dragStarted: false,
      pointerId: pointer?.pointerId ?? null,
      pointerType: pointer?.pointerType || 'mouse',
      hasMouseDown: false,
      nativeMouseSelection: false,
      nativeDrag: null,
      startX: event.clientX,
      startY: event.clientY,
      presentationId: this.presentationId,
    };
    this.session = session;
    this.change({ isPointerActive: true, presentationId: session.presentationId, modelOwned: false });
    return session;
  }

  down(event: PointerEvent): false {
    if (event.button === 0 && event.isPrimary !== false) this.begin(event, event);
    return false;
  }

  mouseDown(event: MouseEvent): false {
    if (event.button !== 0) return false;
    // Freeze before PM and rendered-source handlers, including a mouse stream
    // whose initial pointerdown was omitted by native drag takeover.
    if (!this.session) this.begin(event, null);
    return false;
  }

  move(event: PointerEvent): false {
    const session = this.session;
    if (
      session &&
      (session.pointerId === null || event.pointerId === undefined || session.pointerId === event.pointerId)
    ) {
      this.dragSelection(event);
    }
    return false;
  }

  mouseMove(event: MouseEvent): false {
    if (this.session?.pointerId === null) this.dragSelection(event);
    return false;
  }

  dragSelection(event: MouseEvent): void {
    const session = this.session;
    if (!session || session.dragStarted || this.interrupted) return;
    const moved = (event.buttons & 1) !== 0 &&
      (Math.abs(event.clientX - session.startX) >= 4 || Math.abs(event.clientY - session.startY) >= 4);
    if (!moved && this.view.state.selection.empty) return;
    session.dragStarted = true;
    this.change({ isPointerSelecting: true });
  }

  blur(): false {
    this.release(false);
    return false;
  }

  observeMouseDown = (event: MouseEvent): void => {
    if (!this.session || event.button !== 0) return;
    this.session.hasMouseDown = true;
    // A prevented default belongs to the handler that took over the gesture (for example
    // a table selection or a NodeView). Its model selection must not be replaced from DOM.
    this.session.nativeMouseSelection = !event.defaultPrevented;
  };

  releaseEvent = (event: MouseEvent | PointerEvent): void => {
    const session = this.session;
    if (!session || session.nativeDrag) return;
    // HTML dragstart transfers the pointer to browser DnD. Its pointercancel (and any
    // compatibility release) ends pointer delivery, not the native drag's presentation.
    const pointerId = (event as PointerEvent).pointerId;
    if (pointerId !== undefined && session.pointerId !== null && session.pointerId !== pointerId) return;
    if (event.type === 'pointerup' && (session.pointerType === 'mouse' || session.hasMouseDown)) return;
    if (event.type === 'mouseup' && event.button !== 0) return;
    this.cancelRelease();
    if (event.type === 'pointerup') {
      // Touch/pen default actions may follow pointerup propagation. Cross the event task
      // boundary, then read its actual Selection, rather than guessing that a delay made PM
      // observe it. Compatibility mouseup, blur, or a newer gesture may finish it first.
      this.pendingRelease = this.window.setTimeout(() => {
        this.pendingRelease = undefined;
        this.finish(event, session);
      }, 0);
    } else {
      this.finish(event, session);
    }
  };

  finish(event: MouseEvent, session: PointerSession): void {
    const view = this.view;
    if (view.isDestroyed || this.session !== session) return;
    const cancelled = event.type === 'pointercancel' || this.interrupted;
    const nativeOwner = event.type === 'mouseup' ? session.nativeMouseSelection : !cancelled;
    const pointer = normalizationKey.getState(view.state);
    const textRelease = !cancelled && !pointer?.modelOwned &&
      (pointer?.pointerSelection || nativeOwner && !event.defaultPrevented);
    this.release(textRelease);
    // Selection activity during a press can still end in a caret: clicking inside an
    // existing range with slight movement collapses it on release. The final native
    // endpoint determines repaint eligibility, independently of that earlier activity.
    if (textRelease && event.type === 'mouseup') this.repaintCaret();
  }

  repaintCaret(): void {
    const view = this.view;
    if (
      !(view.state.selection instanceof TextSelection) || !view.state.selection.empty ||
      !view.hasFocus() || view.composing || compositionState(view.state)?.isComposing
    ) return;
    const native = getSelection(view.root);
    if (
      !native?.isCollapsed || !native.anchorNode || !isEditableSourcePoint(view, native.anchorNode) ||
      view.posAtDOM(native.anchorNode, native.anchorOffset, 1) !== view.state.selection.head
    ) return;
    // Source expansion changes the caret's geometry. Unlike collapse() to the same
    // endpoint, setBaseAndExtent() updates WebKit's painted caret after this reflow.
    native.setBaseAndExtent(native.anchorNode, native.anchorOffset, native.anchorNode, native.anchorOffset);
  }

  dragStart = (event: DragEvent): void => {
    const session = this.session;
    if (
      !session || this.interrupted || event.defaultPrevented || !event.dataTransfer ||
      !(event.target instanceof this.window.Node) || !this.view.dom.contains(event.target)
    ) return;
    // Window bubble follows PM's dragstart serialization and selection ownership. Keep
    // the same frozen geometry until the browser's drop hit test and PM's edit finish.
    this.clearNativeDrag();
    const end = () => {
      if (this.session === session) this.release(false);
    };
    session.nativeDrag = { source: event.target, end };
    event.target.addEventListener('dragend', end);
    this.cancelRelease();
  };

  dragEnd = (): void => {
    // Drop bubbles here after PM has inserted/moved the slice and chosen its selection.
    // No DOM reread or endpoint normalization may replace that command-owned selection.
    // Also release on dragend without a drop, including a cancelled/out-of-editor drag.
    if (this.session?.nativeDrag) this.release(false);
  };

  windowBlur = (): void => {
    this.blur();
  };

  clearNativeDrag(): void {
    const drag = this.session?.nativeDrag;
    if (!drag) return;
    drag.source.removeEventListener('dragend', drag.end);
    this.session!.nativeDrag = null;
  }

  cancelRelease(): void {
    if (this.pendingRelease !== undefined) this.window.clearTimeout(this.pendingRelease);
    this.pendingRelease = undefined;
  }

  release(normalize: boolean): void {
    this.clearNativeDrag();
    this.session = undefined;
    const view = this.view;
    const pointer = normalizationKey.getState(view.state);
    // Shift-click, native word selection and dragging all produce directed text ranges. Their
    // original painted source, not which mouse action produced the range, determines whether
    // hidden boundaries may expand. A single collapsed click has no range to normalize.
    const selected = view.state.selection;
    const shouldNormalize = normalize && selected instanceof TextSelection && !selected.empty;
    if (!pointer?.isPointerActive && !pointer?.isPointerSelecting && !shouldNormalize) return;
    finishPointerSelection(view, shouldNormalize);
  }

  change(change: NormalizationChange): void {
    const previous = normalizationKey.getState(this.view.state);
    const activeChanged = change.isPointerActive !== undefined && change.isPointerActive !== previous?.isPointerActive;
    const selectingChanged = change.isPointerSelecting !== undefined &&
      change.isPointerSelecting !== previous?.isPointerSelecting;
    const presentationChanged = change.presentationId !== undefined &&
      change.presentationId !== previous?.presentationId;
    if (activeChanged || selectingChanged || presentationChanged) {
      this.view.dispatch(this.view.state.tr.setMeta(normalizationKey, change).setMeta('addToHistory', false));
    }
  }
}

/** Whether a DOM point belongs to editable source that agrees with the current document. */
export function isEditableSourcePoint(view: EditorView, node: DOMNode): boolean {
  if (!view.dom.contains(node)) return false;
  for (let element = node.nodeType === 1 ? node as Element : node.parentElement; element && element !== view.dom; element = element.parentElement) {
    if (element.getAttribute('contenteditable') === 'false') return false;
  }
  if (node.nodeType !== 3) return true;
  // Unparsed native text changes still belong to PM's DOM observer, not the old model's offsets.
  const from = view.posAtDOM(node, 0, 1);
  const to = view.posAtDOM(node, node.nodeValue!.length, 1);
  return from >= 0 && to >= from && to <= view.state.doc.content.size &&
    to - from === node.nodeValue!.length && view.state.doc.textBetween(from, to) === node.nodeValue;
}
