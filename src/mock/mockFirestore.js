// Firestore giả chạy trong trình duyệt (lưu localStorage) — CHỈ dùng để demo.
// Bật bằng: VITE_USE_MOCK_FIREBASE=true (xem vite.config.js). Dữ liệu thật không bị đụng tới.
const LS_KEY = "mockfs_v1";
const listeners = new Set();
let store = load();

function load() {
  try {
    const raw = window.localStorage.getItem(LS_KEY);
    if (raw) return JSON.parse(raw);
  } catch {}
  return seed();
}

function persist() {
  try {
    window.localStorage.setItem(LS_KEY, JSON.stringify(store));
  } catch {}
}

function seed() {
  const now = Date.now();
  const mk = (code, price, status, extra = {}) => {
    const id = "seed-" + code;
    return [id, { id, idCode: String(code), idNumber: Number(code), price, status, createdAt: now, updatedAt: now, ...extra }];
  };
  const products = Object.fromEntries([
    mk(1, 120000, "available"),
    mk(2, 99000, "available"),
    mk(3, 150000, "available"),
    mk(12, 180000, "available"),
    mk(27, 135000, "available"),
    mk(45, 210000, "available"),
    mk(88, 75000, "sold", { closedAt: now - 3600000 }),
    mk(99, 260000, "available"),
  ]);
  return {
    products,
    orders: {},
    settings: { main: { paymentMinutes: 2 } },
    stats: { main: { totalProducts: 8, availableProducts: 7, reservedProducts: 0, soldProducts: 1, updatedAt: now } },
    activePaymentLocks: {},
  };
}

export function resetMockFirestore() {
  store = seed();
  persist();
  notify();
}
if (typeof window !== "undefined") window.__resetMockFirestore = resetMockFirestore;

const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

// ---------- refs ----------
export function getFirestore() {
  return { __mock: true };
}
export function initializeApp() {
  return {};
}
export function collection(_db, name) {
  return { type: "collection", name };
}
export function doc(_db, name, id) {
  return { type: "doc", name, id: String(id) };
}
export const where = (field, op, value) => ({ kind: "where", field, op, value });
export const orderBy = (field, dir = "asc") => ({ kind: "orderBy", field, dir });
export const limit = (n) => ({ kind: "limit", n });
export function query(ref, ...constraints) {
  return { type: "query", name: ref.name, constraints };
}
export const increment = (n) => ({ __increment: n });

// ---------- helpers ----------
function getCol(name) {
  if (!store[name]) store[name] = {};
  return store[name];
}

function applyData(existing, data, merge) {
  const base = merge && existing ? { ...existing } : {};
  Object.entries(data).forEach(([k, v]) => {
    if (v && typeof v === "object" && "__increment" in v) base[k] = Number(base[k] || 0) + v.__increment;
    else base[k] = clone(v);
  });
  return base;
}

function snapOf(name, id) {
  const data = store[name]?.[id];
  return { id, ref: doc(null, name, id), exists: () => data !== undefined, data: () => clone(data) };
}

function matches(data, c) {
  const a = data[c.field];
  switch (c.op) {
    case "==": return a === c.value;
    case "!=": return a !== c.value;
    case "in": return c.value.includes(a);
    case "<": return a < c.value;
    case "<=": return a <= c.value;
    case ">": return a > c.value;
    case ">=": return a >= c.value;
    default: return true;
  }
}

function runQuery(ref) {
  const name = ref.name;
  const constraints = ref.constraints || [];
  let rows = Object.entries(getCol(name));
  constraints.filter((c) => c.kind === "where").forEach((c) => (rows = rows.filter(([, d]) => matches(d, c))));
  constraints.filter((c) => c.kind === "orderBy").forEach((c) => {
    rows.sort(([, a], [, b]) => (a[c.field] > b[c.field] ? 1 : a[c.field] < b[c.field] ? -1 : 0) * (c.dir === "desc" ? -1 : 1));
  });
  const lim = constraints.find((c) => c.kind === "limit");
  if (lim) rows = rows.slice(0, lim.n);
  const docs = rows.map(([id]) => snapOf(name, id));
  return { docs, size: docs.length, empty: !docs.length, forEach: (fn) => docs.forEach(fn) };
}

function snapshotFor(ref) {
  return ref.type === "doc" ? snapOf(ref.name, ref.id) : runQuery(ref);
}

function notify() {
  listeners.forEach((fn) => fn());
}

function commit(ops) {
  ops.forEach((op) => {
    const col = getCol(op.name);
    if (op.type === "set") col[op.id] = applyData(col[op.id], op.data, op.merge);
    else if (op.type === "update") {
      if (col[op.id] === undefined) throw Object.assign(new Error("NOT_FOUND: " + op.name + "/" + op.id), { code: "not-found" });
      col[op.id] = applyData(col[op.id], op.data, true);
    } else if (op.type === "delete") delete col[op.id];
  });
  persist();
  queueMicrotask(notify);
}

const delay = (ms = 40) => new Promise((r) => setTimeout(r, ms));

// ---------- reads ----------
export async function getDocs(ref) {
  await delay();
  return runQuery(ref);
}
export async function getDoc(ref) {
  await delay();
  return snapOf(ref.name, ref.id);
}

export function onSnapshot(ref, onNext, onError) {
  let last = "";
  let alive = true;
  const fire = () => {
    if (!alive) return;
    try {
      const snap = snapshotFor(ref);
      const sig = JSON.stringify(ref.type === "doc" ? store[ref.name]?.[ref.id] ?? null : snap.docs.map((d) => [d.id, store[ref.name][d.id]]));
      if (sig === last) return;
      last = sig;
      onNext(snap);
    } catch (e) {
      onError && onError(e);
    }
  };
  listeners.add(fire);
  setTimeout(fire, 30);
  return () => {
    alive = false;
    listeners.delete(fire);
  };
}

// ---------- writes ----------
export async function setDoc(ref, data, options = {}) {
  await delay();
  commit([{ type: "set", name: ref.name, id: ref.id, data, merge: !!options.merge }]);
}
export async function updateDoc(ref, data) {
  await delay();
  commit([{ type: "update", name: ref.name, id: ref.id, data }]);
}
export async function deleteDoc(ref) {
  await delay();
  commit([{ type: "delete", name: ref.name, id: ref.id }]);
}

export function writeBatch() {
  const ops = [];
  const api = {
    set: (ref, data, options = {}) => (ops.push({ type: "set", name: ref.name, id: ref.id, data, merge: !!options.merge }), api),
    update: (ref, data) => (ops.push({ type: "update", name: ref.name, id: ref.id, data }), api),
    delete: (ref) => (ops.push({ type: "delete", name: ref.name, id: ref.id }), api),
    commit: async () => {
      await delay();
      commit(ops);
    },
  };
  return api;
}

export async function runTransaction(_db, fn) {
  await delay();
  const ops = [];
  const tx = {
    get: async (ref) => snapOf(ref.name, ref.id),
    set: (ref, data, options = {}) => (ops.push({ type: "set", name: ref.name, id: ref.id, data, merge: !!options.merge }), tx),
    update: (ref, data) => (ops.push({ type: "update", name: ref.name, id: ref.id, data }), tx),
    delete: (ref) => (ops.push({ type: "delete", name: ref.name, id: ref.id }), tx),
  };
  const result = await fn(tx);
  commit(ops);
  return result;
}

// Đồng bộ giữa các tab (mở khách ở tab này, admin ở tab kia)
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key !== LS_KEY || !e.newValue) return;
    try {
      store = JSON.parse(e.newValue);
      notify();
    } catch {}
  });
}
