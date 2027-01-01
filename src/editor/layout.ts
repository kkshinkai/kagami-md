/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { Plugin, type PluginView } from 'prosemirror-state';
import type { DOMNode } from './dom.js';

/** A host preview is a layout boundary. Its descendants belong to the renderer. */
const boxSelector = '[data-block-box], .md-expression-preview';

/** Editable root whose view owns the shared layout observer. */
interface LayoutRoot extends HTMLElement {
  layoutView?: LayoutView;
}

/** Install the observer owner before plugins that subscribe to layout changes. */
export function layout(): Plugin {
  return new Plugin({ view: view => new LayoutView(view.dom as LayoutRoot) });
}

/** Create observation on the first subscription and release it with the last. */
class LayoutView implements PluginView {
  private observer?: LayoutObserver;

  /** Attach the subscription point before other plugin views mount. */
  constructor(private readonly dom: LayoutRoot) { dom.layoutView = this; }

  /** Subscribe a painter to the root's layout invalidations. */
  subscribe(paint: () => void): LayoutSubscription {
    this.observer ??= new LayoutObserver(this.dom, () => { this.observer = undefined; });
    return this.observer.subscribe(paint);
  }

  /** Follow document and viewport changes even when the same painters remain subscribed. */
  update(): void {
    this.observer?.refreshAncestors(false);
  }

  /** Release observers and remove the root's subscription point. */
  destroy(): void {
    this.observer?.destroy();
    this.observer = undefined;
    delete this.dom.layoutView;
  }
}

/** One painter's scheduling and lifetime on an editable root. */
export interface LayoutSubscription {
  /** Queue only this subscriber for the next frame. Calls after destruction do nothing. */
  schedule(): void;
  /** Rebind inherited styles after the editor moves to another container. */
  refreshAncestors(): void;
  /** Cancel this subscriber's pending work; the last subscriber releases observation. */
  destroy(): void;
}

/** One observer per editable root tracks block sizes, fonts and inherited styles. Subscribers
 * share layout invalidations and a frame, but retain independent scheduling and teardown.
 * An inactive painter releases its subscription; the last one releases observation. */
export function observeLayout(dom: HTMLElement, paint: () => void): LayoutSubscription {
  return (dom as LayoutRoot).layoutView!.subscribe(paint);
}

/** A painter with its own pending flag in the shared frame queue. */
interface LayoutSubscriber {
  readonly paint: () => void;
}

/** Observe the editable subtree and its current display environment for every subscribed painter. */
class LayoutObserver {
  private document: Document;
  private win: Window | null;
  private viewport: VisualViewport | null;
  private readonly resize?: ResizeObserver;
  private readonly mutations: MutationObserver;
  private readonly themes: MutationObserver;
  private readonly sizes = new Set<Element>();
  private readonly subscribers = new Set<LayoutSubscriber>();
  private readonly pending = new Set<LayoutSubscriber>();
  private frame = 0;

  /** Bind the initial document and track the sizes of mounted block boxes. */
  constructor(private readonly dom: HTMLElement, private readonly released: () => void) {
    this.document = dom.ownerDocument;
    this.win = this.document.defaultView;
    this.viewport = this.win?.visualViewport ?? null;
    // Nonvisual hosts have mutation invalidation but no layout engine or size observer.
    this.resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(this.invalidate);
    this.mutations = new MutationObserver(records => {
      for (const record of records) {
        if (record.type === 'childList') {
          for (const node of record.removedNodes) this.updateSubtree(node);
          for (const node of record.addedNodes) this.updateSubtree(node);
        } else if (record.attributeName === 'data-block-box') {
          this.updateSize(record.target as Element);
        }
      }
      this.invalidate();
    });
    this.mutations.observe(dom, { subtree: true, childList: true, attributes: true, characterData: true });
    this.themes = new MutationObserver(this.invalidate);
    this.refreshAncestors();
    dom.addEventListener('load', this.invalidate, true);
    this.listen(true);
    this.updateSubtree(dom);
  }

  /** Queue or cancel this painter independently of any other painter on the same root. */
  subscribe(paint: () => void): LayoutSubscription {
    const subscriber = { paint };
    this.subscribers.add(subscriber);
    return {
      schedule: () => {
        if (!this.subscribers.has(subscriber)) return;
        this.pending.add(subscriber);
        this.schedule();
      },
      refreshAncestors: () => {
        if (this.subscribers.has(subscriber)) this.refreshAncestors();
      },
      destroy: () => this.unsubscribe(subscriber),
    };
  }

  /** Release the painter's pending frame and tear down observation when the last painter leaves. */
  private unsubscribe(subscriber: LayoutSubscriber): void {
    if (!this.subscribers.delete(subscriber)) return;
    this.pending.delete(subscriber);
    if (!this.pending.size) {
      this.win?.cancelAnimationFrame(this.frame);
      this.frame = 0;
    }
    if (this.subscribers.size) return;
    this.destroy();
    this.released();
  }

  /** Cancel pending painting on the bound window and detach all observers and listeners. */
  destroy(): void {
    this.win?.cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.pending.clear();
    this.subscribers.clear();
    this.resize?.disconnect();
    this.mutations.disconnect();
    this.themes.disconnect();
    this.dom.removeEventListener('load', this.invalidate, true);
    this.listen(false);
  }

  /** Bind or release the exact document, window, and visual viewport that drive this observer. */
  private listen(add: boolean): void {
    if (add) {
      this.document.fonts?.addEventListener('loadingdone', this.invalidate);
      this.document.addEventListener('scroll', this.invalidate, true);
      this.win?.addEventListener('resize', this.invalidate);
      this.viewport?.addEventListener('resize', this.invalidate);
      this.viewport?.addEventListener('scroll', this.invalidate);
    } else {
      this.document.fonts?.removeEventListener('loadingdone', this.invalidate);
      this.document.removeEventListener('scroll', this.invalidate, true);
      this.win?.removeEventListener('resize', this.invalidate);
      this.viewport?.removeEventListener('resize', this.invalidate);
      this.viewport?.removeEventListener('scroll', this.invalidate);
    }
  }

  /** Rebind inherited styles on request or after adoption. Routine updates only check the display environment. */
  refreshAncestors(refreshStyles = true): void {
    const document = this.dom.ownerDocument;
    const win = document.defaultView;
    const viewport = win?.visualViewport ?? null;
    if (document !== this.document || win !== this.win || viewport !== this.viewport) {
      this.win?.cancelAnimationFrame(this.frame);
      this.frame = 0;
      this.listen(false);
      this.document = document;
      this.win = win;
      this.viewport = viewport;
      this.listen(true);
      this.invalidate();
    } else if (!refreshStyles) {
      return;
    }
    this.themes.disconnect();
    for (let ancestor = this.dom.parentElement; ancestor; ancestor = ancestor.parentElement) {
      this.themes.observe(ancestor, { attributes: true, attributeFilter: ['class', 'style'] });
    }
    this.themes.observe(document.head, { subtree: true, childList: true, characterData: true, attributes: true });
  }

  /** Reconcile size observation for the added or removed block boxes in this subtree. */
  private updateSubtree(node: DOMNode): void {
    if (node.nodeType !== 1) return;
    const element = node as Element;
    this.updateSize(element);
    for (const block of element.querySelectorAll(boxSelector)) this.updateSize(block);
  }

  /** Observe the root and its mounted block boxes while they belong to this view. */
  private updateSize(element: Element): void {
    const present = element === this.dom || this.dom.contains(element) && element.matches(boxSelector);
    if (present && !this.sizes.has(element)) {
      this.sizes.add(element);
      this.resize?.observe(element);
    } else if (!present && this.sizes.delete(element)) {
      this.resize?.unobserve(element);
    }
  }

  /** Queue all active painters for one shared animation frame. */
  private invalidate = (): void => {
    for (const subscriber of this.subscribers) this.pending.add(subscriber);
    this.schedule();
  };

  /** Paint queued subscribers once in the current window, isolating subscriber exceptions. */
  private schedule(): void {
    const win = this.win;
    if (!win || !this.pending.size || this.frame) return;
    this.frame = win.requestAnimationFrame(() => {
      this.frame = 0;
      const pending = [...this.pending];
      this.pending.clear();
      for (const subscriber of pending) {
        if (!this.subscribers.has(subscriber)) continue;
        try {
          subscriber.paint();
        } catch (error) {
          win.reportError(error);
        }
      }
    });
  }
}
