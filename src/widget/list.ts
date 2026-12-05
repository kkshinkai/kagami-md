/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { Emitter, type Event } from '@llvkagami/event';
import { AbstractDisposable } from '@llvkagami/lifecycle';
import { check, createIcon } from './icon.js';
import { isElement } from './popup.js';

/**
 * Non-focus-taking ARIA listbox whose owner controls the active option index.
 * Clicking an option chooses it without moving keyboard focus out of the editor or search input.
 */
export class List extends AbstractDisposable {
  public readonly element: HTMLElement;

  private readonly _onDidChoose = this._register(new Emitter<number>());
  /** The index of the option that was clicked. */
  public get onDidChoose(): Event<number> { return this._onDidChoose.event; }

  private readonly _onDidPoint = this._register(new Emitter<number>());
  /** The index of the option the pointer moved onto. */
  public get onDidPoint(): Event<number> { return this._onDidPoint.event; }

  private _active = -1;

  public constructor(document: Document, id: string, label: string) {
    super();
    this.element = document.createElement('div');
    this.element.className = 'kagami-list';
    this.element.id = id;
    this.element.setAttribute('role', 'listbox');
    this.element.setAttribute('aria-label', label);
    this.element.addEventListener('mousedown', this._onMouseDown);
    this.element.addEventListener('click', this._onClick);
    this.element.addEventListener('pointermove', this._onPointerMove);
  }

  /** Replaces all options and highlights the requested index if present. */
  public setItems(items: readonly List.Item[], active: number): void {
    this.element.replaceChildren(...items.map(item => this._drawItem(item)));
    this._active = -1;
    this.setActive(active);
  }

  /** Highlights and reveals one option, clearing the highlight for an out-of-range index. */
  public setActive(index: number): void {
    const children = this.element.children;
    if (this._active >= 0) children[this._active]?.setAttribute('aria-selected', 'false');
    const option = index >= 0 && index < children.length ? children[index] : undefined;
    this._active = option ? index : -1;
    if (option) {
      option.setAttribute('aria-selected', 'true');
      option.scrollIntoView({ block: 'nearest' });
    }
  }

  /** Removes the list element and detaches its pointer listeners. */
  public override dispose(): void {
    this.element.removeEventListener('pointermove', this._onPointerMove);
    this.element.removeEventListener('mousedown', this._onMouseDown);
    this.element.removeEventListener('click', this._onClick);
    this.element.remove();
    super.dispose();
  }

  private _drawItem(item: List.Item): HTMLElement {
    const document = this.element.ownerDocument;
    const option = document.createElement('div');
    option.className = 'kagami-list-item';
    option.id = item.id;
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', 'false');
    if (item.icon) option.append(createIcon(document, item.icon));
    const text = option.appendChild(document.createElement('span'));
    text.className = 'kagami-list-text';
    text.appendChild(document.createElement('span')).textContent = item.label;
    if (item.description) {
      const description = text.appendChild(document.createElement('span'));
      description.className = 'kagami-list-description';
      description.textContent = item.description;
    }
    if (item.current) {
      option.setAttribute('aria-description', 'Currently selected');
      option.appendChild(createIcon(document, check)).classList.add('kagami-list-check');
    }
    return option;
  }

  private _findIndex(target: EventTarget | null): number {
    const option = isElement(target) ? target.closest('.kagami-list-item') : null;
    return option ? [...this.element.children].indexOf(option) : -1;
  }

  private readonly _onMouseDown = (event: MouseEvent): void => {
    if (this._findIndex(event.target) >= 0) event.preventDefault();
  };

  private readonly _onClick = (event: MouseEvent): void => {
    const index = this._findIndex(event.target);
    if (index >= 0) this._onDidChoose.fire(index);
  };

  private readonly _onPointerMove = (event: PointerEvent): void => {
    const index = this._findIndex(event.target);
    if (index >= 0 && index !== this._active) this._onDidPoint.fire(index);
  };
}

export namespace List {
  /** One option rendered inside a {@link List}. */
  export interface Item {
    /** Persistent DOM element ID referenced by `aria-activedescendant`. */
    readonly id: string;
    readonly label: string;
    readonly description?: string;
    readonly icon?: string;
    readonly current?: boolean;
  }
}
