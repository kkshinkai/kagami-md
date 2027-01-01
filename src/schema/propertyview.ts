/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { Node } from 'prosemirror-model';
import type { PluginView } from 'prosemirror-state';
import { type EditorState, Plugin } from 'prosemirror-state';
import type { Decoration, DecorationSource, EditorView, NodeView, ViewMutationRecord } from 'prosemirror-view';
import { type BlockView, type ChildSequence, type HandleTarget, nodeView, registerBlockView, registerNodeView, syncNodeViewSequence } from '../editor/blockview.js';
import type { DOMNode } from '../editor/dom.js';
import type { KagamiMD } from '../editor/editor.js';
import { routeHistoryKey } from '../editor/input.js';
import { elementRect, type RegisteredControl, syncControlExpanded, unregisteredControl } from '../editor/widget.js';
import { frontmatterValueTypeIcons, referenceIcons } from '../frontmattericons.js';
import type { EditorLoc } from '../source/index.js';
import { canRunCommand } from '../state/input.js';
import { schema } from '../types/schema.js';
import { activeScalarPos, convertibleFrontmatterTypes, frontmatterKey, frontmatterValueType, insertFrontmatterEntry, isFlowCollection, isYAMLCollection, setFrontmatterBoolean } from './frontmatter.js';
import { FrontmatterView } from './frontmatterview.js';

/** ProseMirror updates a parent before its children. Read child roles once they are in place. */
interface PropertyViews {
  readonly controls: Set<EntryView | BooleanView | CollectionView>;
  readonly parents: Set<EntryView | CollectionView>;
}

/** Structured controls belong to the open property sheet, not the source draft. */
function structured(state: EditorState): boolean {
  const session = frontmatterKey.getState(state);
  return !session || (!session.collapsed && !session.source);
}

/** Coordinate property layout, editability and scalar focus after ProseMirror updates the view. */
class PropertyViewsController implements PluginView {
  private editable: boolean;
  private focused: HTMLElement | null = null;
  private keyboardFocus = false;

  /** Synchronize the structured controls once their enclosing EditorView has finished mounting. */
  constructor(
    private readonly view: EditorView,
    private readonly views: PropertyViews,
  ) {
    this.editable = view.editable;
    view.dom.addEventListener('pointerdown', this.onPointer, true);
    view.dom.addEventListener('mousedown', this.onPointer, true);
    view.dom.addEventListener('keydown', this.onKeyDown, true);
    view.dom.addEventListener('focus', this.syncFocus, true);
    view.dom.addEventListener('blur', this.syncFocus, true);
    this.update(view, view.state);
  }

  /** Only a change of editing mode affects every mounted control. */
  update(view: EditorView, previous: EditorState): void {
    const editableChanged = this.editable !== view.editable;
    this.editable = view.editable;
    const { controls, parents } = this.views;
    for (const parent of parents) {
      if (parent.view !== view) continue;
      parents.delete(parent);
      parent.syncChildren();
    }
    if (editableChanged || structured(view.state) !== structured(previous)) {
      for (const control of controls) if (control.view === view) control.sync();
    }
    if (view.state.doc.firstChild?.type === schema.nodes.yamlFrontMatter) {
      const dom = view.nodeDOM(0);
      const sheet = dom && nodeView(dom);
      if (sheet instanceof FrontmatterView) sheet.refresh(previous, editableChanged);
    }
    this.syncFocus();
  }

  /** Detach DOM focus listeners and clear active scalar focus markers. */
  destroy(): void {
    this.view.dom.removeEventListener('pointerdown', this.onPointer, true);
    this.view.dom.removeEventListener('mousedown', this.onPointer, true);
    this.view.dom.removeEventListener('keydown', this.onKeyDown, true);
    this.view.dom.removeEventListener('focus', this.syncFocus, true);
    this.view.dom.removeEventListener('blur', this.syncFocus, true);
    if (this.focused) {
      delete this.focused.dataset.focused;
      delete this.focused.dataset.focusVisible;
    }
    this.focused = null;
  }

  /** Clear keyboard-visible ring when focus changes originate from pointer presses. */
  private onPointer = (): void => {
    this.keyboardFocus = false;
    this.syncFocus();
  };

  /** Reveal keyboard focus ring when non-modifier navigation enters or moves inside front matter. */
  private onKeyDown = (event: KeyboardEvent): void => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === 'Shift' || event.key === 'Meta' || event.key === 'Control' || event.key === 'Alt') return;
    this.keyboardFocus = true;
    this.syncFocus();
  };

  /** Mirror active scalar focus onto `data-focused` and keyboard modality onto `data-focus-visible`. */
  private syncFocus = (): void => {
    const next = focusedScalarElement(this.view);
    if (next !== this.focused) {
      if (this.focused) {
        delete this.focused.dataset.focused;
        delete this.focused.dataset.focusVisible;
      }
      this.focused = next;
      if (this.focused) this.focused.dataset.focused = 'true';
    }
    if (this.focused && this.keyboardFocus !== (this.focused.dataset.focusVisible === 'true')) {
      if (this.keyboardFocus) this.focused.dataset.focusVisible = 'true';
      else delete this.focused.dataset.focusVisible;
    }
  };
}

/** Property views own their DOM; the plugin updates view-dependent presentation. */
export function propertyViews(editor?: KagamiMD): Plugin {
  const views: PropertyViews = { controls: new Set(), parents: new Set() };
  return new Plugin({
    props: {
      nodeViews: {
        yamlFrontMatter: (node, view, getPos) => registerNodeView(new FrontmatterView(node, view, getPos)),
        yamlPair: (node, view, getPos) => new EntryView(node, view, getPos, views, editor),
        yamlScalar: (node, view, getPos) => valueView(node, view, getPos, views, editor),
        yamlMapping: (node, view, getPos) => valueView(node, view, getPos, views, editor),
        yamlSequence: (node, view, getPos) => valueView(node, view, getPos, views, editor),
      },
    },
    view: view => new PropertyViewsController(view, views),
  });
}

/** Return the mounted scalar element for the `yamlScalar` node at `pos`. */
export function scalarDOM(view: EditorView, pos: number): HTMLElement | null {
  const dom = view.nodeDOM(pos);
  if (!dom || dom.nodeType !== 1) return null;
  const registered = nodeView(dom);
  // Sequence items mount `EntryView` at `pos` wrapping the inner `ScalarView` or `BooleanView`, whereas map
  // properties mount the key and value views directly at their scalar positions.
  if (registered instanceof EntryView) return registered.scalarDOM;
  if (registered instanceof ScalarView || registered instanceof BooleanView) return dom as HTMLElement;
  if (registered) return null;
  return dom as HTMLElement;
}

/** Return the currently focused YAML scalar DOM element when the editor holds focus, or `null`. */
function focusedScalarElement(view: EditorView): HTMLElement | null {
  if (view.isDestroyed || !view.hasFocus()) return null;
  const pos = activeScalarPos(view.state);
  return pos !== null ? scalarDOM(view, pos) : null;
}

/** The outline icon shared by the property controls and their frontmatter header. */
export function propertyIcon(document: Document, path: string, width = '1.65'): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', width);
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = path;
  return svg;
}

/** Placeholder text for an empty scalar slot, or null when content is present. */
export function scalarPlaceholder(node: Node, isKey: boolean): string | null {
  if (node.content.size > 0) return null;
  if (isKey) return 'Property';
  if (node.attrs.tag === 'null') return 'null';
  return 'Empty';
}

/** Classification of an entry's value for layout and capsule styling. */
function entryValueKind(value: Node): 'scalar' | 'flow' | 'block' {
  if (!isYAMLCollection(value)) return 'scalar';
  return isFlowCollection(value) ? 'flow' : 'block';
}

const entryIcons = { ...frontmatterValueTypeIcons, ...referenceIcons };

/** A whole-value reference can have unmarked spaces on either side. */
function stringIcon(value: Node): 'tag' | 'wikilink' | 'string' {
  for (const child of value.children) {
    if (schema.marks.tag.isInSet(child.marks)) return 'tag';
    if (schema.marks.wikilink.isInSet(child.marks)) return 'wikilink';
  }
  return 'string';
}

/** Keep the YAML type on the entry and show its current reading on the button. */
function setEntryValue(entry: HTMLElement, icon: SVGSVGElement, value: Node): void {
  const type = frontmatterValueType(value);
  entry.dataset.valueKind = entryValueKind(value);
  entry.dataset.valueType = type;
  const name = type === 'string' ? stringIcon(value) : type;
  if (icon.dataset.type === name) return;
  icon.dataset.type = name;
  icon.innerHTML = entryIcons[name];
}

/** Build the same property or item button in the editor and its drag preview. */
export function createEntryButton(entry: HTMLElement, value: Node) {
  const doc = entry.ownerDocument;
  const mount = doc.createElement('span');
  mount.className = 'md-yaml-type';
  mount.contentEditable = 'false';
  const button = mount.appendChild(doc.createElement('button'));
  button.type = 'button';
  button.className = 'frontmatter-type-button';
  const icon = button.appendChild(propertyIcon(doc, ''));
  setEntryValue(entry, icon, value);
  return { mount, button, icon };
}

/** Digit count string ('1', '2', ...) sizing the index column of a block sequence. */
export function sequenceIndexDigits(childCount: number): string {
  return String(String(Math.max(1, childCount)).length);
}

export interface SequenceIndexBadge {
  readonly dom: HTMLSpanElement;
  readonly label: HTMLSpanElement;
}

/** Build one bent half-bracket SVG flanking a block-sequence item's index badge. */
function indexBracketIcon(document: Document, pathData: string): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'md-yaml-index-bracket');
  svg.setAttribute('viewBox', '0 0 3.2 14');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'miter');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', pathData);
  svg.append(path);
  return svg;
}

/** Narrow bent-tick SVG bracketed 1-based index badge for an item in a block sequence. */
export function createSequenceIndexBadge(document: Document, index = 1): SequenceIndexBadge {
  const dom = document.createElement('span');
  dom.className = 'md-yaml-index';
  dom.contentEditable = 'false';
  const label = document.createElement('span');
  label.className = 'md-yaml-index-number';
  label.textContent = String(index);
  dom.append(
    indexBracketIcon(document, 'M2.45 2.1.85 3.05v7.9l1.6.95'),
    label,
    indexBracketIcon(document, 'M.75 2.1l1.6.95v7.9l-1.6.95'),
  );
  return { dom, label };
}

/** Mount a property view for a scalar or collection, wrapping sequence items in an indexed `EntryView`. */
function valueView(node: Node, view: EditorView, getPos: () => number | undefined, views: PropertyViews, editor?: KagamiMD): NodeView {
  const pos = getPos();
  const at = pos !== undefined ? view.state.doc.resolve(pos) : null;
  let value: BlockView;
  if (node.type === schema.nodes.yamlScalar && node.attrs.tag === 'boolean')
    value = new BooleanView(node, view, getPos, views);
  else if (isYAMLCollection(node))
    value = new CollectionView(node, view, getPos, views);
  else
    value = new ScalarView(node, view, getPos, at?.parent.type === schema.nodes.yamlPair && at.index() === 0);
  return at?.parent.type === schema.nodes.yamlSequence
    ? new EntryView(node, view, getPos, views, editor, value)
    : value;
}

/** Editable scalar field keeping its element, type class, and empty placeholder synchronized. */
class ScalarView implements BlockView {
  readonly dom: HTMLDivElement;
  readonly contentDOM: HTMLDivElement;
  readonly brush = false;

  constructor(private node: Node, view: EditorView, private readonly getPos: () => number | undefined, private isKey: boolean) {
    this.dom = view.dom.ownerDocument.createElement('div');
    this.contentDOM = this.dom;
    registerNodeView(this);
    this.sync();
  }

  nodePosition(): number | undefined {
    return this.getPos();
  }

  update(node: Node): boolean {
    if (node.type !== schema.nodes.yamlScalar || node.attrs.tag === 'boolean') return false;
    this.node = node;
    this.sync();
    return true;
  }

  /** A retained scalar can move between the key and value slots of a pair. */
  setKey(key: boolean): void {
    if (this.isKey === key) return;
    this.isKey = key;
    this.sync();
  }

  private sync(): void {
    const { isKey } = this;
    const base = `md-yaml-scalar md-yaml-${frontmatterValueType(this.node)}`;
    const className = isKey ? `${base} md-yaml-key` : base;
    if (this.dom.className !== className) this.dom.className = className;
    const tag = String(this.node.attrs.tag);
    if (this.dom.getAttribute('data-yaml-tag') !== tag) this.dom.setAttribute('data-yaml-tag', tag);
    const placeholder = scalarPlaceholder(this.node, isKey);
    if (placeholder === null) delete this.dom.dataset.placeholder;
    else if (this.dom.dataset.placeholder !== placeholder) this.dom.dataset.placeholder = placeholder;
  }

  ignoreMutation(mutation: ViewMutationRecord): boolean {
    return mutation.type === 'attributes' && mutation.target === this.dom;
  }
}

/** A property owns its type button and keeps the value's native editable view. */
class EntryView implements BlockView {
  readonly dom: HTMLDivElement;
  private readonly button: HTMLButtonElement;
  readonly contentDOM?: HTMLElement;
  private readonly mount: HTMLSpanElement;
  private readonly entry: HTMLDivElement;
  private readonly icon: SVGSVGElement;
  private readonly indexBadge?: SequenceIndexBadge;
  private control: RegisteredControl = unregisteredControl;
  private inFlow: boolean | undefined;
  private destroyed = false;

  /** Mount a property or item and register its button while the structured editor is available. */
  constructor(private node: Node, readonly view: EditorView, private readonly getPos: () => number | undefined, private readonly views: PropertyViews, private readonly editor?: KagamiMD, private readonly value?: BlockView) {
    const doc = view.dom.ownerDocument;
    this.dom = doc.createElement('div');
    this.dom.className = node.type === schema.nodes.yamlPair ? 'md-yaml-property' : 'md-yaml-item';
    const control = createEntryButton(this.dom, this.valueNode);
    this.mount = this.dom.appendChild(control.mount);
    this.button = control.button;
    this.icon = control.icon;
    this.entry = this.dom.appendChild(doc.createElement('div'));
    const content = this.entry;
    content.className = 'md-yaml-entry-content';
    this.contentDOM = value ? value.contentDOM || undefined : content;
    if (value) {
      this.indexBadge = createSequenceIndexBadge(doc);
      content.append(this.indexBadge.dom, value.dom);
    }
    this.button.onclick = () => {
      if (!this.isControlEligible() || !canRunCommand(this.view.state, this.view)) return;
      const pos = this.getPos();
      if (pos === undefined || !editor || editor.isDisposed()) return;
      const valueNode = this.valueNode;
      const isPair = this.node.type === schema.nodes.yamlPair;
      let value: KagamiMD.FrontmatterEntryValue;
      if (isYAMLCollection(valueNode)) {
        const type = valueNode.type === schema.nodes.yamlSequence ? 'array' : 'object';
        let layout: 'block' | 'flow' | 'empty-flow' = 'block';
        if (isFlowCollection(valueNode)) layout = valueNode.childCount === 0 ? 'empty-flow' : 'flow';
        value = Object.freeze({ type, layout });
      } else {
        const type = frontmatterValueType(valueNode) as 'string' | 'number' | 'boolean' | 'null';
        value = Object.freeze({ type });
      }
      editor.widgets.clickControl(Object.freeze({
        type: 'frontmatter-entry',
        controlId: this.control.id,
        pos: pos as EditorLoc,
        rect: elementRect(this.button),
        entryType: isPair ? 'property' : 'item',
        value,
        convertibleTo: convertibleFrontmatterTypes(valueNode),
      }));
    };
    this.button.onkeydown = event => {
      if (!view.isDestroyed && routeHistoryKey(view, event)) event.stopPropagation();
    };
    this.button.setAttribute('aria-label', value ? 'Item actions' : 'Property actions');
    registerBlockView(node, this);
    views.controls.add(this);
    const pos = getPos();
    if (pos !== undefined) {
      const at = view.state.doc.resolve(pos);
      this.place(isFlowCollection(at.parent), at.index());
    }
    this.sync();
  }

  get brush(): boolean {
    return !this.inFlow;
  }
  get box(): HTMLElement | undefined {
    return this.inFlow ? undefined : this.dom;
  }

  /** Return the entry capsule DOM element for `BlockSelection` masks even when wrapping a flow boolean. */
  get selectionTarget(): HTMLElement {
    return this.dom;
  }
  /** Wrapped scalar or boolean DOM element when this entry wraps a sequence scalar, or `null` for pairs and collections. */
  get scalarDOM(): HTMLElement | null {
    if (this.value instanceof ScalarView || this.value instanceof BooleanView) return this.value.dom;
    return null;
  }
  nodePosition(): number | undefined { return this.getPos(); }
  get field(): HTMLElement | undefined {
    return this.node.type === schema.nodes.yamlPair ? this.entry.firstElementChild as HTMLElement : undefined;
  }
  get content(): HTMLElement {
    if (this.node.type !== schema.nodes.yamlPair) {
      const inner = this.value?.dom;
      return (inner && nodeView(inner)?.sequence?.content) ?? this.dom;
    }
    const value = this.entry.lastElementChild as HTMLElement;
    return nodeView(value)?.sequence?.content ?? value;
  }
  get handle(): HandleTarget | undefined {
    if (this.field) return { kind: 'text', target: this.field };
    if (isYAMLCollection(this.valueNode)) return { kind: 'box', target: this.button };
    return undefined;
  }

  /** A property stores its value after its key; a sequence item is already its value. */
  private get valueNode(): Node { return this.node.type === schema.nodes.yamlPair ? this.node.child(1) : this.node; }

  /** A collapsed body or a YAML draft suspends structured controls, even while their DOM stays mounted. */
  private isControlEligible(): boolean {
    if (this.destroyed || this.view.isDestroyed) return false;
    return structured(this.view.state);
  }

  /** Issue a new ID for this structured editing session. */
  private registerControl(): RegisteredControl {
    return this.editor!.widgets.registerControl({
      element: () => this.isControlEligible() ? this.button : null,
      pos: () => this.isControlEligible() ? this.getPos() : undefined,
      setExpanded: (expanded, controlsId) => {
        if (!this.destroyed) syncControlExpanded(this.button, expanded, controlsId);
      },
    });
  }

  update(node: Node, decorations: readonly Decoration[], inner: DecorationSource): boolean {
    if (node.type !== this.node.type || this.value?.update && !this.value.update(node, decorations, inner))
      return false;
    const previous = this.valueNode;
    if (!this.value && node.content !== this.node.content) this.views.parents.add(this);
    this.node = node;
    if (previous !== this.valueNode) setEntryValue(this.dom, this.icon, this.valueNode);
    return true;
  }

  /** A changed pair may reuse a scalar without updating it. */
  syncChildren(): void {
    const key = this.entry.firstElementChild && nodeView(this.entry.firstElementChild);
    const value = this.entry.lastElementChild && nodeView(this.entry.lastElementChild);
    if (key instanceof ScalarView) key.setKey(true);
    if (value instanceof ScalarView) value.setKey(false);
  }

  /** Retire controls when the property sheet is hidden. */
  sync(): void {
    // The EditorView has no docView yet during the initial node view construction.
    const eligible = structured(this.view.state);
    if (!eligible && this.control !== unregisteredControl) {
      this.control.dispose();
      this.control = unregisteredControl;
    } else if (eligible && this.editor && this.control === unregisteredControl) {
      this.control = this.registerControl();
    }
    this.button.disabled = !eligible || !this.view.editable;
  }

  /** Flow and the one-based item number belong to the enclosing collection. */
  place(inFlow: boolean, index: number): void {
    if (this.inFlow !== inFlow) {
      this.inFlow = inFlow;
      if (inFlow) delete this.dom.dataset.blockBox;
      else this.dom.dataset.blockBox = this.node.type.name;
      this.dom.dataset.inFlow = String(inFlow);
      if (this.indexBadge) this.indexBadge.dom.hidden = inFlow;
    }
    if (this.indexBadge && !inFlow) {
      const label = String(index + 1);
      if (this.indexBadge.label.textContent !== label) this.indexBadge.label.textContent = label;
    }
  }

  stopEvent(event: Event): boolean {
    return this.button.contains(event.target as DOMNode) ||
      this.value?.stopEvent?.(event) === true;
  }
  ignoreMutation(mutation: ViewMutationRecord): boolean {
    return this.mount.contains(mutation.target) ||
      (this.indexBadge !== undefined && this.indexBadge.dom.contains(mutation.target)) ||
      (mutation.type === 'attributes' && mutation.target === this.dom) ||
      this.value?.ignoreMutation?.(mutation) === true;
  }
  destroy(): void {
    this.destroyed = true;
    // Replacing members can shift retained siblings without changing the count.
    // A block sequence owns its content DOM until its entries are detached.
    const owner = this.indexBadge && this.dom.parentNode && nodeView(this.dom.parentNode);
    if (owner instanceof CollectionView && this.views.controls.has(owner)) this.views.parents.add(owner);
    this.control.dispose();
    this.value?.destroy?.();
    this.button.onclick = null;
    this.button.onkeydown = null;
    this.views.controls.delete(this);
    this.views.parents.delete(this);
  }
}

/** An append button follows the ordered children without becoming one of them. */
class CollectionView implements BlockView {
  readonly dom: HTMLDivElement;
  private readonly footer: HTMLDivElement;
  readonly contentDOM: HTMLDivElement;
  private readonly button: HTMLButtonElement;
  private readonly seq: ChildSequence;

  constructor(private node: Node, readonly view: EditorView, private readonly getPos: () => number | undefined, private readonly views: PropertyViews) {
    const doc = view.dom.ownerDocument;
    this.dom = doc.createElement('div');
    this.dom.className = node.type === schema.nodes.yamlMapping ? 'md-yaml-map' : 'md-yaml-array';
    this.contentDOM = this.dom.appendChild(doc.createElement('div'));
    this.contentDOM.className = 'md-yaml-entries';
    this.footer = this.dom.appendChild(doc.createElement('div'));
    this.footer.className = 'md-yaml-add';
    this.footer.contentEditable = 'false';
    this.button = this.footer.appendChild(doc.createElement('button'));
    this.button.type = 'button';
    this.button.className = 'frontmatter-add-button';
    const actionLabel = this.node.type === schema.nodes.yamlMapping ? 'Add property' : 'Add item';
    this.button.setAttribute('aria-label', actionLabel);
    this.button.title = actionLabel;
    const textSpan = doc.createElement('span');
    textSpan.className = 'frontmatter-add-label';
    textSpan.textContent = actionLabel;
    this.button.append(propertyIcon(doc, '<path d="M12 5v14M5 12h14" />', '2'), textSpan);
    this.button.onclick = () => {
      if ((this.view.isDestroyed || !canRunCommand(this.view.state, this.view))) return;
      this.add();
      this.view.focus();
    };
    this.button.onkeydown = event => {
      if (!view.isDestroyed && routeHistoryKey(view, event)) event.stopPropagation();
    };
    this.seq = { content: this.contentDOM, trailing: this.footer };
    registerNodeView(this);
    views.controls.add(this);
    this.sync();
  }

  get sequence(): ChildSequence | undefined {
    return isFlowCollection(this.node) ? undefined : this.seq;
  }

  private add(): void {
    const pos = this.getPos();
    if ((this.view.isDestroyed || !canRunCommand(this.view.state, this.view)) || pos === undefined) return;
    const tr = insertFrontmatterEntry(this.view.state, pos, this.node.childCount);
    if (tr) this.view.dispatch(tr);
  }
  update(node: Node): boolean {
    if (node.type !== this.node.type) return false;
    const layout = isFlowCollection(node) !== isFlowCollection(this.node);
    const count = node.childCount !== this.node.childCount;
    if (layout || count && node.type === schema.nodes.yamlSequence && !isFlowCollection(node))
      this.views.parents.add(this);
    this.node = node;
    if (layout || count) this.sync();
    return true;
  }

  /** Only direct children can change index or inherit a change in layout. */
  syncChildren(): void {
    const flow = isFlowCollection(this.node);
    let index = 0;
    for (let child = this.contentDOM.firstElementChild; child; child = child.nextElementSibling) {
      const entry = nodeView(child);
      if (entry instanceof EntryView) entry.place(flow, index++);
    }
  }

  sync(): void {
    this.button.disabled = !this.view.editable;
    const flow = isFlowCollection(this.node);
    this.dom.dataset.flow = String(flow);
    this.dom.dataset.empty = String(this.node.childCount === 0);
    syncNodeViewSequence(this, this.contentDOM);
    if (this.node.type === schema.nodes.yamlSequence) {
      const digits = sequenceIndexDigits(this.node.childCount);
      if (this.dom.style.getPropertyValue('--yaml-index-digits') !== digits) {
        this.dom.style.setProperty('--yaml-index-digits', digits);
      }
    }
  }

  /** Ignore clicks inside the collection's add-entry footer. */
  stopEvent(event: Event): boolean {
    return this.footer.contains(event.target as DOMNode);
  }

  /** Ignore DOM mutations from the footer button or container styling attributes. */
  ignoreMutation(mutation: ViewMutationRecord): boolean {
    return this.footer.contains(mutation.target) ||
      (mutation.type === 'attributes' && mutation.target === this.dom);
  }

  /** Clear button handlers and unregister this collection view on teardown. */
  destroy(): void {
    this.button.onclick = null;
    this.button.onkeydown = null;
    this.views.controls.delete(this);
    this.views.parents.delete(this);
  }
}

/** A boolean is one atomic value. It has no hidden text field or separate UI state. */
class BooleanView implements BlockView {
  readonly dom: HTMLDivElement;
  readonly selectionTarget = null;
  readonly brush = false;
  private readonly marker: HTMLSpanElement;
  private readonly checkbox: HTMLInputElement;

  constructor(private node: Node, readonly view: EditorView, private readonly getPos: () => number | undefined, private readonly views: PropertyViews) {
    const doc = view.dom.ownerDocument;
    this.dom = doc.createElement('div');
    this.dom.className = 'md-yaml-scalar md-yaml-boolean';
    this.dom.contentEditable = 'false';
    this.marker = this.dom.appendChild(doc.createElement('span'));
    this.marker.className = 'md-yaml-boolean-control';
    this.checkbox = this.marker.appendChild(doc.createElement('input'));
    this.checkbox.type = 'checkbox';
    this.checkbox.tabIndex = -1;
    this.checkbox.setAttribute('aria-label', 'Boolean value');
    this.checkbox.onpointerdown = event => event.preventDefault();
    this.checkbox.onmousedown = event => event.preventDefault();
    this.checkbox.onchange = () => {
      this.setChecked(this.checkbox.checked);
      this.sync();
    };
    this.checkbox.onkeydown = event => {
      if (!view.isDestroyed && routeHistoryKey(view, event)) event.stopPropagation();
    };
    registerNodeView(this);
    views.controls.add(this);
    this.sync();
  }

  nodePosition(): number | undefined { return this.getPos(); }

  private setChecked(checked: boolean): void {
    const pos = this.getPos();
    if ((this.view.isDestroyed || !canRunCommand(this.view.state, this.view)) || pos === undefined) return;
    const tr = setFrontmatterBoolean(this.view.state, pos, checked);
    if (tr) this.view.dispatch(tr);
    this.view.focus();
  }
  update(node: Node): boolean {
    if (node.type !== this.node.type || node.attrs.tag !== 'boolean') return false;
    this.node = node;
    this.sync();
    return true;
  }
  sync(): void {
    this.checkbox.checked = this.node.textContent.toLowerCase() === 'true';
    this.checkbox.disabled = !this.view.editable;
  }
  stopEvent(event: Event): boolean { return this.marker.contains(event.target as DOMNode); }
  ignoreMutation(): boolean { return true; }
  destroy(): void {
    this.checkbox.onchange =
      this.checkbox.onpointerdown =
      this.checkbox.onmousedown =
      this.checkbox.onkeydown =
        null;
    this.views.controls.delete(this);
  }
}
