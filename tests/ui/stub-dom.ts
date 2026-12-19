// A tiny DOM for running ui/app.js under node:vm. It supports only the calls app.js
// makes, and every HTML parsing sink throws, so a test fails if the page ever uses one.

type Listener = (event: StubEvent) => unknown;

export interface StubEvent {
  readonly type: string;
  readonly key?: string;
  readonly repeat?: boolean;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
  defaultPrevented: boolean;
  preventDefault(): void;
}

function sink(name: string): never {
  throw new Error(`app.js used ${name}, which parses HTML`);
}

export class StubText {
  parentNode: StubElement | null = null;
  constructor(public data: string) {}
  get textContent(): string {
    return this.data;
  }
}

export type StubNode = StubElement | StubText;

export class StubElement {
  parentNode: StubElement | null = null;
  childNodes: StubNode[] = [];
  className = "";
  // Only add: app.js marks the first view "arrived" for its one fade in.
  readonly classList = {
    add: (...names: string[]): void => {
      const now = this.className.split(/\s+/u).filter(Boolean);
      this.className = [...new Set([...now, ...names])].join(" ");
    },
  };
  value = "";
  open = false;
  private readonly attributes = new Map<string, string>();
  private readonly listeners = new Map<string, Listener[]>();

  constructor(
    private readonly doc: StubDocument,
    readonly tagName: string,
  ) {}

  get textContent(): string {
    return this.childNodes.map((node) => node.textContent).join("");
  }
  set textContent(value: string) {
    this.replaceChildren(String(value));
  }

  set innerHTML(_value: string) {
    sink("innerHTML");
  }
  set outerHTML(_value: string) {
    sink("outerHTML");
  }
  insertAdjacentHTML(): never {
    return sink("insertAdjacentHTML");
  }

  private adopt(nodes: (StubNode | string)[]): StubNode[] {
    return nodes.map((node) => {
      // Like a browser: anything that is not a node becomes text, so a stray null shows up as "null".
      const child =
        node instanceof StubText || node instanceof StubElement
          ? node
          : new StubText(String(node));
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      return child;
    });
  }
  removeChild(node: StubNode): void {
    this.childNodes = this.childNodes.filter((n) => n !== node);
    node.parentNode = null;
  }
  append(...nodes: (StubNode | string)[]): void {
    this.childNodes.push(...this.adopt(nodes));
  }
  prepend(...nodes: (StubNode | string)[]): void {
    this.childNodes.unshift(...this.adopt(nodes));
  }
  replaceChildren(...nodes: (StubNode | string)[]): void {
    for (const node of this.childNodes) node.parentNode = null;
    this.childNodes = [];
    this.append(...nodes);
  }

  setAttribute(name: string, value: string): void {
    if (/^on/iu.test(name)) sink(`an ${name} attribute`);
    this.attributes.set(name.toLowerCase(), String(value));
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name.toLowerCase()) ?? null;
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name.toLowerCase());
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name.toLowerCase());
  }
  attributeNames(): string[] {
    return [...this.attributes.keys()];
  }

  private flag(name: string, on: boolean): void {
    if (on) this.attributes.set(name, "");
    else this.attributes.delete(name);
  }
  get hidden(): boolean {
    return this.hasAttribute("hidden");
  }
  set hidden(on: boolean) {
    this.flag("hidden", on);
  }
  get disabled(): boolean {
    return this.hasAttribute("disabled");
  }
  set disabled(on: boolean) {
    this.flag("disabled", on);
  }
  get tabIndex(): number {
    return Number(this.getAttribute("tabindex") ?? -1);
  }
  set tabIndex(value: number) {
    this.attributes.set("tabindex", String(value));
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  /** Calls this element's listeners, then its ancestors', like a bubbling event. */
  dispatch(type: string, init: Partial<StubEvent> = {}): StubEvent {
    const event: StubEvent = {
      type,
      ...init,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    const path: StubElement[] = [this];
    for (let n = this.parentNode; n !== null; n = n.parentNode) path.push(n);
    for (const node of path)
      for (const listener of node.listeners.get(type) ?? []) listener(event);
    return event;
  }
  click(): void {
    if (!this.disabled) this.dispatch("click");
  }

  focus(): void {
    this.doc.activeElement = this;
  }
  scrollIntoView(): void {}
  showModal(): void {
    this.open = true;
  }
  close(): void {
    if (!this.open) return;
    this.open = false;
    this.dispatch("close");
  }
}

export class StubDocument {
  readonly created: string[] = [];
  /** Elements made with createElementNS: only the page's own icons. */
  readonly createdNS: string[] = [];
  activeElement: StubElement | null = null;
  readonly body: StubElement;

  constructor() {
    this.body = new StubElement(this, "BODY");
  }
  createElement(tag: string): StubElement {
    this.created.push(tag.toUpperCase());
    return new StubElement(this, tag.toUpperCase());
  }
  createElementNS(namespace: string, tag: string): StubElement {
    this.createdNS.push(`${namespace} ${tag}`);
    return new StubElement(this, tag.toUpperCase());
  }
  write(): never {
    return sink("document.write");
  }
}

export function* walk(node: StubNode): Generator<StubNode> {
  yield node;
  if (node instanceof StubElement)
    for (const child of node.childNodes) yield* walk(child);
}

export function elements(root: StubElement): StubElement[] {
  return [...walk(root)].filter(
    (node): node is StubElement => node instanceof StubElement,
  );
}

export function hasClass(node: StubElement, name: string): boolean {
  return node.className.split(/\s+/u).includes(name);
}

export function within(
  node: StubNode,
  test: (e: StubElement) => boolean,
): boolean {
  for (let n = node.parentNode; n !== null; n = n.parentNode)
    if (test(n)) return true;
  return false;
}
