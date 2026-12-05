/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { Emitter, type Event } from '@llvkagami/event';
import { AbstractDisposable } from '@llvkagami/lifecycle';
import { check, createIcon } from './icon.js';
import { isNode, type Popup } from './popup.js';

let menus = 0;

/** One rendered executable menu item and its row element. */
interface Row {
  readonly element: HTMLElement;
  readonly item: Menu.ExecutableItem;
}

/**
 * Keyboard-navigable ARIA menu built from pure item descriptors.
 * Activating an enabled item emits its `id` on {@link onDidChoose}; the owner decides what command runs and when to close.
 */
export class Menu extends AbstractDisposable implements Popup.IContent {
  public readonly element: HTMLElement;

  private readonly _onDidChoose = this._register(new Emitter<string>());
  /** Emits the `id` of an enabled item activated by click, Enter, or Space. */
  public get onDidChoose(): Event<string> { return this._onDidChoose.event; }

  private readonly _rows: Row[] = [];

  public constructor(document: Document, items: readonly Menu.Item[], label: string) {
    super();
    this.element = document.createElement('div');
    this.element.className = 'kagami-menu';
    this.element.id = `kagami-menu-${++menus}`;
    this.element.setAttribute('role', 'menu');
    this.element.setAttribute('aria-label', label);
    for (const item of items) this._append(item);
    if (!this._rows.length) this.element.tabIndex = -1;
    this.element.addEventListener('keydown', this._onKeyDown);
    this.element.addEventListener('click', this._onClick);
    this.element.addEventListener('pointermove', this._onPointerMove);
  }

  /** Joins non-empty item groups with a single separator between adjacent groups. */
  public static join(...groups: readonly (readonly Menu.Item[])[]): Menu.Item[] {
    const result: Menu.Item[] = [];
    for (const group of groups) {
      if (!group.length) continue;
      if (result.length) result.push({ type: 'separator' });
      result.push(...group);
    }
    return result;
  }

  /** Focuses the preferred enabled checked item, falling back to the first enabled row or menu root. */
  public focus(): void {
    const row = this._rows.find(({ item }) => !item.disabled && item.type !== 'action' && item.checked)
      ?? this._rows.find(({ item }) => !item.disabled)
      ?? this._rows[0];
    (row?.element ?? this.element).focus();
  }

  /** Removes the menu element and detaches its keyboard and pointer listeners. */
  public override dispose(): void {
    this.element.removeEventListener('keydown', this._onKeyDown);
    this.element.removeEventListener('click', this._onClick);
    this.element.removeEventListener('pointermove', this._onPointerMove);
    this.element.remove();
    super.dispose();
  }

  private _append(item: Menu.Item): void {
    const document = this.element.ownerDocument;
    const element = this.element.appendChild(document.createElement('div'));
    switch (item.type) {
      case 'separator':
        element.className = 'kagami-menu-separator';
        element.setAttribute('role', 'separator');
        return;
      case 'heading':
        element.className = 'kagami-menu-heading';
        element.setAttribute('role', 'presentation');
        element.textContent = item.label;
        return;
      case 'action':
        element.setAttribute('role', 'menuitem');
        break;
      case 'radio':
        element.setAttribute('role', 'menuitemradio');
        break;
      case 'checkbox':
        element.setAttribute('role', 'menuitemcheckbox');
        break;
      default:
        return item satisfies never;
    }
    element.className = 'kagami-menu-item';
    element.tabIndex = -1;
    if (item.disabled) element.setAttribute('aria-disabled', 'true');
    if (item.destructive) element.dataset.destructive = 'true';
    if (item.icon) element.append(createIcon(document, item.icon));
    element.appendChild(document.createElement('span')).textContent = item.label;
    if (item.type !== 'action') {
      element.setAttribute('aria-checked', String(item.checked));
      const mark = element.appendChild(createIcon(document, check));
      mark.classList.add('kagami-menu-check');
    }
    this._rows.push({ element, item });
  }

  private _findRow(target: EventTarget | null): Row | undefined {
    return isNode(target) ? this._rows.find(row => row.element.contains(target)) : undefined;
  }

  private _choose(item: Menu.ExecutableItem): void {
    if (item.disabled) return;
    this._onDidChoose.fire(item.id);
  }

  private _move(index: number): void {
    const count = this._rows.length;
    if (count) this._rows[(index + count) % count]!.element.focus();
  }

  private readonly _onClick = (event: MouseEvent): void => {
    const row = this._findRow(event.target);
    if (row) this._choose(row.item);
  };

  private readonly _onPointerMove = (event: PointerEvent): void => {
    const row = this._findRow(event.target);
    if (row && !row.item.disabled) row.element.focus();
  };

  private readonly _onKeyDown = (event: KeyboardEvent): void => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.altKey || event.metaKey || event.ctrlKey) return;
    const active = (this.element.getRootNode() as Document | ShadowRoot).activeElement;
    const current = this._rows.findIndex(row => row.element === active);
    switch (event.key) {
      case 'ArrowDown':
        this._move(current + 1);
        break;
      case 'ArrowUp':
        this._move(current < 0 ? -1 : current - 1);
        break;
      case 'Home':
        this._move(0);
        break;
      case 'End':
        this._move(-1);
        break;
      case 'Enter':
      case ' ':
        if (current >= 0) this._choose(this._rows[current]!.item);
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  };
}

export namespace Menu {
  /** Shared pure-data fields for executable menu rows. */
  interface BaseItem {
    readonly id: string;
    readonly label: string;
    readonly icon?: string;
    readonly destructive?: boolean;
    readonly disabled?: boolean;
  }

  /** Stateless command item. */
  export interface Action extends BaseItem {
    readonly type: 'action';
  }

  /** Mutually exclusive choice within a group. */
  export interface Radio extends BaseItem {
    readonly type: 'radio';
    readonly checked: boolean;
  }

  /** Independently toggleable choice. */
  export interface Checkbox extends BaseItem {
    readonly type: 'checkbox';
    readonly checked: boolean;
  }

  /** Visual divider between item groups. */
  export interface Separator {
    readonly type: 'separator';
  }

  /** Section heading preceding a group of items. */
  export interface Heading {
    readonly type: 'heading';
    readonly label: string;
  }

  /** An item that can receive keyboard focus and fire {@link Menu.onDidChoose}. */
  export type ExecutableItem = Action | Radio | Checkbox;

  /** One entry in a {@link Menu}. */
  export type Item = ExecutableItem | Separator | Heading;
}
