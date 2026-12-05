/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { AbstractDisposable, MutableDisposable } from '@llvkagami/lifecycle';
import { KagamiMD } from '../editor/editor.js';
import { CompletionList } from './completion.js';
import { calloutIcons, frontmatterValueTypeIcons, icons } from './icon.js';
import { Menu } from './menu.js';
import { Picker } from './picker.js';
import { Popup } from './popup.js';

/** One completion candidate paired with the value committed via `apply-trigger`. */
interface CompletionCandidate extends CompletionList.Item {
  readonly value: string;
}

/** Value type paired with its menu label. */
type FrontmatterTypeEntry = readonly [valueType: KagamiMD.FrontmatterValueType, label: string];

/** Table alignment paired with its menu label and optional icon. */
type TableAlignmentEntry = readonly [align: KagamiMD.TableAlign, label: string, icon?: string];

/** Table row or column control click event. */
type TableControlEvent = Extract<KagamiMD.ControlClickEvent, { readonly type: 'table-row' | 'table-column' }>;

const COMPLETION_LABELS: Readonly<Record<KagamiMD.Trigger['type'], { readonly label: string; readonly status: string }>> = {
  tag: { label: 'Tag suggestions', status: 'No matching tags.' },
  wikilink: { label: 'Wikilink suggestions', status: 'No matching notes.' },
  callout: { label: 'Callout suggestions', status: 'No matching callout types.' },
};

const FRONTMATTER_TYPES: readonly FrontmatterTypeEntry[] = [
  ['string', 'Text'],
  ['number', 'Number'],
  ['boolean', 'Boolean'],
  ['null', 'Null'],
  ['array', 'Array'],
  ['object', 'Object'],
];

const TABLE_ALIGNMENTS: readonly TableAlignmentEntry[] = [
  ['default', 'Default'],
  ['left', 'Align left', icons.alignLeft],
  ['center', 'Align center', icons.alignCenter],
  ['right', 'Align right', icons.alignRight],
];

/** Whether two triggers describe the same search query, independent of document offsets and caret geometry. */
function sameQuery(a: KagamiMD.Trigger, b: KagamiMD.Trigger): boolean {
  if (a.id !== b.id || a.type !== b.type || a.query !== b.query) return false;
  switch (a.type) {
    case 'wikilink':
      return b.type === 'wikilink' && a.embed === b.embed && a.alias === b.alias;
    case 'tag':
    case 'callout':
      return true;
    default:
      return a satisfies never;
  }
}

/** Matches a primary command shortcut (`Cmd` or `Ctrl` without `Alt`). */
function isModShortcut(event: KeyboardEvent, key: string): boolean {
  return !event.altKey && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === key;
}

/**
 * Standard out-of-the-box widget coordinator connecting a {@link KagamiMD} instance
 * to {@link Picker}, {@link Menu}, {@link Popup}, and {@link CompletionList}.
 */
export class KagamiWidgets extends AbstractDisposable {
  private readonly _editor: KagamiMD;
  private readonly _document: Document;
  private readonly _portal: Element | ShadowRoot;
  private readonly _completions: CompletionList<CompletionCandidate>;
  private readonly _controlSession = this._register(new MutableDisposable<ControlPopupSession>());
  private _tags: readonly string[];
  private _pages: readonly string[];
  private _activeTrigger: KagamiMD.Trigger | null = null;

  public constructor(editor: KagamiMD, options: KagamiWidgets.Options = {}) {
    super();
    this._editor = editor;
    this._document = editor.dom.ownerDocument;
    this._portal = Popup.portal(editor.dom);
    this._tags = [...new Set(options.tags)];
    this._pages = [...new Set(options.pages)];

    this._completions = this._register(new CompletionList<CompletionCandidate>(this._document, {
      container: this._portal,
      inside: editor.dom,
    }));
    this._register(this._completions.onDidChoose(this._onDidChooseCompletion, this));
    this._register(this._completions.onDidDismiss(this._dismissCompletion, this));

    this._register(editor.onDidClickControl(this._onDidClickControl, this));
    this._register(editor.onDidChangeAnchor(this._onDidChangeAnchor, this));
    this._register(editor.onDidChangeTrigger(this._onDidChangeTrigger, this));
    this._register(editor.onDidInterceptKey(this._onDidInterceptKey, this));
    this._register(editor.onDidChangeFocus(this._onDidChangeFocus, this));

    this._onDidChangeTrigger(editor.getTrigger());
  }

  /** Replaces the tag completion catalog used for `#tag` triggers. */
  public setTags(tags: readonly string[]): void {
    this._tags = [...new Set(tags)];
  }

  /** Replaces the page completion catalog used for `[[wikilink]]` triggers. */
  public setPages(pages: readonly string[]): void {
    this._pages = [...new Set(pages)];
  }

  /** Closes any currently open control popup or completion list. */
  public closeWidgets(): void {
    this._closeControl(true);
    this._closeCompletion();
  }

  /** @internal */
  public onSessionClosed(session: ControlPopupSession): void {
    if (this._controlSession.value !== session) return;
    this._controlSession.clearAndLeak();
    session.dispose();
    if (this._editor.isDisposed()) return;
    const widget = this._editor.getWidgetState();
    if (widget?.type === 'control' && widget.controlId === session.controlId) {
      this._editor.setWidgetState(null);
    }
  }

  /** @internal */
  public isCurrentSession(session: ControlPopupSession): boolean {
    return this._controlSession.value === session && !this._editor.isDisposed();
  }

  /** Disposes listeners first, then closes any active presentations. */
  public override dispose(): void {
    this._closeControl(true);
    this._closeCompletion();
    super.dispose();
  }

  private _onDidClickControl(event: KagamiMD.ControlClickEvent): void {
    this._closeCompletion();
    if (this._controlSession.value?.controlId === event.controlId) {
      this._closeControl(true);
      return;
    }
    this._closeControl(false);
    const session = new ControlPopupSession(this, this._editor, this._document, this._portal, event);
    if (!session.isOpen()) {
      session.dispose();
      return;
    }
    this._controlSession.value = session;
    this._editor.setWidgetState({
      type: 'control',
      controlId: event.controlId,
      ...(session.controlsId ? { controlsId: session.controlsId } : {}),
    });
  }

  private _onDidChangeAnchor(event: KagamiMD.AnchorChangeEvent): void {
    const session = this._controlSession.value;
    if (!session || session.controlId !== event.controlId) return;
    session.setAnchorRect(event.rect);
  }

  private _closeControl(releaseWidgetState: boolean): void {
    const session = this._controlSession.clearAndLeak();
    if (!session) return;
    session.dispose();
    if (!releaseWidgetState || this._editor.isDisposed()) return;
    const widget = this._editor.getWidgetState();
    if (widget?.type === 'control' && widget.controlId === session.controlId) {
      this._editor.setWidgetState(null);
    }
  }

  private _onDidChangeTrigger(trigger: KagamiMD.Trigger | null): void {
    if (!trigger) {
      this._closeCompletion();
      return;
    }
    if (this._activeTrigger && sameQuery(this._activeTrigger, trigger)) {
      this._activeTrigger = trigger;
      this._completions.setRect(trigger.rect);
      return;
    }
    if (!this._editor.hasFocus()) return;
    const items = this._searchTriggerItems(trigger);
    if (!items) {
      this._closeCompletion();
      return;
    }
    this._closeControl(false);
    this._activeTrigger = trigger;
    this._completions.show({
      ...COMPLETION_LABELS[trigger.type],
      type: trigger.type,
      items,
      rect: trigger.rect,
    });
    const keys = items.length ? ['ArrowUp', 'ArrowDown', 'Enter', 'Tab', 'Escape'] : ['Escape'];
    this._editor.setWidgetState({ type: 'trigger', triggerId: trigger.id, keys });
  }

  private _onDidInterceptKey(event: KagamiMD.InterceptedKeyEvent): void {
    if (!this._activeTrigger || event.type !== 'trigger' || event.triggerId !== this._activeTrigger.id) return;
    switch (event.key) {
      case 'ArrowUp':
        this._completions.move(-1);
        break;
      case 'ArrowDown':
        this._completions.move(1);
        break;
      case 'Enter':
      case 'Tab':
        this._completions.accept();
        break;
      case 'Escape':
        this._dismissCompletion();
        break;
    }
  }

  private _onDidChangeFocus(event: KagamiMD.FocusChangeEvent): void {
    if (!event.focused) {
      this._dismissCompletion();
    }
  }

  private _onDidChooseCompletion(candidate: CompletionCandidate): void {
    if (!this._activeTrigger || this._editor.isDisposed()) return;
    if (this._editor.execute({ type: 'apply-trigger', triggerId: this._activeTrigger.id, value: candidate.value })) {
      this._closeCompletion();
    }
  }

  private _dismissCompletion(): void {
    const trigger = this._activeTrigger;
    if (!trigger || this._editor.isDisposed()) return;
    this._editor.execute({ type: 'dismiss-trigger', triggerId: trigger.id });
    if (this._activeTrigger === trigger) {
      this._closeCompletion();
    }
  }

  private _closeCompletion(): void {
    const trigger = this._activeTrigger;
    if (!trigger) return;
    this._activeTrigger = null;
    this._completions.hide();
    if (!this._controlSession.value && !this._editor.isDisposed()) {
      const widget = this._editor.getWidgetState();
      if (widget?.type === 'trigger' && widget.triggerId === trigger.id) {
        this._editor.setWidgetState(null);
      }
    }
  }

  private _searchTriggerItems(trigger: KagamiMD.Trigger): readonly CompletionCandidate[] | null {
    const prefix = `${trigger.id}:${trigger.type}:`;
    const wanted = trigger.query.toLowerCase();
    switch (trigger.type) {
      case 'tag':
      case 'wikilink': {
        const names = trigger.type === 'tag' ? this._tags : this._pages;
        const icon = trigger.type === 'tag' ? icons.tag : icons.page;
        if (!names.length) return null;
        return names
          .filter(value => value.toLowerCase().includes(wanted))
          .slice(0, 8)
          .map(value => ({ key: prefix + value, value, label: value, icon }));
      }
      case 'callout':
        return KagamiMD.calloutTypes
          .filter(choice => choice.value.startsWith(wanted) || choice.label.toLowerCase().startsWith(wanted))
          .map(({ value, label }) => ({ key: prefix + value, value, label, icon: calloutIcons[value] }));
      default:
        return trigger satisfies never;
    }
  }
}

export namespace KagamiWidgets {
  /** Optional completion catalogs supplied to {@link KagamiWidgets}. */
  export interface Options {
    readonly tags?: readonly string[];
    readonly pages?: readonly string[];
  }
}

/** Owns one open block-control popup (`Picker` or `Menu`) and routes its pure-JSON commands. */
class ControlPopupSession extends AbstractDisposable {
  public readonly controlId: number;
  public readonly controlsId: string | undefined;

  private readonly _owner: KagamiWidgets;
  private readonly _editor: KagamiMD;
  private readonly _event: KagamiMD.ControlClickEvent;
  private readonly _target: { readonly type: 'control'; readonly controlId: number };
  private readonly _popup: Popup;

  public constructor(
    owner: KagamiWidgets,
    editor: KagamiMD,
    document: Document,
    portal: Element | ShadowRoot,
    event: KagamiMD.ControlClickEvent,
  ) {
    super();
    this._owner = owner;
    this._editor = editor;
    this._event = event;
    this.controlId = event.controlId;
    this._target = { type: 'control', controlId: event.controlId };

    const baseOptions: Popup.Options = {
      anchorRect: event.rect,
      container: portal,
      fallbackFocus: editor,
    };
    this._popup = this._openWidget(document, event, baseOptions);
    this.controlsId = this._popup.controlsId;
    this._register(this._popup.onDidKeyDown(this._onPopupKeyDown, this));
    this._register(this._popup.onDidClose(this._onPopupClosed, this));
  }

  public isOpen(): boolean {
    return this._popup.isOpen();
  }

  public setAnchorRect(rect: Popup.Rect | null): void {
    this._popup.setAnchorRect(rect);
  }

  private _openWidget(document: Document, event: KagamiMD.ControlClickEvent, baseOptions: Popup.Options): Popup {
    switch (event.type) {
      case 'code-block-language': {
        const picker = this._register(new Picker(document, {
          label: 'Code block language',
          placeholder: 'Search languages…',
          items: KagamiMD.codeBlockLanguages,
          current: event.language,
          allowCustom: true,
        }));
        this._register(picker.onDidChoose(this._onChooseLanguage, this));
        return this._register(new Popup(picker, { ...baseOptions, align: 'end' }));
      }
      case 'callout-type': {
        const menu = this._register(new Menu(document, this._buildCalloutItems(event.calloutType), 'Callout type'));
        this._register(menu.onDidChoose(this._onChooseCalloutAction, this));
        return this._register(new Popup(menu, baseOptions));
      }
      case 'frontmatter-entry': {
        const label = event.entryType === 'item' ? 'Item actions' : 'Property actions';
        const menu = this._register(new Menu(document, this._buildFrontmatterItems(event.value, event.convertibleTo), label));
        this._register(menu.onDidChoose(this._onChooseFrontmatterAction, this));
        return this._register(new Popup(menu, baseOptions));
      }
      case 'table-row':
      case 'table-column': {
        const isRow = event.type === 'table-row';
        const label = isRow ? 'Row actions' : 'Column actions';
        const menu = this._register(new Menu(document, this._buildTableItems(event), label));
        this._register(menu.onDidChoose(this._onChooseTableAction, this));
        return this._register(new Popup(menu, {
          ...baseOptions,
          sides: isRow ? ['right', 'left'] : ['below', 'above'],
          align: 'center',
        }));
      }
      default:
        return event satisfies never;
    }
  }

  private _isBound(): boolean {
    if (!this._owner.isCurrentSession(this)) return false;
    const widget = this._editor.getWidgetState();
    return widget?.type === 'control' && widget.controlId === this.controlId;
  }

  private _execute(command: KagamiMD.Command): boolean {
    return this._owner.isCurrentSession(this) && this._editor.execute(command);
  }

  private _onChooseLanguage(language: string): void {
    if (!this._owner.isCurrentSession(this)) {
      this._popup.close('closed');
      return;
    }
    if (this._event.type === 'code-block-language' && language === this._event.language) {
      this._popup.close('closed');
      return;
    }
    if (this._execute({ type: 'set-code-block-language', target: this._target, language }) || !this._isBound()) {
      this._popup.close('closed');
    }
  }

  private _buildCalloutItems(current: KagamiMD.CalloutType): Menu.Item[] {
    return Menu.join(
      KagamiMD.calloutTypes.map(({ value, label }): Menu.Radio => ({
        type: 'radio',
        id: `type:${value}`,
        label,
        icon: calloutIcons[value],
        checked: value === current,
      })),
      [{
        type: 'action',
        id: 'convert-to-quote',
        label: 'Convert to quote',
        icon: icons.quote,
      }],
    );
  }

  private _onChooseCalloutAction(id: string): void {
    if (id === 'convert-to-quote') {
      this._execute({ type: 'convert-callout-to-quote', target: this._target });
    } else if (id.startsWith('type:')) {
      const calloutType = id.slice('type:'.length) as KagamiMD.CalloutType;
      this._execute({ type: 'set-callout-type', target: this._target, calloutType });
    }
    this._popup.close('closed');
  }

  private _buildFrontmatterItems(
    value: KagamiMD.FrontmatterEntryValue,
    convertibleTo: readonly KagamiMD.FrontmatterValueType[],
  ): Menu.Item[] {
    return Menu.join(
      this._buildFrontmatterTypeGroup('Convert to', value.type, FRONTMATTER_TYPES.filter(([type]) => convertibleTo.includes(type))),
      this._buildFrontmatterTypeGroup('Reset to', value.type, FRONTMATTER_TYPES.filter(([type]) => !convertibleTo.includes(type))),
      value.type === 'array' || value.type === 'object' ? [{
        type: 'checkbox',
        id: 'toggle-flow',
        label: 'Inline flow',
        icon: icons.inlineFlow,
        checked: value.layout === 'flow',
        disabled: value.layout === 'empty-flow',
      }] : [],
      [
        { type: 'action', id: 'insert:before', label: 'Insert above', icon: icons.above },
        { type: 'action', id: 'insert:after', label: 'Insert below', icon: icons.below },
        { type: 'action', id: 'move:before', label: 'Move up', icon: icons.above },
        { type: 'action', id: 'move:after', label: 'Move down', icon: icons.below },
      ],
      [{
        type: 'action',
        id: 'delete',
        label: 'Delete',
        icon: icons.remove,
        destructive: true,
      }],
    );
  }

  private _buildFrontmatterTypeGroup(
    heading: string,
    current: KagamiMD.FrontmatterValueType,
    choices: readonly FrontmatterTypeEntry[],
  ): Menu.Item[] {
    if (!choices.length) return [];
    return [
      { type: 'heading', label: heading },
      ...choices.map(([valueType, label]): Menu.Radio => ({
        type: 'radio',
        id: `type:${valueType}`,
        label,
        icon: frontmatterValueTypeIcons[valueType],
        checked: valueType === current,
      })),
    ];
  }

  private _onChooseFrontmatterAction(id: string): void {
    if (this._event.type !== 'frontmatter-entry') return;
    if (id.startsWith('type:')) {
      const valueType = id.slice('type:'.length) as KagamiMD.FrontmatterValueType;
      this._execute({ type: 'set-frontmatter-value-type', target: this._target, valueType });
    } else if (id === 'toggle-flow') {
      const { value } = this._event;
      if (value.type === 'array' || value.type === 'object') {
        this._execute({ type: 'set-frontmatter-flow', target: this._target, flow: value.layout !== 'flow' });
      }
    } else if (id === 'insert:before' || id === 'insert:after') {
      const side = id === 'insert:before' ? 'before' : 'after';
      this._execute({ type: 'insert-frontmatter-entry', target: this._target, side });
    } else if (id === 'move:before' || id === 'move:after') {
      const side = id === 'move:before' ? 'before' : 'after';
      this._execute({ type: 'move-frontmatter-entry', target: this._target, side });
    } else if (id === 'delete') {
      this._execute({ type: 'delete-frontmatter-entry', target: this._target });
    }
    this._popup.close('closed');
  }

  private _buildTableItems(event: TableControlEvent): Menu.Item[] {
    const isRow = event.type === 'table-row';
    const axis = isRow ? 'row' : 'column';
    const { index, count } = event;
    return Menu.join(
      [
        {
          type: 'action',
          id: 'insert:before',
          label: isRow ? 'Insert row above' : 'Insert column left',
          icon: isRow ? icons.rowAbove : icons.columnLeft,
        },
        {
          type: 'action',
          id: 'insert:after',
          label: isRow ? 'Insert row below' : 'Insert column right',
          icon: isRow ? icons.rowBelow : icons.columnRight,
        },
        {
          type: 'action',
          id: 'move:prev',
          label: isRow ? 'Move row up' : 'Move column left',
          disabled: index <= 0,
        },
        {
          type: 'action',
          id: 'move:next',
          label: isRow ? 'Move row down' : 'Move column right',
          disabled: index + 1 >= count,
        },
      ],
      event.type === 'table-column'
        ? TABLE_ALIGNMENTS.map(([align, label, icon]): Menu.Radio => ({
            type: 'radio',
            id: `align:${align}`,
            label,
            icon,
            checked: event.align === align,
          }))
        : [],
      [
        { type: 'action', id: 'copy', label: `Copy ${axis}`, icon: icons.copy },
        { type: 'action', id: 'cut', label: `Cut ${axis}`, icon: icons.cut },
      ],
      [{
        type: 'action',
        id: 'delete',
        label: `Delete ${axis}`,
        icon: icons.remove,
        destructive: true,
      }],
    );
  }

  private _onChooseTableAction(id: string): void {
    if (this._event.type !== 'table-row' && this._event.type !== 'table-column') return;
    const { index } = this._event;
    if (id === 'insert:before' || id === 'insert:after') {
      const side = id === 'insert:before' ? 'before' : 'after';
      this._execute({ type: 'insert-table-axis', target: this._target, side });
    } else if (id === 'move:prev') {
      this._execute({ type: 'move-table-axis', target: this._target, toIndex: index - 1 });
    } else if (id === 'move:next') {
      this._execute({ type: 'move-table-axis', target: this._target, toIndex: index + 1 });
    } else if (id.startsWith('align:')) {
      const align = id.slice('align:'.length) as KagamiMD.TableAlign;
      this._execute({ type: 'set-table-column-align', target: this._target, align });
    } else if (id === 'copy') {
      if (this._owner.isCurrentSession(this)) this._editor.copy(this._target);
    } else if (id === 'cut') {
      if (this._owner.isCurrentSession(this)) this._editor.cut(this._target);
    } else if (id === 'delete') {
      this._execute({ type: 'delete-table-axis', target: this._target });
    }
    this._popup.close('closed');
  }

  private _onPopupKeyDown(event: KeyboardEvent): void {
    if (!this._owner.isCurrentSession(this)) return;
    if (isModShortcut(event, 'z')) {
      const used = event.shiftKey ? this._editor.redo() : this._editor.undo();
      if (used) event.preventDefault();
      return;
    }
    if (!event.metaKey && event.ctrlKey && !event.altKey && event.key.toLowerCase() === 'y') {
      if (this._editor.redo()) event.preventDefault();
      return;
    }
    if (this._event.type !== 'table-row' && this._event.type !== 'table-column') return;
    if (isModShortcut(event, 'c') || isModShortcut(event, 'x')) {
      const copied = isModShortcut(event, 'c')
        ? this._editor.copy(this._target)
        : this._editor.cut(this._target);
      event.preventDefault();
      if (copied) this._popup.close('closed');
      return;
    }
    if (isModShortcut(event, 'v')) {
      this._editor.focus();
      this._popup.close('closed');
    }
  }

  private _onPopupClosed(): void {
    this._owner.onSessionClosed(this);
  }
}
