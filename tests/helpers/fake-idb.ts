// Minimal in-memory IndexedDB fake for store.ts tests. Implements
// exactly the surface the store uses: open (with onupgradeneeded),
// transaction -> objectStore -> get/getAll/put/delete/clear, all
// request-callback based. Not a general IDB implementation.

interface FakeRequest<T> {
  result: T;
  error: unknown;
  onsuccess: (() => void) | null;
  onerror: (() => void) | null;
}

function makeRequest<T>(fn: () => T): FakeRequest<T> {
  const req: FakeRequest<T> = {
    result: undefined as T,
    error: null,
    onsuccess: null,
    onerror: null,
  };
  queueMicrotask(() => {
    try {
      req.result = fn();
      req.onsuccess?.();
    } catch (e) {
      req.error = e;
      req.onerror?.();
    }
  });
  return req;
}

class FakeObjectStore {
  constructor(
    private data: Map<string, unknown>,
    private keyPath: string,
  ) {}
  get(key: string) {
    return makeRequest(() => this.data.get(key));
  }
  getAll() {
    return makeRequest(() => [...this.data.values()]);
  }
  put(value: unknown) {
    return makeRequest(() => {
      const k = String((value as Record<string, unknown>)[this.keyPath]);
      this.data.set(k, value);
      return k;
    });
  }
  delete(key: string) {
    return makeRequest(() => {
      this.data.delete(key);
      return undefined;
    });
  }
  clear() {
    return makeRequest(() => {
      this.data.clear();
      return undefined;
    });
  }
}

class FakeDb {
  stores = new Map<string, { data: Map<string, unknown>; keyPath: string }>();
  objectStoreNames = {
    contains: (name: string) => this.stores.has(name),
  };
  createObjectStore(name: string, opts: { keyPath: string }) {
    if (!this.stores.has(name)) {
      this.stores.set(name, { data: new Map(), keyPath: opts.keyPath });
    }
    return {};
  }
  transaction(name: string) {
    const entry = this.stores.get(name);
    if (!entry) throw new Error(`no such store: ${name}`);
    return {
      objectStore: (n: string) => {
        const e = this.stores.get(n);
        if (!e) throw new Error(`no such store: ${n}`);
        return new FakeObjectStore(e.data, e.keyPath);
      },
    };
  }
}

export function installFakeIdb(): void {
  const db = new FakeDb();
  const fake = {
    open: (_name: string, _version: number) => {
      const req: FakeRequest<FakeDb> & { onupgradeneeded: (() => void) | null } = {
        result: db,
        error: null,
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
      };
      // store.ts assigns both handlers synchronously after open();
      // the upgrade must run before success, like real IndexedDB.
      queueMicrotask(() => {
        try {
          req.onupgradeneeded?.();
          req.onsuccess?.();
        } catch (e) {
          req.error = e;
          req.onerror?.();
        }
      });
      return req;
    },
  };
  (globalThis as { indexedDB?: unknown }).indexedDB = fake;
}
