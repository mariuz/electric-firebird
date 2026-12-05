/**
 * cow-page-store.ts – Copy-on-Write (`CoW`) Fixed-Size Page Overlay Store (`M35 Item 2`).
 * Child branches share unmodified parent pages with `O(1)` fork cost.
 */

export interface CowBranchStats {
  readonly branch: string;
  readonly parentBranch: string | null;
  readonly pageSize: number;
  readonly totalPages: number;
  readonly dirtyPages: number;
  readonly sharedPages: number;
  readonly spaceSavingsRatio: number;
}

export interface CowPageStore {
  readonly pageSize: number;
  hasBranch(branch: string): boolean;
  listBranches(): string[];
  forkBranch(parentBranch: string, childBranch: string): void;
  deleteBranch(branch: string): void;
  readPage(branch: string, pageNo: number): Uint8Array;
  writePage(branch: string, pageNo: number, pageData: Uint8Array): void;
  importBytes(branch: string, image: Uint8Array): void;
  exportBytes(branch: string): Uint8Array;
  stats(branch: string): CowBranchStats;
}

interface CowNode {
  parent: string | null;
  pageCount: number;
  dirty: Map<number, Uint8Array>;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Create an in-memory Copy-on-Write (`CoW`) fixed-size page overlay store (`M35 Item 2`).
 */
export function createCowPageStore(options?: {
  pageSize?: number;
  rootBranch?: string;
  baseBytes?: Uint8Array;
}): CowPageStore {
  const pageSize = Math.max(512, options?.pageSize ?? 4096);
  const rootName = options?.rootBranch ?? 'main';
  const nodes = new Map<string, CowNode>();

  nodes.set(rootName, {
    parent: null,
    pageCount: 0,
    dirty: new Map(),
  });

  const requireNode = (branch: string): CowNode => {
    const n = nodes.get(branch);
    if (!n) throw new Error(`Unknown CoW branch: ${branch}`);
    return n;
  };

  const resolveInheritedPage = (branch: string, pageNo: number): Uint8Array | null => {
    let cur: string | null = branch;
    while (cur !== null) {
      const node = nodes.get(cur);
      if (!node) break;
      if (pageNo >= node.pageCount) return null;
      const hit = node.dirty.get(pageNo);
      if (hit) return hit;
      cur = node.parent;
    }
    return null;
  };

  const store: CowPageStore = {
    pageSize,
    hasBranch: (b) => nodes.has(b),
    listBranches: () => [...nodes.keys()],

    forkBranch(parentBranch, childBranch) {
      if (nodes.has(childBranch)) {
        throw new Error(`Branch already exists: ${childBranch}`);
      }
      const p = requireNode(parentBranch);
      nodes.set(childBranch, {
        parent: parentBranch,
        pageCount: p.pageCount,
        dirty: new Map(),
      });
    },

    deleteBranch(branch) {
      if (branch === rootName) {
        throw new Error(`Cannot delete root branch "${rootName}"`);
      }
      for (const [name, node] of nodes.entries()) {
        if (node.parent === branch && name !== branch) {
          const parentNode = requireNode(branch);
          for (const [pNo, pBytes] of parentNode.dirty.entries()) {
            if (!node.dirty.has(pNo) && pNo < node.pageCount) {
              node.dirty.set(pNo, new Uint8Array(pBytes));
            }
          }
          node.parent = parentNode.parent;
        }
      }
      nodes.delete(branch);
    },

    readPage(branch, pageNo) {
      const node = requireNode(branch);
      if (pageNo < 0 || pageNo >= node.pageCount) {
        return new Uint8Array(pageSize);
      }
      const found = resolveInheritedPage(branch, pageNo);
      return found ? new Uint8Array(found) : new Uint8Array(pageSize);
    },

    writePage(branch, pageNo, pageData) {
      if (pageData.byteLength !== pageSize) {
        throw new Error(`Expected page size ${pageSize}, got ${pageData.byteLength}`);
      }
      const node = requireNode(branch);
      if (pageNo + 1 > node.pageCount) {
        node.pageCount = pageNo + 1;
      }
      const parentPage = node.parent ? resolveInheritedPage(node.parent, pageNo) : null;
      if (parentPage && bytesEqual(parentPage, pageData)) {
        node.dirty.delete(pageNo);
        return;
      }
      node.dirty.set(pageNo, new Uint8Array(pageData));
    },

    importBytes(branch, image) {
      const node = requireNode(branch);
      const pages = Math.ceil(image.byteLength / pageSize);
      node.pageCount = pages;
      node.dirty.clear();
      for (let p = 0; p < pages; p++) {
        const page = new Uint8Array(pageSize);
        const start = p * pageSize;
        const end = Math.min(image.byteLength, start + pageSize);
        page.set(image.subarray(start, end), 0);
        const inherited = node.parent ? resolveInheritedPage(node.parent, p) : null;
        if (!inherited || !bytesEqual(inherited, page)) {
          node.dirty.set(p, page);
        }
      }
    },

    exportBytes(branch) {
      const node = requireNode(branch);
      const out = new Uint8Array(node.pageCount * pageSize);
      for (let p = 0; p < node.pageCount; p++) {
        const page = resolveInheritedPage(branch, p);
        if (page) out.set(page, p * pageSize);
      }
      return out;
    },

    stats(branch) {
      const node = requireNode(branch);
      const totalPages = node.pageCount;
      const dirtyPages = node.dirty.size;
      const sharedPages = Math.max(0, totalPages - dirtyPages);
      const spaceSavingsRatio = totalPages === 0 ? 1 : sharedPages / totalPages;
      return {
        branch,
        parentBranch: node.parent,
        pageSize,
        totalPages,
        dirtyPages,
        sharedPages,
        spaceSavingsRatio,
      };
    },
  };

  if (options?.baseBytes) {
    store.importBytes(rootName, options.baseBytes);
  }

  return store;
}
