import * as vscode from 'vscode';
import * as h from './hierarchy';
import { matchesRuntimeFilter, getRuntimeFilter } from './filter';
import { queryHighlights } from './textutil';

function showSignatures(): boolean {
  return vscode.workspace.getConfiguration('cCallHierarchyReferences').get<boolean>('showSignatures', true);
}

type NodeKind = 'root' | 'call';

/** One node in the call tree (the root, or a call walked in the active direction). */
export class CallNode {
  readonly key: string;
  constructor(
    readonly kind: NodeKind,
    readonly item: vscode.CallHierarchyItem,
    /** Call-site ranges (relative to `callUri`, not necessarily `item.uri`). */
    readonly fromRanges: vscode.Range[],
    readonly depth: number,
    /** Ancestor function keys, for cycle detection along this branch. */
    readonly ancestry: ReadonlySet<string>,
    readonly parent?: CallNode,
    /**
     * The file the `fromRanges` live in: the caller's file for incoming calls,
     * the *current* function's file for outgoing calls (LSP puts outgoing
     * fromRanges relative to the caller, not the callee).
     */
    readonly callUri?: vscode.Uri,
  ) {
    this.key = h.itemKey(item);
  }
}

export class CallTreeProvider implements vscode.TreeDataProvider<CallNode> {
  private readonly _onDidChange = new vscode.EventEmitter<CallNode | undefined | void>();
  readonly onDidChangeTreeData = this._onDidChange.event;

  private roots: CallNode[] = [];
  private direction: h.Direction = 'incoming';
  /** Cached one-level step promises, keyed by function+direction. */
  private readonly stepCache = new Map<
    string,
    Promise<{ item: vscode.CallHierarchyItem; fromRanges: vscode.Range[] }[]>
  >();
  /** Filter result of each fetched step (same keys as stepCache). */
  private readonly counts = new Map<string, { shown: number; hidden: number }>();
  private readonly _onDidCount = new vscode.EventEmitter<void>();
  /** Fires when the filter totals change (a level was fetched, or a refresh). */
  readonly onDidCount = this._onDidCount.event;

  getRoots(): readonly CallNode[] {
    return this.roots;
  }

  getDirection(): h.Direction {
    return this.direction;
  }

  toggleDirection(): void {
    this.direction = this.direction === 'incoming' ? 'outgoing' : 'incoming';
    this.refresh();
  }

  setRoots(items: vscode.CallHierarchyItem[]): void {
    this.roots = items.map((it) => new CallNode('root', it, [], 0, new Set()));
    this.refresh();
  }

  clear(): void {
    this.roots = [];
    this.refresh();
  }

  refresh(): void {
    this.stepCache.clear();
    this.counts.clear();
    this._onDidChange.fire();
    this._onDidCount.fire();
  }

  /**
   * Totals of the Filter over the levels fetched so far (the tree is lazy, so
   * only expanded nodes are known). A function expanded under two parents is
   * counted once.
   */
  filterCounts(): { shown: number; hidden: number } {
    let shown = 0;
    let hidden = 0;
    for (const c of this.counts.values()) {
      shown += c.shown;
      hidden += c.hidden;
    }
    return { shown, hidden };
  }

  getParent(node: CallNode): CallNode | undefined {
    return node.parent;
  }

  /** Fetch (and cache) one level of calls in the active direction. */
  private fetchStep(item: vscode.CallHierarchyItem): Promise<{ item: vscode.CallHierarchyItem; fromRanges: vscode.Range[] }[]> {
    const cacheKey = `${h.itemKey(item)}|${this.direction}`;
    let p = this.stepCache.get(cacheKey);
    if (!p) {
      p = h
        .step(item, this.direction)
        .then((next) => {
          // The Filter box matches the function name OR its path.
          const kept = next.filter((n) => matchesRuntimeFilter(n.item.name, n.item.uri));
          // A refresh during the fetch replaces the cache entry: drop this stale result.
          if (this.stepCache.get(cacheKey) === p) {
            this.counts.set(cacheKey, { shown: kept.length, hidden: next.length - kept.length });
            this._onDidCount.fire();
          }
          return kept;
        })
        .catch(() => []);
      this.stepCache.set(cacheKey, p);
    }
    return p;
  }

  async getTreeItem(node: CallNode): Promise<vscode.TreeItem> {
    const item = node.item;
    const recursive = node.ancestry.has(node.key);
    // No depth cap (clangd/cpptools and VS Code's own call hierarchy impose
    // none — the tree is lazy, one level per expand). Only a recursive call is a
    // leaf, so an A→…→A cycle can't be expanded forever.
    const leaf = node.kind === 'call' && recursive;
    const relRaw = vscode.workspace.asRelativePath(item.uri, false);
    const rel = relRaw.replace(/\\/g, '/'); // normalised, for matching + the label

    let sig: h.Signature | undefined;
    if (showSignatures()) {
      sig = await h.signature(item);
    }

    // When a search filter is active and it matches the PATH, the path is moved
    // into the (highlightable) label so the match can be tinted — and the
    // description is then DROPPED entirely ("not needed while filtering"), so the
    // path is shown only once, in the label. (VS Code only tints the matched range
    // on a label; it can't grey the rest, so the path in the label is in the normal
    // colour.) A name-only match just tints the name and keeps the description.
    const query = getRuntimeFilter();
    let label: string | vscode.TreeItemLabel = item.name;
    let pathInLabel = false;
    if (query) {
      const nameHl = queryHighlights(item.name, query);
      const pathHl = queryHighlights(rel, query);
      if (pathHl.length) {
        const sep = '    ';
        const off = item.name.length + sep.length;
        label = {
          label: `${item.name}${sep}${rel}`,
          highlights: [
            ...nameHl,
            ...pathHl.map(([s, e]): [number, number] => [s + off, e + off]),
          ],
        };
        pathInLabel = true;
      } else if (nameHl.length) {
        label = { label: item.name, highlights: nameHl };
      }
    }

    const ti = new vscode.TreeItem(
      label,
      node.kind === 'root'
        ? vscode.TreeItemCollapsibleState.Expanded
        : leaf
          ? vscode.TreeItemCollapsibleState.None
          : vscode.TreeItemCollapsibleState.Collapsed,
    );

    // clangd merges multiple call sites to the same function into one node; show
    // the call-site count so 3 calls don't look like 1.
    const calls = node.fromRanges.length;
    const countBadge = calls > 1 ? `×${calls}  ·  ` : '';
    // The path moved into the label → drop the description entirely; otherwise show
    // the usual "×N · params · path".
    const base = sig?.params ? `${sig.params}  ·  ${relRaw}` : item.detail || relRaw;
    ti.description = pathInLabel ? '' : countBadge + base;
    ti.iconPath = iconFor(item.kind);

    const tip = new vscode.MarkdownString();
    tip.appendMarkdown(`**${item.name}**\n\n${rel}:${item.selectionRange.start.line + 1}`);
    if (sig?.full) {
      tip.appendMarkdown('\n\n```c\n' + sig.full + '\n```');
    }
    if (calls > 1) {
      const list = node.fromRanges
        .map((r) => `\`:${r.start.line + 1}:${r.start.character + 1}\``)
        .join(', ');
      tip.appendMarkdown(`\n\n${calls} call site(s): ${list}`);
    }
    if (recursive) {
      tip.appendMarkdown('\n\n_recursive (cycle)_');
    }
    ti.tooltip = tip;

    // Activating a node (Enter or click) runs ITS OWN command with the node baked
    // in. VS Code invokes the FOCUSED item's command on Enter, so arrowing to a
    // node and pressing Enter acts on THAT node — no keybinding, no stale
    // selection. A ×N node steps to its next merged call site each press
    // (wrapping); any other node previews its call site / definition. Focus stays
    // in the tree; the inline action opens it for real.
    ti.command = {
      command: 'cCallHierarchyReferences.nextCallSite',
      title: 'Open',
      arguments: [node],
    };
    // `...Multi` marks a ×N node (several merged call sites): its inline "Open in
    // editor" action walks the sites, one per click. (Informational marker — the
    // tooltip above lists every site.)
    const multi = node.fromRanges.length > 1 ? 'Multi' : '';
    ti.contextValue = (recursive ? 'recursive' : node.kind) + multi;
    return ti;
  }

  async getChildren(node?: CallNode): Promise<CallNode[]> {
    if (!node) {
      return [...this.roots];
    }
    if (node.kind === 'call' && node.ancestry.has(node.key)) {
      return [];
    }
    const next = await this.fetchStep(node.item);
    const childAncestry = new Set(node.ancestry).add(node.key);
    return next.map(({ item, fromRanges }) => {
      // Incoming: call sites are in the caller's file (the child itself).
      // Outgoing: they are in the file being expanded (this node's function).
      const callUri = this.direction === 'incoming' ? item.uri : node.item.uri;
      return new CallNode('call', item, fromRanges, node.depth + 1, childAncestry, node, callUri);
    });
  }
}

/**
 * The location a node opens: its call site when it has one (callers/callees),
 * otherwise the function's definition (the root). Definition-preferring already,
 * so no go-to-definition bounce.
 */
export function nodeTarget(node: CallNode): { uri: vscode.Uri; range: vscode.Range } {
  const hasCall = node.fromRanges.length > 0 && !!node.callUri;
  return hasCall
    ? { uri: node.callUri!, range: node.fromRanges[0] }
    : { uri: node.item.uri, range: node.item.selectionRange };
}

// Colour the symbol icon with the theme's standard symbol colours (the same
// `symbolIcon.*Foreground` keys VS Code's built-in call hierarchy / outline use),
// so the function `ƒ` etc. show coloured instead of monochrome.
function iconFor(kind: vscode.SymbolKind): vscode.ThemeIcon {
  let id: string;
  let color: string;
  switch (kind) {
    case vscode.SymbolKind.Function:
      id = 'symbol-function';
      color = 'symbolIcon.functionForeground';
      break;
    case vscode.SymbolKind.Method:
      id = 'symbol-method';
      color = 'symbolIcon.methodForeground';
      break;
    case vscode.SymbolKind.Constructor:
      id = 'symbol-constructor';
      color = 'symbolIcon.constructorForeground';
      break;
    case vscode.SymbolKind.Field:
      id = 'symbol-field';
      color = 'symbolIcon.fieldForeground';
      break;
    case vscode.SymbolKind.Property:
      id = 'symbol-property';
      color = 'symbolIcon.propertyForeground';
      break;
    case vscode.SymbolKind.Variable:
      id = 'symbol-variable';
      color = 'symbolIcon.variableForeground';
      break;
    default:
      id = 'symbol-misc';
      color = 'symbolIcon.functionForeground';
  }
  return new vscode.ThemeIcon(id, new vscode.ThemeColor(color));
}
