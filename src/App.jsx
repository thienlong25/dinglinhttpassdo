import React, { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { collection, doc, getDocs, increment, onSnapshot,limit, orderBy, query, runTransaction, setDoc, updateDoc, where, writeBatch } from "firebase/firestore";
import { db } from "./firebase";
import * as XLSX from "xlsx";
import { parseTrackingRows } from "./utils/trackingParse.js";

const BANK_CONFIG = Object.freeze({
  id: "MB",
  account: "170420026868",
  owner: "DINH THI THUY LINH",
});

const DEFAULT_PAYMENT_MINUTES = 2;
const FIRST_ORDER_SHIPPING_FEE = 20000;
const CURRENT_PAYMENT_ORDER_KEY = "dinglinh_current_payment_order_id";
const CUSTOMER_INFO_KEY = "dinglinh_customer_info";
const ACTIVE_PAYMENT_LOCK_COLLECTION = "activePaymentLocks";
const PAYMENT_EXPIRED_GRACE_MS = 60000;

const ADMIN_PRODUCTS_PER_PAGE = 4;
const ADMIN_MAIN_ORDERS_LIMIT = 200;
const ADMIN_PACKING_ORDERS_LIMIT = 200;
const ADMIN_CONFIRM_ORDERS_LIMIT = 100;
const CUSTOMER_ORDERS_LIMIT = 30;
const PRODUCT_SEARCH_DEBOUNCE_MS = 350;
const PACKING_ITEMS_PER_PAGE = 4;

const SHIPPING_TEMPLATE_HEADERS = [
  "*Mã đơn hàng",
  "*Tên người nhận",
  "*Số điện thoại",
  "*Tỉnh/Thành Phố",
  "*Quận/Huyện",
  "*Xã/Phường",
  "*Địa chỉ chi tiết",
  "Lưu ý về địa chỉ",
  "Mã bưu chính",
  "*Tên sản phẩm",
  "Số lượng (Thông tin bắt buộc khi chọn Giao hàng một phần & Thu COD)",
  "Giá tiền (Thông tin bắt buộc khi chọn Giao hàng một phần & Thu COD)",
  "*Tổng cân nặng bưu gửi (KG)",
  "Chiều dài (CM)",
  "Chiều rộng (CM)",
  "Chiều cao (CM)",
  "Mã khách hàng",
  "*Giá trị đơn hàng",
  "*Giao hàng một phần (Y/N)",
  "*Cho phép thử hàng (Y/N)",
  "*Cho xem hàng, không cho thử (Y/N)",
  "Thu phí từ chối nhận hàng (Y/N)",
  "Phí từ chối nhận hàng cần thu",
  "*Thu COD (Y/N)",
  "Số tiền COD",
];

function getSavedPaymentOrderId() {
  try {
    return window.localStorage.getItem(CURRENT_PAYMENT_ORDER_KEY) || "";
  } catch {
    return "";
  }
}

function savePaymentOrderId(orderId) {
  try {
    if (orderId) window.localStorage.setItem(CURRENT_PAYMENT_ORDER_KEY, orderId);
  } catch {
    // localStorage may be unavailable in private mode.
  }
}

function clearSavedPaymentOrderId() {
  try {
    window.localStorage.removeItem(CURRENT_PAYMENT_ORDER_KEY);
  } catch {
    // localStorage may be unavailable in private mode.
  }
}


function getSavedCustomerInfo() {
  try {
    const raw = window.localStorage.getItem(CUSTOMER_INFO_KEY);

    if (!raw)
      return {
        buyerIg: "",
        buyerFullName: "",
        buyerPhone: "",
        buyerProvince: "",
        buyerDistrict: "",
        buyerWard: "",
        buyerAddress: "",
      };

    const parsed = JSON.parse(raw);

    return {
      buyerIg: parsed.buyerIg || "",
      buyerFullName: parsed.buyerFullName || "",
      buyerPhone: parsed.buyerPhone || "",
      buyerProvince: parsed.buyerProvince || "",
      buyerDistrict: parsed.buyerDistrict || "",
      buyerWard: parsed.buyerWard || "",
      buyerAddress: parsed.buyerAddress || "",
    };
  } catch {
    return {
      buyerIg: "",
      buyerFullName: "",
      buyerPhone: "",
      buyerProvince: "",
      buyerDistrict: "",
      buyerWard: "",
      buyerAddress: "",
    };
  }
}

function saveCustomerInfo(info) {
  try {
    window.localStorage.setItem(CUSTOMER_INFO_KEY, JSON.stringify(info));
  } catch {
    // localStorage may be unavailable in private mode.
  }
}

function money(value) {
  return new Intl.NumberFormat("vi-VN").format(Number(value || 0)) + "đ";
}

function countdown(totalSeconds) {
  const safeTotal = Math.max(0, Number(totalSeconds || 0));
  const minutes = String(Math.floor(safeTotal / 60)).padStart(2, "0");
  const seconds = String(safeTotal % 60).padStart(2, "0");
  return `${minutes}:${seconds}`;
}

function normalizeSheetPhone(value) {
  let digits = String(value ?? "").replace(/[^\d+]/g, "");
  if (digits.startsWith("+84")) digits = "0" + digits.slice(3);
  else if (digits.startsWith("84") && digits.length >= 11) digits = "0" + digits.slice(2);
  digits = digits.replace(/\D/g, "");
  if (digits.length === 9) digits = "0" + digits; // Excel làm mất số 0 đầu
  return digits;
}

function normalizePhone(phone) {
  const raw = String(phone || "").trim();
  if (raw.startsWith("+84")) return "0" + raw.slice(3);
  if (raw.startsWith("84")) return "0" + raw.slice(2);
  return raw.replace(/\s/g, "");
}

function phoneValidationMessage(phone) {
  if (!phone) return "";
  const normalized = normalizePhone(phone);
  if (!/^0\d{9}$/.test(normalized)) return "SĐT phải gồm 10 số và bắt đầu bằng 0.";
  return "";
}

function addressValidationMessage(address) {
  if (!address) return "";
  if (address.trim().length < 8) return "Địa chỉ chi tiết nên được nhập rõ hơn.";
  return "";
}

function statusLabel(status) {
  const map = {
    available: "Còn hàng",
    reserved: "Chờ thanh toán",
    customer_payment: "Chờ chuyển khoản",
    pending_payment: "Chờ chuyển khoản",
    waiting_confirm: "Chờ shop xác nhận",
    paid: "Đã chốt",
    packed: "Đã đóng hàng",
    unpacked: "Chưa đóng hàng",
    sold: "Đã bán",
    reopened: "Đã mở lại",
    expired: "Hết hạn",
    cancelled: "Đã hủy",
  };
  return map[status] || status;
}

function statusClass(status) {
  const cls = {
    available: "status available",
    reserved: "status reserved",
    customer_payment: "status reserved",
    pending_payment: "status reserved",
    waiting_confirm: "status waiting",
    paid: "status available",
    packed: "status available",
    unpacked: "status waiting",
    sold: "status sold",
    reopened: "status available",
    expired: "status danger",
    cancelled: "status danger",
  };
  return cls[status] || "status";
}

function getDisplayProductStatus(product) {
  if (product.status === "available") return "available";
  if (product.status === "reserved") return "reserved";
  if (product.status === "sold") return "sold";
  return product.status || "available";
}

function createTransferContent(order) {
  return `${order.productCode || ""} ${order.buyerPhone || ""}`.trim();
}

function createQrFileName(order) {
  const productCode = String(order.productCode || "san-pham").replace(/[^a-zA-Z0-9_-]/g, "");
  const phone = String(order.buyerPhone || "").replace(/[^0-9]/g, "");
  return `QR-${productCode}-${phone || "khach"}.png`;
}

function createVietQrUrl(order) {
  const amount = Number(order.amount || 0);
  const content = encodeURIComponent(createTransferContent(order));
  const accountName = encodeURIComponent(BANK_CONFIG.owner);
  return `https://img.vietqr.io/image/${BANK_CONFIG.id}-${BANK_CONFIG.account}-compact2.png?amount=${amount}&addInfo=${content}&accountName=${accountName}`;
}

function createId() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  return "id-" + Date.now() + "-" + Math.floor(Math.random() * 100000);
}

function getProductIdNumber(idCode) {
  const digits = String(idCode || "").replace(/\D/g, "");
  return digits ? Number(digits) : 0;
}

function normalizeProductId(value) {
  return String(value || "").replace(/\D/g, "").replace(/^0+(?=\d)/, "");
}

function isNumericSearch(value) {
  return /^\d+$/.test(String(value || "").trim());
}


function getProductStatusQueryValues(statusFilter) {
  if (statusFilter === "available") return ["available"];
  if (statusFilter === "sold") return ["sold"];
  if (statusFilter === "reserved") return ["reserved", "customer_payment", "pending_payment", "waiting_confirm"];
  return [];
}

function addStatusFilterConstraint(constraints, statusFilter) {
  const values = getProductStatusQueryValues(statusFilter);
  if (values.length === 1) constraints.push(where("status", "==", values[0]));
  if (values.length > 1) constraints.push(where("status", "in", values));
}


// Sản phẩm khách đang giữ để thanh toán (chưa bấm "Đã thanh toán")
const PENDING_PAYMENT_PRODUCT_STATUSES = ["reserved", "customer_payment", "pending_payment"];
const ADMIN_PENDING_PAY_LIMIT = 100;

const PRODUCT_STATS_COLLECTION = "stats";
const PRODUCT_STATS_DOC_ID = "main";

function emptyProductStats() {
  return {
    totalProducts: 0,
    availableProducts: 0,
    reservedProducts: 0,
    soldProducts: 0,
  };
}

function getProductStatsField(status) {
  const displayStatus = getDisplayProductStatus({ status });
  if (displayStatus === "available") return "availableProducts";
  if (displayStatus === "sold") return "soldProducts";
  if (["reserved", "customer_payment", "pending_payment", "waiting_confirm"].includes(displayStatus)) return "reservedProducts";
  return "reservedProducts";
}

function applyProductStatsDelta(batch, delta = {}) {
  const cleanDelta = {};
  ["totalProducts", "availableProducts", "reservedProducts", "soldProducts"].forEach((key) => {
    const value = Number(delta[key] || 0);
    if (value) cleanDelta[key] = increment(value);
  });
  if (!Object.keys(cleanDelta).length) return;
  batch.set(
    doc(db, PRODUCT_STATS_COLLECTION, PRODUCT_STATS_DOC_ID),
    {
      ...cleanDelta,
      updatedAt: Date.now(),
    },
    { merge: true }
  );
}

function applyProductStatusStatsDelta(batch, fromStatus, toStatus) {
  const fromField = getProductStatsField(fromStatus);
  const toField = getProductStatsField(toStatus);
  if (fromField === toField) return;
  applyProductStatsDelta(batch, { [fromField]: -1, [toField]: 1 });
}

const demoProducts = [
  { id: "p1", idCode: "A001", price: 120000, status: "available" },
  { id: "p2", idCode: "A002", price: 99000, status: "reserved", reservedUntil: Date.now() + 87000 },
  { id: "p3", idCode: "A003", price: 150000, status: "sold", closedAt: Date.now() - 3600000 },
  { id: "p4", idCode: "B011", price: 180000, status: "available" },
  { id: "p5", idCode: "B012", price: 135000, status: "available" },
  { id: "p6", idCode: "C020", price: 210000, status: "available" },
];

const demoOrders = [
  {
    id: "DEMO001",
    productId: "p2",
    productCode: "A002",
    productPrice: 99000,
    shippingFee: 0,
    amount: 99000,
    status: "waiting_confirm",
    buyerIg: "linh.passdo",
    buyerFullName: "Nguyễn Mai Linh",
    buyerPhone: "0981234567",
    buyerOldAddress: "12 Trần Hưng Đạo, Hoàn Kiếm, Hà Nội",
    expiredAt: Date.now() + 87000,
  },
  {
    id: "DEMO000",
    productId: "p3",
    productCode: "A003",
    productPrice: 150000,
    shippingFee: 20000,
    amount: 170000,
    status: "paid",
    packed: false,
    buyerIg: "khach.demo",
    buyerFullName: "Khách Demo",
    buyerPhone: "0912345678",
    buyerOldAddress: "Hà Nội",
    closedAt: Date.now() - 3600000,
  },
];

export default function App() {
  const getModeFromPath = () => {
    const path = window.location.pathname.toLowerCase();

    if (path.startsWith("/admin")) return "admin";
    if (path.startsWith("/payment")) return "payment";

    return "shop";
  };

  const [mode, setMode] = useState(getModeFromPath);

  function goTo(path) {
    window.history.pushState({}, "", path);
    setMode(getModeFromPath());
    if (String(path).toLowerCase().startsWith("/payment")) {
      window.setTimeout(() => window.scrollTo({ top: 0, behavior: "auto" }), 0);
    }
  }

  useEffect(() => {
    if (mode === "payment") {
      window.setTimeout(() => window.scrollTo({ top: 0, behavior: "auto" }), 0);
    }
  }, [mode]);

  useEffect(() => {
    const handlePopState = () => setMode(getModeFromPath());
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, []);
  const [adminUnlocked, setAdminUnlocked] = useState(false);
  const [pin, setPin] = useState("");

  const [products, setProducts] = useState([]);
  const [orders, setOrders] = useState([]);
  const [holdOrders, setHoldOrders] = useState([]);
  const [settings, setSettings] = useState({ paymentMinutes: DEFAULT_PAYMENT_MINUTES });
  const [productStats, setProductStats] = useState(emptyProductStats);

  const savedCustomerInfo = useMemo(() => getSavedCustomerInfo(), []);
  const [buyerIg, setBuyerIg] = useState(savedCustomerInfo.buyerIg);
  const [buyerFullName, setBuyerFullName] = useState(savedCustomerInfo.buyerFullName);
  const [buyerPhone, setBuyerPhone] = useState(savedCustomerInfo.buyerPhone);
  const [buyerProvince, setBuyerProvince] = useState(savedCustomerInfo.buyerProvince);
const [buyerDistrict, setBuyerDistrict] = useState(savedCustomerInfo.buyerDistrict);

const [buyerWard, setBuyerWard] = useState(savedCustomerInfo.buyerWard);

const [buyerAddress, setBuyerAddress] = useState(savedCustomerInfo.buyerAddress);
  // Đã có đủ thông tin lưu từ lần trước thì thu gọn form cho gọn màn hình
  const [showBuyerForm, setShowBuyerForm] = useState(
    () => ![savedCustomerInfo.buyerIg, savedCustomerInfo.buyerFullName, savedCustomerInfo.buyerPhone, savedCustomerInfo.buyerAddress, savedCustomerInfo.buyerWard, savedCustomerInfo.buyerDistrict, savedCustomerInfo.buyerProvince].every((v) => String(v || "").trim())
  );

  const [selectedOrderId, setSelectedOrderId] = useState(getSavedPaymentOrderId);
  const [instantPaymentOrder, setInstantPaymentOrder] = useState(null);
  const [search, setSearch] = useState("");
  const [shopProductsLoading, setShopProductsLoading] = useState(false);
  const [adminProductPage, setAdminProductPage] = useState(1);
  const [adminProductPageCursors, setAdminProductPageCursors] = useState([]);
  const [adminProductHasNextPage, setAdminProductHasNextPage] = useState(false);
  const [adminProductsLoading, setAdminProductsLoading] = useState(false);
  const [productForm, setProductForm] = useState({ idCode: "", price: "", editingId: "" });
  const [adminProductSearch, setAdminProductSearch] = useState("");
  const [adminStatusFilter, setAdminStatusFilter] = useState("all");
  const [showClosedOrders, setShowClosedOrders] = useState(false);
  const [showAdminClosedOrders, setShowAdminClosedOrders] = useState(false);
  const [adminScreen, setAdminScreen] = useState("main");
  const [toast, setToast] = useState("");
  const [now, setNow] = useState(Date.now());
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [adminBulkDeleteTarget, setAdminBulkDeleteTarget] = useState(null);
  const [packingDeleteTarget, setPackingDeleteTarget] = useState(null);
  const [transferNoticeOrder, setTransferNoticeOrder] = useState(null);
  const [buyingProductId, setBuyingProductId] = useState("");
  const [customerCancelTarget, setCustomerCancelTarget] = useState(null);
  const [pageVisible, setPageVisible] = useState(() => document.visibilityState !== "hidden");

  useEffect(() => {
    const handleVisibilityChange = () => setPageVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => document.removeEventListener("visibilitychange", handleVisibilityChange);
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
useEffect(() => {
  saveCustomerInfo({
    buyerIg,
    buyerFullName,
    buyerPhone,
    buyerProvince,
    buyerDistrict,
    buyerWard,
    buyerAddress,
  });
}, [
  buyerIg,
  buyerFullName,
  buyerPhone,
  buyerProvince,
  buyerDistrict,
  buyerWard,
  buyerAddress,
]);

  const selectedOrder = orders.find((order) => order.id === selectedOrderId) || (instantPaymentOrder?.id === selectedOrderId ? instantPaymentOrder : null);
  const phoneError = phoneValidationMessage(buyerPhone);
const fullAddress = [
  buyerAddress,
  buyerWard,
  buyerDistrict,
  buyerProvince,
]
.filter(Boolean)
.join(", ");

const addressError = addressValidationMessage(fullAddress);

  function showMessage(message) {
    setToast(message);
    window.setTimeout(() => setToast(""), 2400);
  }

  useEffect(() => {
    const unsubSettings = onSnapshot(
      doc(db, "settings", "main"),
      (snapshot) => {
        if (snapshot.exists()) {
          setSettings({ paymentMinutes: DEFAULT_PAYMENT_MINUTES, ...snapshot.data() });
        } else {
          setSettings({ paymentMinutes: DEFAULT_PAYMENT_MINUTES });
        }
      },
      (error) => {
        console.error("Lỗi đọc settings:", error);
      }
    );

    return () => {
      unsubSettings();
    };
  }, []);

  useEffect(() => {
    if (!(mode === "admin" && adminUnlocked)) return undefined;
    const unsubStats = onSnapshot(
      doc(db, PRODUCT_STATS_COLLECTION, PRODUCT_STATS_DOC_ID),
      (snapshot) => {
        if (!snapshot.exists()) {
          setProductStats(emptyProductStats());
          return;
        }
        setProductStats({ ...emptyProductStats(), ...snapshot.data() });
      },
      (error) => {
        console.error("Lỗi đọc thống kê sản phẩm:", error);
        showMessage("Không đọc được thống kê sản phẩm.");
      }
    );
    return () => unsubStats();
  }, [mode, adminUnlocked]);

  async function rebuildProductStats() {
    try {
      const snapshot = await getDocs(collection(db, "products"));
      const nextStats = emptyProductStats();
      snapshot.docs.forEach((item) => {
        const data = item.data();
        nextStats.totalProducts += 1;
        const field = getProductStatsField(data.status || "available");
        nextStats[field] += 1;
      });
      await setDoc(doc(db, PRODUCT_STATS_COLLECTION, PRODUCT_STATS_DOC_ID), {
        ...nextStats,
        rebuiltAt: Date.now(),
        updatedAt: Date.now(),
      }, { merge: true });
      setProductStats(nextStats);
      showMessage("Đã đồng bộ lại thống kê toàn bộ sản phẩm.");
    } catch (error) {
      console.error("Lỗi đồng bộ thống kê:", error);
      showMessage("Không đồng bộ được thống kê sản phẩm.");
    }
  }

  // idNumber is written when products are created or edited.
  // Avoid scanning hundreds of products automatically on every admin login.

  useEffect(() => {
    setAdminProductPage(1);
    setAdminProductPageCursors([]);
  }, [adminProductSearch, adminStatusFilter]);

  useEffect(() => {
    const isAdminProductsView = mode === "admin" && adminUnlocked;
    const isShopProductsView = mode === "shop";

    if (!pageVisible || (!isAdminProductsView && !isShopProductsView)) {
      if (!isAdminProductsView && !isShopProductsView) setProducts([]);
      setShopProductsLoading(false);
      setAdminProductsLoading(false);
      return undefined;
    }

    const rawSearch = (isAdminProductsView ? adminProductSearch : search).trim();
    const cleanSearch = normalizeProductId(rawSearch);
    // Bộ lọc "Chờ thanh toán" của admin: liệt kê mọi sản phẩm đang được khách giữ, không cần nhập ID
    const isPendingPayFilter = isAdminProductsView && adminStatusFilter === "pending_pay";
    if (!cleanSearch && !isPendingPayFilter) {
      setProducts([]);
      return undefined;
    }

    let unsubscribe = null;
    const timer = window.setTimeout(() => {
      const productsQuery = isPendingPayFilter
        ? query(collection(db, "products"), where("status", "in", PENDING_PAYMENT_PRODUCT_STATUSES), limit(ADMIN_PENDING_PAY_LIMIT))
        : query(
            collection(db, "products"),
            where("idNumber", "==", Number(cleanSearch)),
            limit(1)
          );

      unsubscribe = onSnapshot(
        productsQuery,
        (snapshot) => {
          const list = snapshot.docs
            .map((item) => ({ id: item.id, ...item.data() }))
            .filter((product) => isPendingPayFilter || normalizeProductId(product.idCode) === cleanSearch);
          setProducts(list);
        },
        (error) => {
          console.error("Lỗi đọc products:", error);
          setProducts([]);
          showMessage("Không đọc được sản phẩm từ Firebase.");
        }
      );
    }, PRODUCT_SEARCH_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      if (unsubscribe) unsubscribe();
    };
  }, [mode, adminUnlocked, pageVisible, search, adminProductSearch, adminStatusFilter]);

  function goToPrevAdminProductPage() {
    setAdminProductPage((value) => Math.max(1, value - 1));
  }

  function goToNextAdminProductPage() {
    if (!adminProductHasNextPage) return;
    setAdminProductPage((value) => value + 1);
  }

  // Admin quota strategy:
  // - Keep one realtime listener for paid orders during the whole admin session.
  // - Keep one realtime listener for waiting_confirm orders.
  // - Neither listener depends on adminScreen, so switching tabs does not reload all orders.
  useEffect(() => {
    if (!(mode === "admin" && adminUnlocked)) return undefined;

    const sortAdminOrders = (list) =>
      [...list].sort(
        (a, b) => Number(b.createdAt || b.closedAt || 0) - Number(a.createdAt || a.closedAt || 0)
      );

    const paidQuery = query(
      collection(db, "orders"),
      where("status", "==", "paid")
    );

    const waitingQuery = query(
      collection(db, "orders"),
      where("status", "==", "waiting_confirm"),
      limit(ADMIN_CONFIRM_ORDERS_LIMIT)
    );

    const unsubscribePaid = onSnapshot(
      paidQuery,
      (snapshot) => {
        const paidOrders = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }));
        setOrders((current) => {
          const waitingOrders = current.filter((order) => order.status === "waiting_confirm");
          return sortAdminOrders([...waitingOrders, ...paidOrders]);
        });
      },
      (error) => {
        console.error("Lỗi nghe đơn đã thanh toán:", error);
        showMessage("Không đọc được danh sách đơn đã thanh toán.");
      }
    );

    const unsubscribeWaiting = onSnapshot(
      waitingQuery,
      (snapshot) => {
        const waitingOrders = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }));
        setOrders((current) => {
          const paidOrders = current.filter((order) => order.status === "paid");
          return sortAdminOrders([...waitingOrders, ...paidOrders]);
        });
      },
      (error) => {
        console.error("Lỗi nghe đơn chờ xác nhận:", error);
        showMessage("Không đọc được đơn chờ xác nhận.");
      }
    );

    return () => {
      unsubscribePaid();
      unsubscribeWaiting();
    };
  }, [mode, adminUnlocked]);

  // Chỉ nghe các đơn đang giữ chỗ khi admin bật bộ lọc "Chờ thanh toán" (để biết ai đang giữ sản phẩm).
  useEffect(() => {
    if (!(mode === "admin" && adminUnlocked && adminStatusFilter === "pending_pay")) {
      setHoldOrders([]);
      return undefined;
    }
    const holdQuery = query(
      collection(db, "orders"),
      where("status", "in", ["customer_payment", "pending_payment"]),
      limit(ADMIN_PENDING_PAY_LIMIT)
    );
    const unsubscribe = onSnapshot(
      holdQuery,
      (snapshot) => setHoldOrders(snapshot.docs.map((item) => ({ id: item.id, ...item.data() }))),
      (error) => {
        console.error("Lỗi nghe đơn đang giữ:", error);
        showMessage("Không đọc được thông tin người đang giữ đơn.");
      }
    );
    return () => unsubscribe();
  }, [mode, adminUnlocked, adminStatusFilter]);

  // Customer/payment data keeps its own listener and is independent from admin tabs.
  useEffect(() => {
    if (mode === "admin" && adminUnlocked) return undefined;
    if (!pageVisible) return undefined;

    const normalizedPhoneForOrders = normalizePhone(buyerPhone);
    let ordersRef;

    if (normalizedPhoneForOrders) {
      ordersRef = query(
        collection(db, "orders"),
        where("buyerPhone", "==", normalizedPhoneForOrders),
        limit(CUSTOMER_ORDERS_LIMIT)
      );
    } else if (selectedOrderId) {
      ordersRef = doc(db, "orders", selectedOrderId);
    } else {
      setOrders([]);
      return undefined;
    }

    const unsubscribeOrders = onSnapshot(
      ordersRef,
      (snapshot) => {
        const docs = snapshot.docs ? snapshot.docs : snapshot.exists() ? [snapshot] : [];
        const list = docs.map((item) => ({ id: item.id, ...item.data() }));
        list.sort((a, b) => Number(b.createdAt || b.closedAt || 0) - Number(a.createdAt || a.closedAt || 0));
        setOrders(list);
      },
      (error) => {
        console.error("Lỗi đọc orders:", error);
        showMessage("Không đọc được đơn hàng từ Firebase.");
      }
    );

    return () => unsubscribeOrders();
  }, [mode, adminUnlocked, pageVisible, buyerPhone, selectedOrderId]);

  function loginAdmin() {
    if (pin === "123456") {
      setAdminUnlocked(true);
      showMessage("Đã vào admin.");
    } else {
      showMessage("Sai mã admin. Mã demo là 123456.");
    }
  }

  function logoutAdmin() {
    setAdminUnlocked(false);
    setPin("");
    setAdminScreen("main");
  }

  // Cuộn lên form thông tin khách, đánh dấu ô còn thiếu và báo cho người dùng
  function focusBuyerForm(message, fieldId) {
    window.dispatchEvent(new Event("shop:show-info"));
    setShowBuyerForm(true);
    showMessage(message);
    window.setTimeout(() => {
      const section = document.getElementById("buyer-info-section");
      const target = (fieldId && document.getElementById(fieldId)) || null;
      (section || target)?.scrollIntoView({ behavior: "smooth", block: "start" });
      if (section) {
        section.classList.remove("flash-attention");
        void section.offsetWidth;
        section.classList.add("flash-attention");
        window.setTimeout(() => section.classList.remove("flash-attention"), 1800);
      }
      if (target) {
        target.classList.add("input-invalid");
        window.setTimeout(() => target.classList.remove("input-invalid"), 3000);
        window.setTimeout(() => target.focus({ preventScroll: true }), 450);
      }
    }, 60);
  }

  async function handleBuy(product) {
    if (buyingProductId) return;
    const missingField = [
      [buyerIg, "buyer-ig"],
      [buyerFullName, "buyer-name"],
      [buyerPhone, "buyer-phone"],
      [buyerAddress, "buyer-address"],
      [buyerProvince, "buyer-province"],
      [buyerDistrict, "buyer-district"],
      [buyerWard, "buyer-ward"],
    ].find(([value]) => !String(value || "").trim());
    if (missingField) {
      focusBuyerForm("Bạn chưa điền thông tin nhận hàng. Vui lòng nhập đầy đủ trước khi mua.", missingField[1]);
      return;
    }
    if (phoneError) {
      focusBuyerForm(phoneError, "buyer-phone");
      return;
    }
    if (addressError) {
      focusBuyerForm(addressError, "buyer-ward");
      return;
    }
    if (product.status !== "available") {
      showMessage("Sản phẩm này hiện không còn để mua.");
      return;
    }

    const normalizedBuyerPhone = normalizePhone(buyerPhone);
    let buyerOrdersForDecision = orders.filter((order) => normalizePhone(order.buyerPhone) === normalizedBuyerPhone);

    try {
      const buyerOrdersSnapshot = await getDocs(query(collection(db, "orders"), where("buyerPhone", "==", normalizedBuyerPhone), limit(CUSTOMER_ORDERS_LIMIT)));
      buyerOrdersForDecision = buyerOrdersSnapshot.docs.map((item) => ({ id: item.id, ...item.data() }));
    } catch (error) {
      console.warn("Không đọc nhanh được đơn theo SĐT, dùng dữ liệu đang có:", error);
    }

    const existingPaymentOrder = buyerOrdersForDecision.find(
      (order) =>
        ["customer_payment", "pending_payment"].includes(order.status) &&
        (!order.expiredAt || order.expiredAt + PAYMENT_EXPIRED_GRACE_MS > now)
    );

    if (existingPaymentOrder) {
      setSelectedOrderId(existingPaymentOrder.id);
      savePaymentOrderId(existingPaymentOrder.id);
      showMessage("Bạn đang có đơn cần thanh toán, hãy thanh toán hoặc hủy đơn đó để mua đơn này");
      return;
    }

    const isFirstOrderForBuyer = !buyerOrdersForDecision.some((order) => ["paid", "waiting_confirm", "customer_payment", "pending_payment"].includes(order.status));
    const shippingFee = isFirstOrderForBuyer ? FIRST_ORDER_SHIPPING_FEE : 0;
    const orderId = String(Date.now()).slice(-6) + "-" + product.idCode;
    const expiresInMs = Math.max(1, Number(settings.paymentMinutes || DEFAULT_PAYMENT_MINUTES)) * 60 * 1000;

    setBuyingProductId(product.id);

    try {
      const createdOrder = await runTransaction(db, async (transaction) => {
        const productRef = doc(db, "products", product.id);
        const orderRef = doc(db, "orders", orderId);
        const lockRef = doc(db, ACTIVE_PAYMENT_LOCK_COLLECTION, normalizedBuyerPhone);

        const productSnap = await transaction.get(productRef);
        if (!productSnap.exists()) {
          const error = new Error("PRODUCT_NOT_FOUND");
          error.code = "PRODUCT_NOT_FOUND";
          throw error;
        }

        const liveProduct = productSnap.data();
        if (liveProduct.status !== "available") {
          const error = new Error("PRODUCT_NOT_AVAILABLE");
          error.code = "PRODUCT_NOT_AVAILABLE";
          throw error;
        }

        const lockSnap = await transaction.get(lockRef);
        if (lockSnap.exists()) {
          const lock = lockSnap.data();
          if (["customer_payment", "pending_payment"].includes(lock.status) && (!lock.expiredAt || lock.expiredAt + PAYMENT_EXPIRED_GRACE_MS > Date.now())) {
            const error = new Error("ACTIVE_PAYMENT_ORDER");
            error.code = "ACTIVE_PAYMENT_ORDER";
            error.orderId = lock.orderId || "";
            throw error;
          }
        }

        const productPrice = Number(liveProduct.price || product.price || 0);
        const newOrder = {
          id: orderId,
          productId: product.id,
          productCode: liveProduct.idCode || product.idCode,
          productPrice,
          shippingFee,
          amount: productPrice + shippingFee,
          status: "customer_payment",
          buyerIg: buyerIg.trim(),
          buyerFullName: buyerFullName.trim(),
          buyerPhone: normalizedBuyerPhone,
          buyerAddress: buyerAddress.trim(),
          buyerWard: buyerWard.trim(),
          buyerDistrict: buyerDistrict.trim(),
          buyerProvince: buyerProvince.trim(),
          buyerFullAddress: fullAddress,
          createdAt: Date.now(),
          expiredAt: Date.now() + expiresInMs,
          packed: false,
        };

        transaction.set(orderRef, newOrder);
        transaction.update(productRef, {
          status: "reserved",
          reservedByIg: newOrder.buyerIg,
          reservedUntil: newOrder.expiredAt,
          updatedAt: Date.now(),
        });
        transaction.set(doc(db, PRODUCT_STATS_COLLECTION, PRODUCT_STATS_DOC_ID), {
          availableProducts: increment(-1),
          reservedProducts: increment(1),
          updatedAt: Date.now(),
        }, { merge: true });
        transaction.set(lockRef, {
          orderId,
          productId: product.id,
          buyerPhone: normalizedBuyerPhone,
          status: "customer_payment",
          expiredAt: newOrder.expiredAt,
          updatedAt: Date.now(),
        });

        return newOrder;
      });

      setInstantPaymentOrder(createdOrder);
      setSelectedOrderId(createdOrder.id);
      savePaymentOrderId(createdOrder.id);
      goTo("/payment");
      showMessage(
        isFirstOrderForBuyer
          ? "Đơn đầu tiên đã cộng 20.000đ phí ship."
          : "Đã giữ sản phẩm, vui lòng chuyển khoản trong thời gian hiển thị."
      );
    } catch (error) {
      console.error("Lỗi tạo đơn:", error);
      if (error.code === "ACTIVE_PAYMENT_ORDER") {
        if (error.orderId) {
          setSelectedOrderId(error.orderId);
          savePaymentOrderId(error.orderId);
        }
        showMessage("Bạn đang có đơn cần thanh toán, hãy thanh toán hoặc hủy đơn đó để mua đơn này");
      } else if (error.code === "PRODUCT_NOT_AVAILABLE") {
        showMessage("Sản phẩm này vừa có người giữ trước. Bạn chọn sản phẩm khác nhé.");
      } else {
        showMessage("Không tạo được đơn. Hãy kiểm tra Firebase/Vercel.");
      }
    } finally {
      setBuyingProductId("");
    }
  }

  async function handleDownloadQr(order) {
    if (!order) return;
    const url = createVietQrUrl(order);
    const fileName = createQrFileName(order);

    try {
      const response = await fetch(url, { mode: "cors" });
      const blob = await response.blob();

      // Điện thoại: mở bảng chia sẻ để chọn "Lưu hình ảnh" vào album.
      try {
        const file = new File([blob], fileName, { type: blob.type || "image/png" });
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title: "Mã QR chuyển khoản" });
          return;
        }
      } catch (shareError) {
        if (shareError && shareError.name === "AbortError") return;
      }

      const blobUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = blobUrl;
      link.download = fileName;
      link.rel = "noopener";
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 1200);
      showMessage("Đã lưu/tải mã QR về máy. Nếu điện thoại hỏi quyền, hãy chọn Lưu ảnh.");
    } catch (error) {
      console.error("Lỗi tải QR:", error);
      const link = document.createElement("a");
      link.href = url;
      link.download = fileName;
      link.target = "_blank";
      link.rel = "noopener";
      document.body.appendChild(link);
      link.click();
      link.remove();
      showMessage("Nếu QR chưa tự lưu, hãy giữ vào ảnh QR rồi chọn Lưu ảnh.");
    }
  }

  async function handleConfirmTransferred(order) {
    try {
      const batch = writeBatch(db);

      batch.update(doc(db, "orders", order.id), {
        status: "waiting_confirm",
        transferredAt: Date.now(),
        expiredAt: null,
        updatedAt: Date.now(),
      });

      if (order.productId) {
        batch.update(doc(db, "products", order.productId), {
          status: "waiting_confirm",
          reservedUntil: null,
          updatedAt: Date.now(),
        });
      }

      if (order.buyerPhone) {
        batch.delete(doc(db, ACTIVE_PAYMENT_LOCK_COLLECTION, normalizePhone(order.buyerPhone)));
      }

      await batch.commit();
      setOrders((current) => current.filter((item) => item.id !== order.id));

      if (selectedOrderId === order.id) {
        clearSavedPaymentOrderId();
      }
      if (instantPaymentOrder?.id === order.id) {
        setInstantPaymentOrder(null);
      }
      setTransferNoticeOrder({ ...order, status: "waiting_confirm", expiredAt: null });
    } catch (error) {
      console.error("Lỗi báo đã chuyển khoản:", error);
      showMessage("Không cập nhật được trạng thái chuyển khoản.");
    }
  }

  async function handleConfirmPaid(order) {
    try {
      const batch = writeBatch(db);
      batch.update(doc(db, "orders", order.id), {
        status: "paid",
        closedAt: Date.now(),
        packed: Boolean(order.packed),
        updatedAt: Date.now(),
      });
      batch.update(doc(db, "products", order.productId), {
        status: "sold",
        closedAt: Date.now(),
        updatedAt: Date.now(),
      });
      applyProductStatusStatsDelta(batch, "waiting_confirm", "sold");
      await batch.commit();
      setOrders((current) => current.map((item) => item.id === order.id ? {
        ...item,
        status: "paid",
        closedAt: Date.now(),
        packed: Boolean(order.packed),
        updatedAt: Date.now(),
      } : item));
      showMessage("Đã xác nhận nhận tiền và chốt đơn.");
    } catch (error) {
      console.error("Lỗi xác nhận đơn:", error);
      showMessage("Không xác nhận được đơn.");
    }
  }

  async function handleCancelOrder(order) {
    try {
      const batch = writeBatch(db);
      batch.update(doc(db, "orders", order.id), {
        status: "cancelled",
        cancelledAt: Date.now(),
        updatedAt: Date.now(),
      });
      batch.update(doc(db, "products", order.productId), {
        status: "available",
        reservedByIg: null,
        reservedUntil: null,
        updatedAt: Date.now(),
      });
      applyProductStatusStatsDelta(batch, order.status || "waiting_confirm", "available");
      if (order.buyerPhone) {
        batch.delete(doc(db, ACTIVE_PAYMENT_LOCK_COLLECTION, normalizePhone(order.buyerPhone)));
      }
      await batch.commit();

      if (selectedOrderId === order.id) {
        setSelectedOrderId("");
        clearSavedPaymentOrderId();
      }
      if (instantPaymentOrder?.id === order.id) {
        setInstantPaymentOrder(null);
      }
      showMessage("Đã hủy đơn và mở lại sản phẩm.");
    } catch (error) {
      console.error("Lỗi hủy đơn:", error);
      showMessage("Không hủy được đơn.");
    }
  }

  useEffect(() => {
    const expiredOrders = orders.filter(
      (order) => ["customer_payment", "pending_payment"].includes(order.status) && order.expiredAt && order.expiredAt + PAYMENT_EXPIRED_GRACE_MS <= now
    );
    if (!expiredOrders.length) return;

    const markExpired = async () => {
      const batch = writeBatch(db);
      expiredOrders.forEach((order) => {
        batch.update(doc(db, "orders", order.id), {
          status: "expired",
          expiredAt: order.expiredAt,
          updatedAt: Date.now(),
        });

        if (order.buyerPhone) {
          batch.delete(doc(db, ACTIVE_PAYMENT_LOCK_COLLECTION, normalizePhone(order.buyerPhone)));
        }

        if (order.productId) {
          batch.update(doc(db, "products", order.productId), {
            status: "available",
            reservedByIg: null,
            reservedUntil: null,
            updatedAt: Date.now(),
          });
          applyProductStatusStatsDelta(batch, order.status || "customer_payment", "available");
        }
      });

      await batch.commit();
    };

    markExpired().catch((error) => {
      console.error("Lỗi cập nhật đơn hết hạn:", error);
    });
  }, [now, orders]);

  async function handleAddProduct(event) {
    event.preventDefault();
    const idCode = productForm.idCode.replace(/\D/g, "");
    const rawPrice = Number(productForm.price || 0);
    const price = rawPrice * 1000;
    if (!idCode || !rawPrice) {
      showMessage("Nhập ID và giá sản phẩm.");
      return;
    }
    try {
      const duplicateSnapshot = await getDocs(query(collection(db, "products"), where("idCode", "==", idCode), limit(2)));
      const duplicate = duplicateSnapshot.docs.some((item) => item.id !== productForm.editingId);
      if (duplicate) {
        showMessage("ID sản phẩm đã tồn tại.");
        return;
      }

      if (productForm.editingId) {
        const batch = writeBatch(db);
        batch.update(doc(db, "products", productForm.editingId), {
          idCode,
          idNumber: getProductIdNumber(idCode),
          price,
          updatedAt: Date.now(),
        });

        orders
          .filter((order) => order.productId === productForm.editingId)
          .forEach((order) => {
            batch.update(doc(db, "orders", order.id), {
              productCode: idCode,
              productPrice: price,
              amount: price + Number(order.shippingFee || 0),
              updatedAt: Date.now(),
            });
          });

        await batch.commit();
        showMessage("Đã sửa sản phẩm.");
      } else {
        const productId = createId();
        const batch = writeBatch(db);
        batch.set(doc(db, "products", productId), {
          id: productId,
          idCode,
          idNumber: getProductIdNumber(idCode),
          price,
          status: "available",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
        applyProductStatsDelta(batch, { totalProducts: 1, availableProducts: 1 });
        await batch.commit();
        showMessage("Đã thêm sản phẩm.");
      }

      setProductForm({ idCode: "", price: "", editingId: "" });
    } catch (error) {
      console.error("Lỗi lưu sản phẩm:", error);
      showMessage("Không lưu được sản phẩm vào Firebase.");
    }
  }

  function handleEditProduct(product) {
    setProductForm({ idCode: product.idCode, price: String(Math.round(Number(product.price || 0) / 1000)), editingId: product.id });
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function cancelEditProduct() {
    setProductForm({ idCode: "", price: "", editingId: "" });
  }

  function handleDeleteProduct(product) {
    setDeleteTarget(product);
  }

  async function confirmDeleteProduct() {
    if (!deleteTarget) return;
    const product = deleteTarget;

    try {
      const batch = writeBatch(db);
      batch.delete(doc(db, "products", product.id));
      applyProductStatsDelta(batch, { totalProducts: -1, [getProductStatsField(product.status || "available")]: -1 });

      orders
        .filter((order) => order.productId === product.id && ["customer_payment", "pending_payment", "waiting_confirm"].includes(order.status))
        .forEach((order) => {
          batch.update(doc(db, "orders", order.id), {
            status: "cancelled",
            cancelledAt: Date.now(),
            updatedAt: Date.now(),
          });
        });

      await batch.commit();
      setDeleteTarget(null);
      showMessage("Đã xóa sản phẩm.");
    } catch (error) {
      console.error("Lỗi xóa sản phẩm:", error);
      showMessage("Không xóa được sản phẩm.");
    }
  }

async function requestDeleteAdminProducts() {
  try {
    showMessage("Đang tải toàn bộ sản phẩm từ Firebase...");

    // Lấy TOÀN BỘ sản phẩm trong Firebase
    const snapshot = await getDocs(collection(db, "products"));

    const allProducts = snapshot.docs.map((item) => ({
      id: item.id,
      ...item.data(),
    }));

    if (!allProducts.length) {
      showMessage("Firebase không có sản phẩm nào để xóa.");
      return;
    }

    setAdminBulkDeleteTarget({
      products: allProducts,
    });
  } catch (error) {
    console.error("Lỗi lấy toàn bộ sản phẩm để xóa:", error);
    showMessage("Không thể tải danh sách sản phẩm từ Firebase.");
  }
}

async function confirmDeleteAdminProducts() {
  const list = adminBulkDeleteTarget?.products || [];

  if (!list.length) {
    setAdminBulkDeleteTarget(null);
    return;
  }

  try {
    showMessage(`Đang xóa ${list.length} sản phẩm...`);

    // Firestore giới hạn tối đa 500 thao tác trong một batch.
    // Dùng 450 để đảm bảo an toàn.
    const BATCH_SIZE = 450;

    for (let start = 0; start < list.length; start += BATCH_SIZE) {
      const chunk = list.slice(start, start + BATCH_SIZE);

      const batch = writeBatch(db);

      chunk.forEach((product) => {
        batch.delete(doc(db, "products", product.id));
      });

      await batch.commit();
    }

    // Đưa thống kê sản phẩm về 0
    await setDoc(
      doc(db, PRODUCT_STATS_COLLECTION, PRODUCT_STATS_DOC_ID),
      {
        totalProducts: 0,
        availableProducts: 0,
        reservedProducts: 0,
        soldProducts: 0,
        updatedAt: Date.now(),
      },
      { merge: true }
    );

    // Xóa sản phẩm đang hiển thị trên giao diện
    setProducts([]);

    // Đóng hộp xác nhận
    setAdminBulkDeleteTarget(null);

    // Xóa ô tìm kiếm
    setAdminProductSearch("");

    showMessage(
      `Đã xóa toàn bộ ${list.length} sản phẩm trong Firebase.`
    );
  } catch (error) {
    console.error("Lỗi xóa toàn bộ sản phẩm:", error);
    showMessage(
      "Có lỗi xảy ra khi xóa sản phẩm. Kiểm tra Firebase."
    );
  }
}

  async function handleSetProductStatus(product, status) {
    try {
      if (status === "available") {
        const updatedAt = Date.now();
        const batch = writeBatch(db);
        batch.update(doc(db, "products", product.id), {
          status: "available",
          reservedByIg: null,
          reservedUntil: null,
          closedAt: null,
          updatedAt,
        });
        applyProductStatusStatsDelta(batch, product.status || "available", "available");

        const relatedOrders = orders.filter((order) => order.productId === product.id);

        relatedOrders
          .filter((order) => ["customer_payment", "pending_payment", "waiting_confirm"].includes(order.status))
          .forEach((order) => {
            batch.update(doc(db, "orders", order.id), {
              status: "cancelled",
              cancelledAt: updatedAt,
              updatedAt,
            });
          });

        // Khi một sản phẩm đã bán được mở lại, chuyển đơn đã chốt sang
        // trạng thái "reopened". Listener và màn hình Đóng hàng chỉ lấy
        // đơn có status = "paid", nên item sẽ tự biến mất khỏi Đóng hàng.
        relatedOrders
          .filter((order) => order.status === "paid")
          .forEach((order) => {
            batch.update(doc(db, "orders", order.id), {
              status: "reopened",
              reopenedAt: updatedAt,
              packed: false,
              updatedAt,
            });
          });

        await batch.commit();

        // Cập nhật UI ngay, không cần chờ Firestore listener trả dữ liệu mới.
        setOrders((current) =>
          current
            .filter((order) => !(order.productId === product.id && order.status === "paid"))
            .map((order) =>
              order.productId === product.id && ["customer_payment", "pending_payment", "waiting_confirm"].includes(order.status)
                ? { ...order, status: "cancelled", cancelledAt: updatedAt, updatedAt }
                : order
            )
        );

        showMessage("Đã mở lại sản phẩm và xóa khỏi mục Đóng hàng.");
        return;
      }

      if (status === "sold") {
        const manualOrderId = "MANUAL-" + String(Date.now()).slice(-6);
        const manualOrder = {
          id: manualOrderId,
          productId: product.id,
          productCode: product.idCode,
          productPrice: Number(product.price || 0),
          shippingFee: 0,
          amount: Number(product.price || 0),
          status: "paid",
          packed: false,
          isManualSold: true,
          buyerIg: "",
          buyerFullName: "",
          buyerPhone: "",
          buyerAddress: "",
          buyerWard: "",
          buyerDistrict: "",
          buyerProvince: "",
          buyerFullAddress: "",
          createdAt: Date.now(),
          closedAt: Date.now(),
        };

        const batch = writeBatch(db);
        batch.set(doc(db, "orders", manualOrderId), manualOrder);
        batch.update(doc(db, "products", product.id), {
          status: "sold",
          closedAt: Date.now(),
          updatedAt: Date.now(),
        });
        applyProductStatusStatsDelta(batch, product.status || "available", "sold");
        await batch.commit();
        setOrders((current) => [manualOrder, ...current.filter((item) => item.id !== manualOrder.id)]);

        showMessage("Đã chuyển sản phẩm sang đã bán. Trang khách vẫn hiển thị trạng thái Đã bán.");
      }
    } catch (error) {
      console.error("Lỗi đổi trạng thái sản phẩm:", error);
      showMessage("Không đổi được trạng thái sản phẩm.");
    }
  }

  async function handleUpdatePaymentMinutes(value) {
    const minutes = Math.max(1, Math.min(30, Number(value || 1)));
    setSettings({ paymentMinutes: minutes });

    try {
      await setDoc(
        doc(db, "settings", "main"),
        {
          paymentMinutes: minutes,
          updatedAt: Date.now(),
        },
        { merge: true }
      );
    } catch (error) {
      console.error("Lỗi lưu thời gian thanh toán:", error);
      showMessage("Không lưu được thời gian thanh toán.");
    }
  }

  async function handleTogglePackedByPhone(phone, packed) {
    try {
      const batch = writeBatch(db);
      orders
        .filter((order) => order.status === "paid" && normalizePhone(order.buyerPhone) === phone)
        .forEach((order) => {
          batch.update(doc(db, "orders", order.id), {
            packed,
            updatedAt: Date.now(),
          });
        });

      await batch.commit();
      setOrders((current) => current.map((item) =>
        item.status === "paid" && normalizePhone(item.buyerPhone) === phone
          ? { ...item, packed, updatedAt: Date.now() }
          : item
      ));
      showMessage(packed ? "Đã đánh dấu đóng hàng." : "Đã chuyển về chưa đóng hàng.");
    } catch (error) {
      console.error("Lỗi cập nhật đóng hàng:", error);
      showMessage("Không cập nhật được trạng thái đóng hàng.");
    }
  }

  async function handleSaveTrackingCodes(entries) {
    const codeByPhone = new Map();
    entries.forEach(({ phone, code }) => {
      const p = normalizeSheetPhone(phone);
      const c = String(code ?? "").trim();
      if (p && c) codeByPhone.set(p, c);
    });
    const targets = orders.filter((order) => order.status === "paid" && codeByPhone.has(normalizeSheetPhone(order.buyerPhone)));
    const matchedPhones = new Set(targets.map((order) => normalizeSheetPhone(order.buyerPhone)));
    const notFound = [...codeByPhone.keys()].filter((p) => !matchedPhones.has(p));
    try {
      const now = Date.now();
      for (let i = 0; i < targets.length; i += 400) {
        const batch = writeBatch(db);
        targets.slice(i, i + 400).forEach((order) => {
          batch.update(doc(db, "orders", order.id), { trackingCode: codeByPhone.get(normalizeSheetPhone(order.buyerPhone)), updatedAt: now });
        });
        await batch.commit();
      }
      const ids = new Map(targets.map((order) => [order.id, codeByPhone.get(normalizeSheetPhone(order.buyerPhone))]));
      setOrders((current) => current.map((item) => ids.has(item.id) ? { ...item, trackingCode: ids.get(item.id), updatedAt: now } : item));
      return { updated: matchedPhones.size, notFound, total: codeByPhone.size };
    } catch (error) {
      console.error("Lỗi lưu mã vận chuyển:", error);
      return { updated: 0, notFound, total: codeByPhone.size, error: true };
    }
  }

  async function handleSavePackingNote(phone, text) {
    const key = normalizeSheetPhone(phone);
    const targets = orders.filter((order) => order.status === "paid" && normalizeSheetPhone(order.buyerPhone) === key);
    if (!targets.length) return false;
    const note = String(text ?? "").trim();
    try {
      const now = Date.now();
      for (let i = 0; i < targets.length; i += 400) {
        const batch = writeBatch(db);
        targets.slice(i, i + 400).forEach((order) => batch.update(doc(db, "orders", order.id), { packingNote: note, updatedAt: now }));
        await batch.commit();
      }
      const ids = new Set(targets.map((order) => order.id));
      setOrders((current) => current.map((item) => ids.has(item.id) ? { ...item, packingNote: note, updatedAt: now } : item));
      showMessage(note ? "Đã lưu ghi chú." : "Đã xóa ghi chú.");
      return true;
    } catch (error) {
      console.error("Lỗi lưu ghi chú:", error);
      showMessage("Không lưu được ghi chú.");
      return false;
    }
  }

  function requestDeletePackingOrder(order) {
    setPackingDeleteTarget({ type: "single", orders: [order] });
  }

  function requestDeleteAllPackingOrders(ordersToDelete) {
    setPackingDeleteTarget({ type: "all", orders: ordersToDelete });
  }

  async function confirmDeletePackingOrders() {
    if (!packingDeleteTarget || !packingDeleteTarget.orders?.length) return;

    try {
      const batch = writeBatch(db);
      packingDeleteTarget.orders.forEach((order) => {
        batch.delete(doc(db, "orders", order.id));
      });
      await batch.commit();
      const deletedIds = new Set(packingDeleteTarget.orders.map((order) => order.id));
      setOrders((current) => current.filter((item) => !deletedIds.has(item.id)));

      const count = packingDeleteTarget.orders.length;
      setPackingDeleteTarget(null);
      showMessage(count > 1 ? "Đã xóa toàn bộ sản phẩm trong màn hình đóng hàng." : "Đã xóa item khỏi màn hình đóng hàng.");
    } catch (error) {
      console.error("Lỗi xóa item đóng hàng:", error);
      showMessage("Không xóa được item trong màn hình đóng hàng.");
    }
  }

  const normalizedCurrentPhone = normalizePhone(buyerPhone);
  const customerPaymentStatuses = ["customer_payment", "pending_payment"];
  const customerPaymentOrders = orders.filter((order) => customerPaymentStatuses.includes(order.status));
  const customerActiveOrders = customerPaymentOrders.filter((order) => normalizedCurrentPhone && normalizePhone(order.buyerPhone) === normalizedCurrentPhone);
  const adminActiveOrders = orders.filter((order) => order.status === "waiting_confirm");
  const closedOrders = orders.filter((order) => order.status === "paid");
  const customerClosedOrders = closedOrders.filter((order) => normalizedCurrentPhone && normalizePhone(order.buyerPhone) === normalizedCurrentPhone);
  const customerWaitingConfirmOrders = orders.filter((order) => order.status === "waiting_confirm" && normalizedCurrentPhone && normalizePhone(order.buyerPhone) === normalizedCurrentPhone);
  const continuePaymentOrder = orders.find((order) => order.id === selectedOrderId && customerPaymentStatuses.includes(order.status) && (!order.expiredAt || order.expiredAt + PAYMENT_EXPIRED_GRACE_MS > now)) || (instantPaymentOrder && customerPaymentStatuses.includes(instantPaymentOrder.status) && (!instantPaymentOrder.expiredAt || instantPaymentOrder.expiredAt + PAYMENT_EXPIRED_GRACE_MS > now) ? instantPaymentOrder : null) || customerActiveOrders.find((order) => !order.expiredAt || order.expiredAt + PAYMENT_EXPIRED_GRACE_MS > now) || null;

  useEffect(() => {
    if (!instantPaymentOrder) return;
    const liveOrder = orders.find((order) => order.id === instantPaymentOrder.id);
    if (liveOrder && liveOrder.createdAt === instantPaymentOrder.createdAt) {
      setInstantPaymentOrder(null);
    }
  }, [orders, instantPaymentOrder]);

  useEffect(() => {
    const savedOrderId = getSavedPaymentOrderId();
    if (!savedOrderId) return;

    const savedOrder = orders.find((order) => order.id === savedOrderId);
    if (!savedOrder) return;

    if (["customer_payment", "pending_payment"].includes(savedOrder.status) && (!savedOrder.expiredAt || savedOrder.expiredAt + PAYMENT_EXPIRED_GRACE_MS > now)) {
      if (selectedOrderId !== savedOrderId) setSelectedOrderId(savedOrderId);
      return;
    }

    clearSavedPaymentOrderId();
    if (selectedOrderId === savedOrderId) setSelectedOrderId("");
  }, [orders, now, selectedOrderId]);

  return (
    <div className={mode === "admin" ? "app admin-mode" : "app"}>
      <style>{`
        :root { --blue: #B3EBF2; --dark: #0f172a; --muted: #64748b; --line: #d9eef2; --bg: #f8fdff; --danger: #ef4444; --success: #16a34a; }
        * { box-sizing: border-box; }
        html, body, #root { width: 100%; max-width: 100%; overflow-x: hidden; }
        body { margin: 0; font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: var(--bg); color: var(--dark); }
        button, input, textarea, a { font: inherit; }
        a { color: inherit; text-decoration: none; }
        img, svg { max-width:100%; }
        input, button { min-width:0; }
        .app { min-height: 100vh; width:100%; max-width:100vw; overflow-x:hidden; padding: 14px; background: radial-gradient(circle at top left, rgba(179,235,242,.7), transparent 34%), linear-gradient(180deg,#f9fdff 0%,#eefbff 100%); }
        .shell { width:100%; max-width: 1180px; margin: 0 auto; overflow-x:hidden; }
        .header { position:relative; overflow:hidden; background: linear-gradient(135deg,#0f172a 0%,#164e63 55%,#B3EBF2 100%); color:white; border: 0; border-radius: 28px; padding: 18px; box-shadow: 0 18px 44px rgba(15,23,42,.18); margin-bottom: 16px; }
        .header::after { content:""; position:absolute; width:180px; height:180px; right:-54px; top:-70px; background:rgba(255,255,255,.22); border-radius:999px; }
        .header .muted { color:rgba(255,255,255,.78); }
        .title { display:flex; align-items:center; gap:10px; }
        .logo { width:54px; height:54px; border-radius:20px; background: rgba(255,255,255,.96); color:#0f172a; display:grid; place-items:center; font-weight:950; box-shadow:0 12px 30px rgba(15,23,42,.2); }
        h1 { font-size: 24px; margin:0; }
        h2 { font-size: 18px; margin:0 0 10px; }
        .muted { color: var(--muted); font-size: 13px; margin: 4px 0; }
        .row { display:flex; align-items:center; gap:8px; min-width:0; max-width:100%; }
        .between { display:flex; align-items:center; justify-content:space-between; gap:10px; min-width:0; max-width:100%; }
        .tabs { display:flex; gap:8px; flex-wrap:wrap; margin-top:12px; }
        .btn { border:0; background: linear-gradient(135deg,#B3EBF2,#8de1ee); color:#0f172a; border-radius: 16px; padding: 11px 15px; font-weight: 850; cursor:pointer; transition: .18s; box-shadow:0 10px 22px rgba(45,173,190,.16); }
        .btn:hover { transform: translateY(-1px); filter: brightness(.99); }
        .btn.secondary { background:rgba(255,255,255,.75); border:1px solid rgba(179,235,242,.9); box-shadow:none; }
        .btn.danger { background:#fee2e2; color:#991b1b; }
        .btn.success { background:#dcfce7; color:#166534; }
        .btn.small { padding: 7px 10px; border-radius: 12px; font-size: 13px; }
        .card { min-width:0; max-width:100%; background:rgba(255,255,255,.88); backdrop-filter: blur(12px); border:1px solid rgba(179,235,242,.75); border-radius: 26px; padding: 16px; box-shadow: 0 18px 42px rgba(15, 23, 42, .08); }
        .form-grid { display:grid; grid-template-columns: repeat(4, 1fr); gap:10px; }
        .input { width:100%; border:1.5px solid rgba(73,190,209,.45); border-radius: 18px; padding: 13px 14px; outline:none; background:rgba(255,255,255,.95); box-shadow: inset 0 1px 0 rgba(255,255,255,.8); }
        .input:focus { box-shadow: 0 0 0 4px rgba(179,235,242,.35); }
        .field-error { color:#dc2626; font-size:12px; margin:4px 0 0; }
        .grid-products { display:grid; grid-template-columns: repeat(auto-fill, minmax(165px, 1fr)); gap:14px; }
        .product-card { position:relative; min-height: 188px; display:flex; flex-direction:column; justify-content:space-between; overflow:hidden; isolation:isolate; }
        .product-card::before { content:""; position:absolute; inset:0 0 auto 0; height:7px; background:linear-gradient(90deg,#B3EBF2,#0ea5e9,#B3EBF2); z-index:-1; }
        .product-main { text-align:center; display:grid; gap:8px; }
        .product-label { margin:0; font-size:12px; font-weight:500; color:var(--muted); letter-spacing:.2px; }
        .product-code { display:inline-flex; align-items:center; justify-content:center; min-width:92px; margin:4px auto; padding:10px 14px; border-radius:24px; background:linear-gradient(180deg,#f1feff,#d8f7fb); border:1px solid rgba(73,190,209,.45); color:#0f172a; font-size: 36px; font-weight: 950; letter-spacing:.8px; text-align:center; box-shadow:0 16px 30px rgba(14,116,144,.12); }
        .product-price-status { display:flex; align-items:center; justify-content:center; gap:8px; flex-wrap:wrap; }
        .pagination { display:flex; justify-content:center; align-items:center; gap:8px; flex-wrap:wrap; margin-top:14px; }
        .pagination .btn.active-page { background:#0f172a; color:#fff; }
        .status { display:inline-flex; align-items:center; justify-content:center; border-radius:999px; padding:5px 9px; font-size:12px; font-weight:900; white-space:nowrap; }
        .status.available { background:#dcfce7; color:#166534; }
        .status.reserved { background:#fef9c3; color:#854d0e; }
        .status.waiting { background:#e0e7ff; color:#3730a3; }
        .status.sold { background:#e2e8f0; color:#475569; }
        .status.danger { background:#fee2e2; color:#991b1b; }
        .search-box { position:relative; flex:1 1 0; min-width:0; max-width:100%; }
        .search-box svg { position:absolute; left:12px; top:50%; transform:translateY(-50%); color:#64748b; width:18px; height:18px; pointer-events:none; }
        .search-input { padding-left: 38px; }
        .payment-layout { display:grid; grid-template-columns: minmax(260px, 1fr) minmax(260px, 390px); gap:14px; align-items:start; }
        .qr-wrap { text-align:center; background:rgba(255,255,255,.92); border:1px solid rgba(179,235,242,.8); border-radius:28px; padding:14px; box-shadow:0 18px 44px rgba(15,23,42,.08); }
        .qr-wrap img { max-width:100%; width:320px; aspect-ratio:1/1; object-fit:contain; }
        .qr-timer { margin:8px auto 2px; font-size:28px; font-weight:950; color:#0f172a; letter-spacing:1px; }
        .qr-note { margin:0 auto 8px; font-size:12px; color:#64748b; font-weight:700; }
        .shipping-note { margin:6px 0 0; font-size:13px; color:#0369a1; font-weight:900; }
        .back-arrow-btn { width:auto; min-width:0; height:34px; border-radius:999px; padding:6px 10px; display:inline-flex; align-items:center; justify-content:center; gap:5px; flex:0 0 auto !important; font-size:13px; font-weight:400; }
        .back-arrow-btn .back-icon { font-size:20px; line-height:1; font-weight:950; }
        .back-arrow-btn .back-text { font-weight:400; }
        .payment-confirm-row { display:flex; justify-content:center; align-items:center; gap:10px; flex-wrap:wrap; }
        .payment-confirm-btn { background:var(--blue); color:#0f172a; min-width:150px; }
        .payment-cancel-btn { background:#ffe4e6; color:#9f1239; min-width:96px; }
        .payment-info { display:grid; gap:8px; }
        .info-line { display:flex; justify-content:space-between; gap:8px; border-bottom:1px dashed #dbeafe; padding:7px 0; font-size:14px; }
        .toast { position:fixed; z-index:50; left:12px; right:12px; top:14px; transform:none; width:auto; max-width:none; background:white; color:#0f172a; border:1px solid var(--line); border-top:4px solid var(--blue); border-radius:12px; padding:12px 16px; box-shadow:0 12px 28px rgba(15,23,42,.14); font-weight:700; line-height:1.45; text-align:center; }
        .modal-backdrop { position:fixed; inset:0; background:rgba(15,23,42,.42); z-index:60; display:grid; place-items:center; padding:16px; }
        .modal { background:white; border-radius:18px; padding:16px; max-width:420px; width:100%; box-shadow:0 20px 60px rgba(15,23,42,.25); }
        .modal-title-primary { color:#0f172a; background:var(--blue); border-radius:12px; padding:10px 12px; text-align:center; margin-bottom:10px; }
        .modal-home-row { display:flex; justify-content:center; margin-top:14px; }
        .modal-home-btn { font-weight:400; padding:8px 14px; min-width:0; }
        .payment-back-row { margin:0 0 10px; display:flex; justify-content:flex-start; }
        .compact-setting { display:grid; grid-template-columns: auto 80px auto; gap:8px; align-items:center; margin-bottom:12px; }
        .packing-list { display:grid; gap:12px; }
        .packing-toolbar { display:flex; align-items:center; gap:7px; flex-wrap:nowrap; overflow-x:auto; padding:7px; margin-bottom:12px; background:rgba(255,255,255,.72); border:1px solid rgba(179,235,242,.85); border-radius:18px; scrollbar-width:thin; }
        .packing-toolbar .filter-pill { flex:0 0 auto; padding:9px 11px; white-space:nowrap; }
        .packing-toolbar-icon { flex:0 0 auto; width:38px; height:38px; }
        .packing-products { display:grid; gap:8px; }
        .packing-product-item { position:relative; padding-right:42px !important; }
        .packing-delete-x { position:absolute; top:7px; right:7px; width:28px; height:28px; border-radius:999px; border:0; background:#fee2e2; color:#991b1b; font-size:19px; font-weight:900; line-height:1; cursor:pointer; display:grid; place-items:center; }
        .continue-payment-box { border:1px solid #fde68a; background:#fffbeb; border-radius:18px; padding:12px; }
        .customer-orders-card { padding:14px !important; border-color:rgba(73,190,209,.45); background:linear-gradient(180deg,#ffffff 0%,#f4fdff 100%); }
        .customer-orders-top { width:100%; border:0; background:transparent; padding:0; text-align:left; }
        .customer-orders-summary { margin-top:8px; display:flex; gap:8px; flex-wrap:wrap; }
        .customer-orders-chip { display:inline-flex; align-items:center; justify-content:center; border-radius:999px; padding:6px 10px; font-size:12px; font-weight:900; }
        .customer-orders-chip.waiting { background:#e0e7ff; color:#3730a3; }
        .customer-orders-chip.done { background:#dcfce7; color:#166534; }
        .customer-order-section { margin-top:12px; border-radius:18px; padding:12px; border:1px solid; }
        .customer-order-section.waiting { border-color:#c7d2fe; background:linear-gradient(180deg,#eef2ff,#f8faff); }
        .customer-order-section.done { border-color:#bbf7d0; background:linear-gradient(180deg,#f0fdf4,#fbfffc); }
        .customer-order-section-title { display:flex; justify-content:space-between; align-items:center; gap:10px; margin-bottom:8px; }
        .customer-order-section-title b { font-size:16px; }
        .customer-order-count { border-radius:999px; padding:5px 9px; font-size:12px; font-weight:950; background:white; box-shadow:0 6px 14px rgba(15,23,42,.06); }
        .customer-order-item { border-radius:16px; padding:12px; margin-top:8px; background:white; box-shadow:0 10px 22px rgba(15,23,42,.06); border:1px solid rgba(255,255,255,.75); }
        .customer-order-id { font-size:18px; font-weight:950; margin:0 0 5px; }
        .customer-order-money { font-size:15px; font-weight:900; color:#0f172a; margin:0 0 4px; }
        /* Component UI polish */
        .component-card { position:relative; overflow:hidden; border-radius:18px; background:linear-gradient(180deg,#ffffff 0%,#fbfeff 100%); }
        .component-card::before { content:""; position:absolute; inset:0 0 auto 0; height:4px; background:linear-gradient(90deg,var(--blue),#e0fbff,transparent); pointer-events:none; }
        .section-head { display:flex; align-items:flex-start; justify-content:space-between; gap:12px; margin-bottom:12px; }
        .section-title { margin:0; font-size:18px; font-weight:850; letter-spacing:-.2px; }
        .section-subtitle { margin:4px 0 0; color:var(--muted); font-size:13px; line-height:1.4; }
        .filter-bar { display:flex; gap:8px; flex-wrap:wrap; margin:0 0 14px; padding:7px; background:rgba(255,255,255,.72); border:1px solid rgba(179,235,242,.85); border-radius:20px; box-shadow: inset 0 1px 0 rgba(255,255,255,.9); }
        .filter-pill { border:0; border-radius:15px; padding:10px 13px; background:transparent; color:#475569; font-size:13px; font-weight:850; cursor:pointer; transition:.18s; }
        .filter-pill.active { background:linear-gradient(135deg,#0f172a,#164e63); color:white; box-shadow:0 10px 24px rgba(15,23,42,.16); }
        .product-card { border-radius:26px; border-color:rgba(179,235,242,.9); background:linear-gradient(180deg,#ffffff 0%,#f2fbff 100%); }
        .product-card:hover { transform:translateY(-4px); box-shadow:0 24px 50px rgba(15,23,42,.13); }
        .product-buy-btn { width:100%; margin-top:14px; border-radius:18px; min-height:48px; font-size:16px; }
        .empty-state { text-align:center; color:var(--muted); padding:18px 10px; border:1px dashed var(--line); border-radius:16px; background:#fbfeff; }
        .info-line { display:flex; justify-content:space-between; align-items:center; gap:12px; border-bottom:1px dashed #dbeafe; padding:9px 0; font-size:14px; }
        .info-line span { color:#64748b; }
        .info-value { font-weight:850; text-align:right; min-width:0; overflow-wrap:anywhere; }
        .info-line.highlight { margin-top:4px; padding:12px 10px; border:1px solid var(--line); border-radius:14px; background:#f1fbfd; }
        .info-line.highlight span { color:#0f172a; font-weight:800; }
        .info-line.highlight .info-value { font-size:18px; }
        .payment-alert-header { background:transparent; color:#dc2626; border:3px solid #ef4444; box-shadow:none; padding:14px 16px; }
        .payment-alert-header::after { display:none; }
        .payment-alert-header .between { justify-content:center; }
        .payment-alert-header .title { width:100%; justify-content:center; }
        .payment-header-warning { margin:0; width:100%; color:#dc2626; font-size:21px; font-weight:950; line-height:1.35; text-align:center; text-transform:uppercase; text-shadow:none; }
        .payment-top-actions { display:flex; justify-content:center; align-items:center; gap:10px; flex-wrap:wrap; margin:0 0 14px; padding:10px; border-radius:18px; background:rgba(255,255,255,.92); border:1px solid rgba(179,235,242,.85); box-shadow:0 12px 28px rgba(15,23,42,.08); }
        .payment-top-actions .btn { min-height:46px; }
        @media (max-width:720px) {
          .payment-header-warning { font-size:16px; line-height:1.4; }
          .payment-view { padding-bottom:92px; }
          .payment-top-actions {
            position:fixed;
            z-index:45;
            left:10px;
            right:10px;
            bottom:max(10px, env(safe-area-inset-bottom));
            margin:0;
            padding:9px;
            flex-wrap:nowrap;
            border:1px solid rgba(148,163,184,.45);
            border-radius:18px;
            background:rgba(255,255,255,.96);
            backdrop-filter:blur(14px);
            box-shadow:0 16px 40px rgba(15,23,42,.24);
          }
          .payment-top-actions .btn { flex:1 1 0; min-width:0; min-height:50px; font-size:15px; }
        }
        .qr-wrap { border-radius:18px; background:linear-gradient(180deg,#ffffff 0%,#f7fdff 100%); }

        .admin-tabs { display:grid; grid-template-columns:1fr 1fr; gap:8px; padding:6px; background:rgba(255,255,255,.72); border:1px solid rgba(179,235,242,.85); border-radius:18px; margin-bottom:12px; }
        .admin-tab { border:0; border-radius:14px; padding:10px 12px; background:transparent; color:#475569; font-weight:900; cursor:pointer; }
        .admin-tab.active { background:linear-gradient(135deg,#0f172a,#164e63); color:white; box-shadow:0 12px 26px rgba(15,23,42,.14); }
        .admin-stats-row { display:grid; grid-template-columns:repeat(4, minmax(0, 1fr)) auto; gap:8px; margin-bottom:12px; align-items:stretch; }
        .admin-stat-action { display:flex; align-items:center; justify-content:center; }
        .admin-sync-btn { min-height:38px; padding:8px 10px; border-radius:12px; font-size:12px; white-space:nowrap; }
        .admin-stat { background:rgba(255,255,255,.9); border:1px solid rgba(179,235,242,.8); border-radius:14px; padding:9px 10px; box-shadow:0 8px 18px rgba(15,23,42,.04); min-width:0; }
        .admin-stat-label { margin:0 0 2px; color:var(--muted); font-size:11px; font-weight:850; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
        .admin-stat-value { margin:0; font-size:18px; font-weight:950; }
        .admin-main-grid { display:grid; grid-template-columns:minmax(235px, 300px) 1fr; gap:14px; align-items:start; }
        .admin-compact-setting { display:flex; align-items:center; gap:8px; margin-bottom:10px; }
        .admin-compact-setting .input { max-width:74px; padding:8px 10px; border-radius:12px; text-align:center; }
        .admin-actions { display:flex; justify-content:center; gap:7px; flex-wrap:wrap; margin-top:12px; }
        .icon-btn { width:34px; height:34px; border-radius:12px; border:1px solid rgba(179,235,242,.9); background:#ffffff; display:inline-grid; place-items:center; cursor:pointer; font-size:16px; box-shadow:0 8px 16px rgba(15,23,42,.06); }
        .icon-btn:hover { transform:translateY(-1px); }
        .icon-btn.danger { background:#fee2e2; color:#991b1b; border-color:#fecaca; }
        .icon-btn.success { background:#dcfce7; color:#166534; border-color:#bbf7d0; }
        .icon-btn.warning { background:#fef9c3; color:#854d0e; border-color:#fde68a; }
        .admin-product-toolbar { display:flex; align-items:center; gap:8px; margin-bottom:10px; flex-wrap:wrap; }
        .admin-product-toolbar .search-box { min-width:0; }
        .admin-product-card .product-code { font-size:30px; min-width:82px; }
        .admin-pending-summary-card { padding:14px; }
        .admin-pending-summary { width:100%; border:0; background:linear-gradient(135deg,#eefaff,#ffffff); border:1px solid rgba(179,235,242,.9); border-radius:20px; padding:14px; display:flex; align-items:center; justify-content:space-between; gap:12px; text-align:left; cursor:pointer; box-shadow:0 12px 26px rgba(15,23,42,.06); }
        .admin-pending-summary:hover { transform:translateY(-1px); box-shadow:0 18px 34px rgba(15,23,42,.1); }
        .admin-pending-count { min-width:74px; min-height:58px; border-radius:18px; background:#0f172a; color:white; display:grid; place-items:center; padding:8px; }
        .admin-pending-count b { font-size:24px; line-height:1; }
        .admin-pending-count span { font-size:11px; font-weight:800; opacity:.8; }
        .admin-confirm-toolbar { display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:12px; }
        .admin-confirm-card { border:1px solid rgba(179,235,242,.85); background:#fff; border-radius:18px; padding:12px; box-shadow:0 10px 24px rgba(15,23,42,.05); }
        .admin-confirm-card + .admin-confirm-card { margin-top:10px; }
        .admin-confirm-grid { display:grid; grid-template-columns:1fr auto; gap:12px; align-items:start; }
        .admin-confirm-actions { display:flex; gap:8px; flex-wrap:wrap; justify-content:flex-end; }
        @media (max-width: 850px) { .admin-grid { grid-template-columns: 1fr !important; } .admin-main-grid { grid-template-columns:1fr !important; } .form-grid { grid-template-columns: 1fr !important; } .customer-form-grid { grid-template-columns: repeat(2, minmax(0, 1fr)) !important; } .between { align-items: flex-start; } }
        @media (max-width: 720px) { .admin-confirm-grid { grid-template-columns:1fr; } .admin-confirm-actions { justify-content:flex-start; } .admin-stats-row { grid-template-columns:repeat(4, minmax(0, 1fr)); gap:6px; overflow:visible; } .admin-stat-action { grid-column:1 / -1; justify-content:flex-end; } .admin-sync-btn { min-height:32px; padding:6px 9px; font-size:11px; } .admin-stat { padding:7px 6px; border-radius:12px; } .admin-stat-label { font-size:9.5px; } .admin-stat-value { font-size:15px; } .admin-tabs { position:sticky; top:6px; z-index:5; } .app { padding:10px; } .header { border-radius:20px; } h1 { font-size:20px; } .grid-products { grid-template-columns: repeat(2, minmax(0,1fr)); gap:10px; } .product-code { font-size:28px; min-width:78px; padding:7px 10px; } .payment-layout { grid-template-columns: minmax(0, 1fr); } .qr-wrap { order:-1; } .tabs .btn { flex:1; } .filter-bar, .admin-product-toolbar { max-width:100%; overflow:hidden; } }

        /* ===== UI REFRESH v2 (chỉ đổi giao diện, không đổi chức năng) ===== */
        :root {
          --brand: #0e7490; --brand-600: #0b6079; --brand-50: #ecfbfd; --brand-100: #d4f3f8;
          --ink: #0b1f2a; --muted: #5b7080; --line: #e1edf1; --bg: #f4f9fb;
          --radius-lg: 22px; --radius-md: 16px; --radius-sm: 12px;
          --shadow-sm: 0 1px 2px rgba(11,31,42,.05), 0 4px 12px rgba(11,31,42,.05);
          --shadow-md: 0 2px 4px rgba(11,31,42,.04), 0 12px 32px rgba(11,31,42,.09);
          --ease: cubic-bezier(.2,.7,.2,1);
        }
        html { scroll-behavior:smooth; -webkit-text-size-adjust:100%; }
        body { font-family: "Be Vietnam Pro", Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; color:var(--ink); background:var(--bg); -webkit-font-smoothing:antialiased; line-height:1.5; }
        .app { padding:18px 14px 40px; background:
          radial-gradient(900px 420px at 0% -10%, rgba(34,190,214,.20), transparent 60%),
          radial-gradient(700px 380px at 100% 0%, rgba(14,116,144,.10), transparent 60%),
          linear-gradient(180deg,#f6fbfd 0%,#eef6f9 100%); }
        h1 { font-size:22px; font-weight:800; letter-spacing:-.3px; }
        h2 { font-size:17px; font-weight:750; letter-spacing:-.2px; color:var(--ink); }
        .muted { color:var(--muted); }
        ::selection { background:rgba(14,116,144,.2); }
        :focus-visible { outline:3px solid rgba(14,116,144,.35); outline-offset:2px; }

        /* Header */
        .header { border-radius:var(--radius-lg); padding:20px 20px; margin-bottom:18px;
          background:
            radial-gradient(420px 220px at 100% 0%, rgba(103,232,249,.45), transparent 65%),
            linear-gradient(135deg,#082f3d 0%,#0b5568 60%,#0e7490 100%);
          box-shadow:0 20px 48px rgba(8,47,61,.28); }
        .header::after { width:220px; height:220px; right:-70px; top:-90px; background:rgba(255,255,255,.08); }
        .header h1 { color:#fff; }
        .header .muted { color:rgba(255,255,255,.8); }
        .logo { width:52px; height:52px; border-radius:18px; background:linear-gradient(145deg,#ffffff,#d9f6fb); color:#0b5568; font-weight:900; letter-spacing:-.5px; box-shadow:0 10px 24px rgba(0,0,0,.22); }

        /* Cards */
        .card { background:rgba(255,255,255,.94); border:1px solid var(--line); border-radius:var(--radius-lg); padding:18px; box-shadow:var(--shadow-sm); backdrop-filter:none; }
        .card + .card { margin-top:14px; }
        .component-card::before { height:3px; background:linear-gradient(90deg,#22bed6,#0e7490 60%,transparent); }
        .section-title { font-size:17px; font-weight:750; }
        .section-subtitle { color:var(--muted); }

        /* Buttons */
        .btn { background:linear-gradient(180deg,#139ab8,#0e7490); color:#fff; border-radius:14px; padding:11px 16px; font-weight:700; letter-spacing:.1px; box-shadow:0 6px 16px rgba(14,116,144,.28), inset 0 1px 0 rgba(255,255,255,.22); transition:transform .18s var(--ease), box-shadow .18s var(--ease), filter .18s; }
        .btn:hover { transform:translateY(-1px); filter:brightness(1.05); box-shadow:0 10px 22px rgba(14,116,144,.34), inset 0 1px 0 rgba(255,255,255,.22); }
        .btn:active { transform:translateY(0) scale(.98); }
        .btn:disabled { opacity:.5; cursor:not-allowed; transform:none; filter:none; box-shadow:none; }
        .btn.secondary { background:#fff; color:var(--brand-600); border:1px solid var(--line); box-shadow:var(--shadow-sm); }
        .btn.secondary:hover { background:var(--brand-50); border-color:var(--brand-100); }
        .btn.danger { background:#fff1f2; color:#be123c; border:1px solid #fecdd3; box-shadow:none; }
        .btn.success { background:#ecfdf5; color:#047857; border:1px solid #a7f3d0; box-shadow:none; }
        .btn.small { padding:7px 11px; border-radius:11px; font-size:13px; }
        .pagination .btn.active-page { background:var(--ink); color:#fff; box-shadow:none; }
        .payment-confirm-btn { background:linear-gradient(180deg,#16a34a,#15803d); color:#fff; box-shadow:0 8px 18px rgba(21,128,61,.3); }
        .payment-cancel-btn { background:#fff1f2; color:#be123c; border:1px solid #fecdd3; box-shadow:none; }
        .icon-btn { border-radius:11px; border:1px solid var(--line); box-shadow:var(--shadow-sm); transition:transform .18s var(--ease), background .18s; }
        .icon-btn:hover { background:var(--brand-50); }

        /* Inputs */
        .input, select.input, textarea.input { border:1.5px solid var(--line); background:#fff; border-radius:14px; padding:12px 14px; color:var(--ink); box-shadow:none; transition:border-color .18s, box-shadow .18s; }
        .input::placeholder { color:#93a5b1; }
        .input:hover { border-color:#c5dbe2; }
        .input:focus { border-color:var(--brand); box-shadow:0 0 0 4px rgba(14,116,144,.14); }
        .input:disabled { background:#f1f6f8; color:#94a3b0; }
        .search-box svg { color:#7d93a1; left:14px; }
        .input.search-input { padding-left:42px; }

        /* Bố cục gọn: thẻ sản phẩm, tóm tắt form, nút sao chép */
        /* ===== Trang admin ===== */
        .admin-mode .header-photo { margin-bottom:14px; }

        /* Thống kê thu gọn: 1 hàng nhỏ + nút đồng bộ dạng icon */
        .admin-mode .admin-stats-row { grid-template-columns:repeat(4, minmax(0,1fr)) 36px; gap:6px; margin-bottom:10px; align-items:stretch; }
        .admin-mode .admin-stat { padding:6px 6px 6px 10px; border-radius:12px; box-shadow:none; border:1px solid var(--line); display:flex; flex-direction:column-reverse; justify-content:center; gap:1px; }
        .admin-mode .admin-stat::before { width:3px; }
        .admin-mode .admin-stats-row .admin-stat-label { font-size:9.5px; font-weight:600; min-height:0; margin:0; line-height:1.15; }
        .admin-mode .admin-stat-value { font-size:17px; line-height:1.1; }
        .admin-mode .admin-stat-action { grid-column:auto !important; justify-content:center; }
        .admin-mode .admin-sync-btn { width:36px; min-width:36px; height:100%; min-height:36px; padding:0; border-radius:12px; font-size:0; position:relative; }
        .admin-mode .admin-sync-btn::before { content:"⟳"; font-size:19px; font-weight:700; line-height:1; color:var(--brand-600); }
        .admin-mode .admin-sync-btn:hover::before { color:var(--brand); }
        .admin-mode .header .btn.secondary { background:rgba(255,255,255,.14); color:#fff; border:1px solid rgba(255,255,255,.3); box-shadow:none; backdrop-filter:blur(6px); }
        .admin-mode .header .btn.secondary:hover { background:rgba(255,255,255,.24); }

        .admin-mode .admin-tabs { position:sticky; top:8px; z-index:20; padding:5px; gap:5px; border-radius:18px; box-shadow:var(--shadow-md); background:rgba(255,255,255,.92); backdrop-filter:blur(10px); }
        .admin-mode .admin-tab { padding:11px 12px; font-size:14px; border-radius:13px; }

        .admin-stats-row { gap:10px; }
        .admin-stat { position:relative; overflow:hidden; padding:12px 12px 10px; border-radius:16px; background:#fff; }
        .admin-stat::before { content:""; position:absolute; left:0; top:0; bottom:0; width:4px; background:var(--accent, var(--brand)); }
        .admin-stat:nth-child(1) { --accent:#475569; }
        .admin-stat:nth-child(2) { --accent:#16a34a; }
        .admin-stat:nth-child(3) { --accent:#f59e0b; }
        .admin-stat:nth-child(4) { --accent:#0e7490; }
        .admin-stat-label { font-size:11px; letter-spacing:0; color:var(--muted); margin-bottom:4px; font-weight:700; }
        .admin-compact-setting, .compact-setting, .admin-compact-setting label, .compact-setting label, .admin-compact-setting span, .compact-setting span { white-space:nowrap; }
        .admin-mode .header .btn.secondary { white-space:nowrap; padding:8px 12px; font-size:13px; flex:0 0 auto; }
        .admin-stats-row .admin-stat-label { white-space:normal; overflow:visible; text-overflow:clip; font-size:10.5px; line-height:1.2; min-height:2.4em; }
        .admin-mode .header .between { flex-wrap:nowrap; align-items:center; }
        .admin-stat-value { font-size:24px; line-height:1; letter-spacing:-.5px; color:var(--ink); }
        .admin-sync-btn { background:#fff; color:var(--brand-600); border:1px solid var(--line); box-shadow:var(--shadow-sm); font-weight:700; }
        .admin-sync-btn:hover { background:var(--brand-50); }

        .admin-mode .card h2 { font-size:17px; font-weight:800; letter-spacing:-.2px; }
        .admin-compact-setting, .compact-setting { padding:8px 12px; background:var(--brand-50); border:1px solid var(--brand-100); border-radius:14px; width:max-content; max-width:100%; }
        .admin-mode form .input { background:#fbfdfe; }
        .admin-mode .card .btn:not(.small):not(.secondary):not(.danger):not(.success) { min-height:46px; }
        .admin-pending-summary-card { padding:12px; background:linear-gradient(180deg,#fffaf0,#fff); border-color:#fde7b0; }
        .admin-pending-summary { background:#fff; border:1px solid #fde7b0; }
        .admin-pending-count { background:linear-gradient(135deg,#f59e0b,#d97706); box-shadow:0 8px 18px rgba(217,119,6,.3); }
        .admin-mode .empty-state { padding:22px 12px; }

        .packing-list > .card, .admin-confirm-card { position:relative; border-left-width:4px; border-radius:18px; box-shadow:var(--shadow-sm) !important; }
        .packing-list > .card:has(> .status.waiting) { border-left-color:#6366f1 !important; }
        .packing-list > .card:has(> .status.available) { border-left-color:#16a34a !important; }
        .admin-confirm-card { border-left-color:#f59e0b; }
        .packing-list > .card p[style*="font-size: 17px"] { font-weight:750 !important; letter-spacing:-.2px; }
        .packing-list > .card p[style*="font-size: 15px"] { font-weight:700 !important; color:var(--brand-600); }
        .packing-list > .card > div > p:nth-child(3) { font-weight:600 !important; letter-spacing:.3px; font-variant-numeric:tabular-nums; }
        .packing-list > .card .muted b, .admin-confirm-card b { color:var(--ink); }
        .packing-toolbar .filter-pill { font-weight:700; }
        .grid-products > .card + .card, .packing-list > .card + .card, .payment-view > .card + .card { margin-top:0; }
        .packing-toolbar { flex-wrap:nowrap !important; gap:5px !important; padding:6px !important; }
        .packing-toolbar .filter-pill { padding:8px 8px !important; font-size:12.5px; }
        .packing-toolbar-icon { width:34px !important; height:34px !important; }
        .packing-toolbar-icon:first-of-type { margin-left:auto; }
        .pk-progress { padding:12px 14px !important; border-radius:18px; }
        .pk-progress-top { display:flex; justify-content:space-between; align-items:baseline; gap:8px; font-size:14px; }
        .pk-progress-top span { color:var(--muted); font-size:13px; }
        .pk-progress-top span b { color:#15803d; font-size:18px; }
        .pk-bar { height:10px; background:#e8f1f4; border-radius:999px; overflow:hidden; margin:8px 0 6px; }
        .pk-bar i { display:block; height:100%; background:linear-gradient(90deg,#4ade80,#16a34a); border-radius:999px; transition:width .4s var(--ease); }
        .pk-progress-note { margin:0; font-size:12.5px; color:var(--muted); }
        .packing-list > .pk-card { padding:14px !important; border-left-width:5px !important; border-left-color:#6366f1 !important; border-radius:20px; display:grid; gap:11px; }
        .packing-list > .pk-card.packed { border-left-color:#16a34a !important; background:#f7fdf9; }
        .packing-list > .pk-card.packed .pk-ship, .packing-list > .pk-card.packed .pk-chip { opacity:.8; }
        .pk-head { display:flex; justify-content:space-between; align-items:center; gap:8px; }
        .pk-head > .status { flex:none; }
        .pk-ig { display:flex; align-items:center; gap:10px; min-width:0; flex:1 1 auto; }
        .pk-avatar { flex:0 0 38px; height:38px; border-radius:50%; background:linear-gradient(135deg,#22bed6,#0e7490); color:#fff; display:grid; place-items:center; font-weight:800; font-size:17px; }
        .pk-ig-name { display:block; font-size:16px; font-weight:800; white-space:normal; overflow-wrap:anywhere; word-break:break-word; line-height:1.25; max-width:none; }
        .pk-count { display:block; font-size:12px; color:var(--muted); }
        .pk-ship { background:#f6fafb; border:1px solid var(--line); border-radius:14px; padding:10px 12px; display:grid; gap:4px; }
        .pk-ship p { margin:0; }
        .pk-name { font-size:16px; font-weight:700; }
        .pk-phone { font-size:15px; font-weight:700; color:var(--brand-600); text-decoration:none; font-variant-numeric:tabular-nums; }
        .pk-addr { font-size:13.5px; color:var(--muted); line-height:1.45; }
        .pk-copy { margin-top:4px; border:1px dashed var(--brand-100); background:#fff; color:var(--brand-600); border-radius:10px; padding:8px 10px; font-weight:700; font-size:13px; cursor:pointer; }
        .pk-copy:hover { background:var(--brand-50); }
        .pk-items { display:flex; flex-wrap:wrap; gap:6px; }
        .pk-name-row { display:flex; align-items:center; gap:8px; }
        .pk-copy-icon { flex:0 0 auto; width:30px; height:30px; border-radius:9px; border:1px solid var(--brand-100); background:#fff; color:var(--brand-600); font-size:15px; font-weight:800; cursor:pointer; display:grid; place-items:center; }
        .pk-copy-icon:hover { background:var(--brand-50); }
        .pk-items-wrap { display:grid; gap:6px; }
        .pk-items-title { margin:0; font-size:11.5px; font-weight:700; letter-spacing:.6px; text-transform:uppercase; color:var(--muted); }
        .pk-chip { display:inline-flex; flex-direction:column; align-items:center; min-width:72px; background:linear-gradient(180deg,#f0fbfd,#d8f3f8); border:1.5px solid var(--brand-100); border-radius:14px; padding:6px 12px; line-height:1.15; }
        .pk-chip b { font-size:24px; font-weight:900; color:var(--brand-600); letter-spacing:-.5px; }
        .pk-chip small { font-size:11.5px; color:var(--muted); font-weight:600; }
        .pk-total { display:flex; justify-content:space-between; align-items:center; gap:8px; padding-top:9px; border-top:1px dashed var(--line); font-size:13px; color:var(--muted); }
        .pk-total b { font-size:19px; color:var(--ink); font-variant-numeric:tabular-nums; }
        .pk-action { width:100%; min-height:46px; font-size:15px; border-radius:14px; }
        .shop-card { padding:12px 12px 12px !important; gap:8px !important; border-radius:22px; }
        .shop-card::before { height:5px; }
        .sc-head { display:flex; align-items:center; justify-content:space-between; gap:6px; padding-top:2px; }
        .sc-label { font-size:11px; font-weight:800; letter-spacing:1px; color:var(--muted); background:#eef3f5; border-radius:8px; padding:3px 7px; }
        .sc-head .status { font-size:11px; padding:4px 8px; min-width:0; white-space:normal; text-align:center; line-height:1.2; }
        .shop-card .product-code { font-size:40px; font-weight:900; padding:10px 8px; border-radius:16px; width:100%; letter-spacing:-1px; }
        .sc-price { font-size:19px; font-weight:800; color:var(--ink); text-align:center; font-variant-numeric:tabular-nums; margin-top:2px; }
        .shop-card .product-buy-btn { margin-top:2px; min-height:44px; font-size:14.5px; font-weight:800; border-radius:14px; }
        .shop-card.sc-available .product-code { background:linear-gradient(180deg,#f0fdf4,#d9f7e4); border-color:#a7e9bf; color:#15803d; }
        .shop-card.sc-available::before { background:linear-gradient(90deg,#4ade80,#16a34a); }
        .shop-card.sc-reserved::before, .shop-card.sc-customer_payment::before, .shop-card.sc-pending_payment::before { background:linear-gradient(90deg,#fbbf24,#f59e0b); }
        .shop-card.sc-reserved .product-code, .shop-card.sc-customer_payment .product-code, .shop-card.sc-pending_payment .product-code { background:linear-gradient(180deg,#fffbeb,#fef3c7); border-color:#fde68a; color:#b45309; }
        .shop-card.sc-waiting_confirm::before { background:linear-gradient(90deg,#818cf8,#6366f1); }
        .shop-card.sc-waiting_confirm .product-code { background:linear-gradient(180deg,#eef2ff,#e0e7ff); border-color:#c7d2fe; color:#4338ca; }
        .shop-card.sc-sold::before { background:#cbd5e1; }
        .shop-card.sc-sold .sc-price { color:#8aa0ac; text-decoration:line-through; }
        .product-holder { margin:8px 0 0; padding:7px 10px; background:#fffbeb; border:1px solid #fde68a; border-radius:10px; font-size:12.5px; line-height:1.4; color:#92400e; word-break:break-word; }
        .shop-tabs { display:grid; grid-template-columns:1fr 1fr; gap:6px; padding:5px; background:#e8f1f4; border-radius:18px; margin-bottom:-6px; }
        .shop-tab { border:0; background:transparent; border-radius:14px; padding:9px 8px; display:flex; flex-direction:column; align-items:center; gap:2px; color:var(--muted); cursor:pointer; transition:background .2s, color .2s, box-shadow .2s; min-width:0; }
        .shop-tab span { font-size:14px; font-weight:800; white-space:nowrap; }
        .shop-tab small { font-size:11px; font-weight:600; opacity:.85; max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
        .shop-tab.active { background:#fff; color:var(--brand-600); box-shadow:0 2px 10px rgba(14,116,144,.18); }
        .shop-tab-panel { animation:fade-in .2s ease; }
        .customer-orders-card.shop-tab-panel .customer-orders-summary { display:none; }
        .cancel-modal { max-width:380px; padding:26px 22px 20px; text-align:center; border-radius:26px; background:linear-gradient(180deg,#fff1f2 0,#fff 110px); animation:thanks-pop .35s var(--ease) both; }
        .cancel-icon { width:68px; height:68px; margin:0 auto 12px; border-radius:50%; background:#ffe4e6; color:#e11d48; display:grid; place-items:center; font-size:38px; font-weight:800; box-shadow:0 0 0 8px rgba(225,29,72,.09); }
        .cancel-title { margin:0 0 4px; font-size:22px; font-weight:800; letter-spacing:-.3px; color:var(--ink); }
        .cancel-sub { margin:0 0 12px; color:var(--muted); font-size:14px; }
        .cancel-order { display:flex; gap:10px; margin:0 0 12px; }
        .cancel-order > div { flex:1; background:#fff; border:1px solid #fecdd3; border-radius:14px; padding:9px 8px; }
        .cancel-order span { display:block; font-size:11px; color:var(--muted); font-weight:600; text-transform:uppercase; letter-spacing:.6px; }
        .cancel-order b { font-size:19px; color:#be123c; font-variant-numeric:tabular-nums; }
        .cancel-note { margin:0 0 16px; font-size:13px; color:var(--muted); line-height:1.5; }
        .cancel-actions { display:grid; gap:10px; }
        .cancel-actions .btn { width:100%; min-height:48px; font-size:15px; border-radius:14px; }
        .cancel-keep-btn { background:linear-gradient(135deg,#0e7490,#0891b2); color:#fff; border:0; }
        .cancel-confirm-btn { background:#fff; color:#be123c; border:1.5px solid #fecdd3; }
        .cancel-confirm-btn:hover { background:#fff1f2; }
        .qr-save-btn { width:100%; max-width:320px; margin:6px auto 4px; display:flex; justify-content:center; align-items:center; gap:6px; }
        .holder-box { background:#fffbeb; border:1px solid #fde68a; border-left:4px solid #f59e0b; border-radius:12px; padding:9px 11px; font-size:13px; line-height:1.45; word-break:break-word; }
        .holder-box p { margin:0; }
        .holder-title { font-weight:800; color:#92400e; margin-bottom:3px !important; }
        .holder-count { font-variant-numeric:tabular-nums; color:#b45309; margin-top:3px !important; }
        .holder-count b { font-size:16px; }
        .holder-count.expired { color:#b91c1c; font-weight:700; }
        .holder-meta { color:var(--muted); font-size:12px; margin-top:3px !important; }
        .admin-mode .grid-products { align-items:stretch; }
        .admin-product-card { justify-content:flex-start; gap:10px; height:100%; }
        .admin-product-card .product-price-status { flex-direction:column; justify-content:center; gap:5px; }
        .admin-product-card .admin-actions { margin-top:auto; }
        .admin-filter-pills { display:flex; gap:6px; margin:0 0 10px; padding:5px; background:#f1f7f9; border-radius:14px; }
        .admin-filter-pills .filter-pill { flex:1; padding:9px 10px; font-size:13px; white-space:nowrap; text-align:center; }
        .admin-mode .section-head .btn, .admin-mode .between > .btn { white-space:nowrap; flex:0 0 auto; }
        .admin-confirm-card h3, .admin-confirm-card h4 { margin:0 0 6px; font-size:18px; font-weight:800; }
        .packing-toolbar { flex-wrap:wrap; overflow:visible; gap:6px; }
        .packing-toolbar .filter-pill { padding:9px 11px; }

        /* Trang chủ khách: hero, tìm kiếm, hướng dẫn, thẻ sản phẩm */
        .hero-chips { display:flex; flex-wrap:wrap; gap:6px; margin-top:8px; position:relative; z-index:1; }
        .hero-chips span { display:inline-flex; align-items:center; gap:4px; padding:5px 10px; border-radius:999px; font-size:12px; font-weight:600; color:#fff; background:rgba(255,255,255,.16); border:1px solid rgba(255,255,255,.26); backdrop-filter:blur(6px); white-space:nowrap; }
        .header .title { position:relative; z-index:1; }
        .header-photo { min-height:124px; display:flex; flex-direction:column; justify-content:center; background:#0b3b4a; }
        .header-photo::after { display:none; }
        .header-photo > .between { position:relative; z-index:2; }
        .header-slides { position:absolute; inset:0; z-index:0; }
        .header-slide { position:absolute; inset:0; background-size:cover; background-repeat:no-repeat; opacity:0; transform:scale(1.06); transition:opacity 1.2s ease, transform 6s ease-out; }
        .header-slide.active { opacity:1; transform:scale(1); }
        .header-slides-shade { position:absolute; inset:0; background:linear-gradient(90deg, rgba(6,32,42,.82) 0%, rgba(6,32,42,.55) 55%, rgba(6,32,42,.18) 100%); }
        .header-photo h1 { text-shadow:0 2px 12px rgba(0,0,0,.45); }
        .header-photo .shop-title { font-size:17px; line-height:1.2; font-weight:800; letter-spacing:-.2px; }
        .header-photo .logo { width:44px; height:44px; border-radius:15px; font-size:15px; }
        .header-photo .title { gap:10px; }
        .header-slides-shade { background:linear-gradient(90deg, rgba(6,32,42,.78) 0%, rgba(6,32,42,.4) 32%, rgba(6,32,42,0) 62%); }
        @media (prefers-reduced-motion: reduce) { .header-slide { transition:opacity 1.2s ease; transform:none; } }
        .header { padding-top:16px; padding-bottom:16px; }
        .shop-view .section-head { margin-bottom:6px; }
        .shop-search-card { background:linear-gradient(180deg,#ffffff 0%,#f3fbfd 100%); border-color:var(--brand-100); box-shadow:var(--shadow-md); }
        .shop-search-card .search-input { min-height:54px; font-size:17px; font-weight:600; letter-spacing:.2px; border-radius:16px; border-width:2px; border-color:var(--brand-100); }
        .shop-search-card .search-box svg { width:20px; height:20px; color:var(--brand); }
        .shop-steps { list-style:none; margin:4px 0 0; padding:0; display:grid; gap:10px; }
        .shop-steps li { display:flex; align-items:flex-start; gap:12px; padding:12px 14px; background:#fff; border:1px solid var(--line); border-radius:16px; }
        .shop-steps li > span { flex:0 0 30px; height:30px; border-radius:10px; display:grid; place-items:center; font-weight:800; font-size:14px; color:#fff; background:linear-gradient(180deg,#139ab8,#0e7490); box-shadow:0 4px 10px rgba(14,116,144,.28); }
        .shop-steps li.clickable { padding:0; }
        .shop-step-btn { width:100%; display:flex; align-items:center; gap:12px; padding:12px 14px; border:0; background:transparent; text-align:left; cursor:pointer; border-radius:16px; color:inherit; transition:background .18s, transform .18s var(--ease); }
        .shop-step-btn > span { flex:0 0 30px; height:30px; border-radius:10px; display:grid; place-items:center; font-weight:800; font-size:14px; color:#fff; background:linear-gradient(180deg,#139ab8,#0e7490); box-shadow:0 4px 10px rgba(14,116,144,.28); }
        .shop-step-btn > div { flex:1; min-width:0; }
        .shop-step-btn > i { font-style:normal; font-size:26px; line-height:1; color:var(--brand); font-weight:300; transition:transform .18s var(--ease); }
        .shop-step-btn:hover { background:var(--brand-50); }
        .shop-step-btn:hover > i { transform:translateX(3px); }
        .shop-step-btn:active { transform:scale(.985); }
        .shop-steps li.clickable { border-color:var(--brand-100); }
        .shop-steps b { font-size:14px; color:var(--ink); }
        .shop-steps p { margin:2px 0 0; font-size:12.5px; color:var(--muted); line-height:1.45; }
        .shop-empty { padding:22px 14px; }
        .shop-empty-icon { font-size:30px; margin-bottom:6px; }
        .shop-empty b { display:block; color:var(--ink); }
        .product-price-status b { color:var(--ink); font-weight:800; }
        .product-card:has(.status.sold) { background:#f6f8f9; }
        .product-card:has(.status.sold) .product-code { color:#8aa0ac; background:#eef2f4; border-color:#e1e8ec; }
        .customer-orders-card .customer-orders-top b { font-size:16px !important; font-weight:750; }
        .customer-orders-chip { font-weight:700; }
        .shop-view .card { box-shadow:var(--shadow-sm); }
        .shop-view .shop-search-card { box-shadow:var(--shadow-md); }
        .shop-view .grid-products { grid-template-columns:repeat(auto-fit, minmax(150px, 1fr)); }
        .shop-view .product-card { max-width:none; }
        @media (min-width:721px) { .shop-view .grid-products { grid-template-columns:repeat(auto-fill, minmax(190px, 260px)); justify-content:start; } }

        /* Popup cảm ơn sau khi báo đã thanh toán */
        .thanks-modal { position:relative; overflow:hidden; max-width:400px; padding:28px 22px 22px; text-align:center; border-radius:26px; background:linear-gradient(180deg,#f0fbfd 0,#fff 120px); }
        .thanks-check { width:76px; height:76px; margin:0 auto 12px; border-radius:50%; background:#dcfce7; display:grid; place-items:center; box-shadow:0 0 0 8px rgba(22,163,74,.10); animation:thanks-pop .5s var(--ease) both; }
        .thanks-check svg { width:48px; height:48px; fill:none; stroke:#16a34a; stroke-width:3.5; stroke-linecap:round; stroke-linejoin:round; }
        .thanks-check-circle { stroke-dasharray:151; stroke-dashoffset:151; stroke-width:2.5; animation:thanks-draw .6s .1s ease forwards; }
        .thanks-check-mark { stroke-dasharray:40; stroke-dashoffset:40; animation:thanks-draw .4s .55s ease forwards; }
        .thanks-title { margin:4px 0 4px; font-size:22px; font-weight:800; letter-spacing:-.3px; color:var(--ink); }
        .thanks-sub { margin:0 0 14px; color:var(--muted); font-size:14px; }
        .thanks-order { display:flex; justify-content:center; gap:10px; margin:0 0 14px; }
        .thanks-order > div { flex:1; background:var(--brand-50); border:1px solid var(--brand-100); border-radius:14px; padding:9px 8px; }
        .thanks-order span { display:block; font-size:11px; color:var(--muted); font-weight:600; text-transform:uppercase; letter-spacing:.6px; }
        .thanks-order b { font-size:18px; color:var(--brand-600); font-variant-numeric:tabular-nums; }
        .thanks-steps { list-style:none; margin:0 0 12px; padding:12px 14px; text-align:left; background:#fff; border:1px solid var(--line); border-radius:16px; display:grid; gap:10px; }
        .thanks-steps li { display:flex; align-items:center; gap:10px; font-size:14px; font-weight:600; color:#8aa0ac; }
        .thanks-steps li span { flex:0 0 24px; height:24px; border-radius:50%; display:grid; place-items:center; font-size:12px; font-weight:800; background:#eef3f5; color:#8aa0ac; }
        .thanks-steps li.done { color:#15803d; }
        .thanks-steps li.done span { background:#16a34a; color:#fff; }
        .thanks-steps li.now { color:var(--ink); }
        .thanks-steps li.now span { background:var(--brand); color:#fff; animation:thanks-pulse 1.6s ease-in-out infinite; }
        .thanks-note { margin:0 0 14px; font-size:12.5px; color:var(--muted); line-height:1.5; }
        .thanks-btn { width:100%; min-height:48px; font-size:15px; border-radius:14px; }
        .thanks-confetti { position:absolute; inset:0 0 auto 0; height:120px; pointer-events:none; overflow:hidden; }
        .thanks-confetti i { position:absolute; top:-12px; left:calc(var(--i) * 7.2% + 2%); width:7px; height:12px; border-radius:2px; background:hsl(calc(var(--i) * 47), 80%, 60%); opacity:0; animation:thanks-fall 1.6s calc(var(--i) * 70ms) ease-out forwards; }
        @keyframes thanks-pop { 0% { transform:scale(.4); opacity:0; } 70% { transform:scale(1.08); } 100% { transform:scale(1); opacity:1; } }
        @keyframes thanks-draw { to { stroke-dashoffset:0; } }
        @keyframes thanks-pulse { 0%,100% { box-shadow:0 0 0 0 rgba(14,116,144,.45); } 50% { box-shadow:0 0 0 7px rgba(14,116,144,0); } }
        @keyframes thanks-fall { 0% { transform:translateY(0) rotate(0); opacity:1; } 100% { transform:translateY(120px) rotate(300deg); opacity:0; } }

        .product-label { display:none; }
        .grid-products { grid-template-columns:repeat(auto-fill, minmax(150px, 1fr)); gap:12px; }
        .product-card { min-height:0; padding:14px 12px 12px; gap:10px; }
        .product-main { gap:6px; }
        .product-code { font-size:30px; min-width:0; width:100%; margin:0; padding:8px 10px; border-radius:14px; }
        .product-price-status { justify-content:space-between; gap:6px; }
        .product-price-status b { font-size:14px; }
        .product-buy-btn { margin-top:0; min-height:40px; font-size:14px; border-radius:12px; }
        .buyer-summary { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; margin:2px 0 0; color:var(--brand-600); font-weight:500; }
        .info-value-wrap { display:flex; align-items:center; justify-content:flex-end; gap:8px; min-width:0; flex-wrap:wrap; }
        .copy-btn { border:1px solid var(--brand-100); background:var(--brand-50); color:var(--brand-600); border-radius:999px; padding:4px 10px; font-size:12px; font-weight:700; cursor:pointer; white-space:nowrap; transition:background .18s, color .18s; }
        .copy-btn:hover { background:var(--brand-100); }
        .copy-btn.copied { background:#dcfce7; color:#15803d; border-color:#bbf7d0; }
        @media (max-width:720px) { .grid-products { grid-template-columns:repeat(2, minmax(0,1fr)); gap:10px; } .product-code { font-size:26px; } }
        .input.input-invalid { border-color:#e11d48; background:#fff5f6; box-shadow:0 0 0 4px rgba(225,29,72,.14); animation:shake .4s; }
        .flash-attention { animation:flash-ring 1.8s ease-out; }
        @keyframes shake { 0%,100% { transform:translateX(0); } 25% { transform:translateX(-5px); } 75% { transform:translateX(5px); } }
        @keyframes flash-ring { 0% { box-shadow:0 0 0 0 rgba(225,29,72,.45); } 40% { box-shadow:0 0 0 8px rgba(225,29,72,.18); } 100% { box-shadow:var(--shadow-sm); } }
        .field-error { color:#e11d48; font-weight:500; }

        /* Product grid */
        .grid-products { grid-template-columns:repeat(auto-fill, minmax(170px, 1fr)); gap:16px; }
        .product-card { border-radius:20px; border:1px solid var(--line); background:#fff; box-shadow:var(--shadow-sm); padding:16px 14px 14px; transition:transform .25s var(--ease), box-shadow .25s var(--ease), border-color .25s; }
        .product-card::before { height:4px; background:linear-gradient(90deg,#22bed6,#0e7490); }
        .product-card:hover { transform:translateY(-4px); box-shadow:var(--shadow-md); border-color:var(--brand-100); }
        .product-label { color:var(--muted); font-weight:500; text-transform:uppercase; letter-spacing:.8px; font-size:10.5px; }
        .product-code { font-size:34px; font-weight:800; letter-spacing:-.5px; border-radius:18px; color:var(--brand-600); background:linear-gradient(180deg,var(--brand-50),#d8f3f8); border:1px solid var(--brand-100); box-shadow:none; }
        .product-buy-btn { border-radius:14px; min-height:46px; font-size:15px; margin-top:12px; }

        /* Status chips */
        .status { padding:5px 10px; font-size:11.5px; font-weight:700; letter-spacing:.2px; }
        .status.available { background:#dcfce7; color:#15803d; }
        .status.reserved { background:#fef3c7; color:#92400e; }
        .status.waiting { background:#e0e7ff; color:#4338ca; }
        .status.sold { background:#eceff3; color:#5b6776; }
        .status.danger { background:#ffe4e6; color:#be123c; }

        /* Filters / tabs */
        .filter-bar, .packing-toolbar, .admin-tabs { background:#fff; border:1px solid var(--line); border-radius:16px; box-shadow:var(--shadow-sm); }
        .filter-pill, .admin-tab { color:var(--muted); font-weight:700; border-radius:12px; transition:background .18s, color .18s; }
        .filter-pill:hover, .admin-tab:hover { background:var(--brand-50); color:var(--brand-600); }
        .filter-pill.active, .admin-tab.active { background:linear-gradient(135deg,#0b5568,#0e7490); color:#fff; box-shadow:0 8px 18px rgba(14,116,144,.28); }

        /* Payment */
        .qr-wrap { background:#fff; border:1px solid var(--line); border-radius:var(--radius-lg); box-shadow:var(--shadow-md); }
        .qr-timer { font-weight:800; color:var(--brand-600); font-variant-numeric:tabular-nums; }
        .qr-note { color:var(--muted); font-weight:500; }
        .shipping-note { color:var(--brand-600); font-weight:700; }
        .info-line { border-bottom:1px dashed var(--line); }
        .info-line span { color:var(--muted); }
        .info-value { font-weight:700; }
        .info-line.highlight { background:var(--brand-50); border:1px solid var(--brand-100); border-radius:14px; }
        .payment-alert-header { border:2px solid #fb7185; background:#fff5f6; border-radius:var(--radius-lg); }
        .payment-alert-header .payment-header-warning, .payment-header-warning { color:#be123c; font-weight:800; }
        .payment-top-actions { background:#fff; border:1px solid var(--line); box-shadow:var(--shadow-md); }
        .continue-payment-box { background:#fffbeb; border:1px solid #fde68a; border-radius:16px; }

        /* Customer orders */
        .customer-orders-card { background:#fff; border-color:var(--line); }
        .customer-orders-chip.waiting { background:#e0e7ff; color:#4338ca; }
        .customer-orders-chip.done { background:#dcfce7; color:#15803d; }
        .customer-order-section { border-radius:16px; }
        .customer-order-item { border-radius:14px; border:1px solid var(--line); box-shadow:var(--shadow-sm); }
        .customer-order-id { font-weight:800; }

        /* Admin */
        .admin-stat { border:1px solid var(--line); border-radius:14px; background:#fff; box-shadow:var(--shadow-sm); }
        .admin-stat-value { font-weight:800; font-variant-numeric:tabular-nums; }
        .admin-pending-summary { background:linear-gradient(135deg,#ecfbfd,#fff); border:1px solid var(--brand-100); border-radius:18px; }
        .admin-pending-count { background:linear-gradient(135deg,#0b5568,#0e7490); border-radius:16px; }
        .admin-confirm-card { border:1px solid var(--line); border-radius:16px; box-shadow:var(--shadow-sm); }
        .packing-delete-x { background:#ffe4e6; color:#be123c; transition:background .18s; }
        .packing-delete-x:hover { background:#fecdd3; }

        /* Toast / Modal */
        .toast { border:1px solid var(--line); border-top:4px solid var(--brand); border-radius:14px; box-shadow:var(--shadow-md); font-weight:600; animation:toast-in .3s var(--ease); }
        @media (min-width:721px) { .toast { left:50%; right:auto; transform:translateX(-50%); width:max-content; max-width:min(560px, 92vw); } }
        .modal-backdrop { background:rgba(8,31,42,.5); backdrop-filter:blur(4px); animation:fade-in .2s ease; }
        .modal { border-radius:20px; padding:20px; box-shadow:0 24px 70px rgba(8,31,42,.35); animation:pop-in .28s var(--ease); }
        .modal-title-primary { background:linear-gradient(135deg,#0b5568,#0e7490); color:#fff; border-radius:14px; }
        .danger-modal { max-width:380px; padding:26px 22px 20px; text-align:center; border-radius:24px; }
        .dm-icon { width:68px; height:68px; margin:0 auto 14px; border-radius:50%; display:grid; place-items:center; color:#dc2626; background:radial-gradient(circle at 30% 25%,#fff1f1,#fecaca); box-shadow:0 0 0 8px #fef2f2, 0 10px 24px -8px rgba(220,38,38,.5); }
        .dm-title { margin:0 0 12px; font-size:21px; font-weight:800; color:#0f172a; }
        .dm-count { display:flex; flex-direction:column; align-items:center; gap:2px; margin-bottom:10px; }
        .dm-count b { font-size:44px; line-height:1; font-weight:900; color:#dc2626; }
        .dm-count span { font-size:13px; color:#64748b; font-weight:600; }
        .dm-chips { display:flex; flex-wrap:wrap; justify-content:center; gap:6px; margin-bottom:14px; }
        .dm-chip { padding:5px 10px; border-radius:999px; font-size:12px; font-weight:700; }
        .dm-chip.ok { background:#dcfce7; color:#166534; }
        .dm-chip.sold { background:#e2e8f0; color:#334155; }
        .dm-chip.hold { background:#fef3c7; color:#92400e; }
        .dm-warn { display:flex; gap:10px; align-items:flex-start; text-align:left; padding:11px 13px; border-radius:14px; background:#fff7ed; border:1px solid #fed7aa; color:#9a3412; margin-bottom:18px; }
        .dm-warn p { margin:0; font-size:13px; line-height:1.45; }
        .dm-actions { display:grid; grid-template-columns:1fr 1fr; gap:10px; }
        .dm-actions .btn { min-height:46px; justify-content:center; font-weight:800; border-radius:14px; }
        .dm-confirm { background:linear-gradient(135deg,#ef4444,#b91c1c); color:#fff; border:0; box-shadow:0 10px 22px -8px rgba(220,38,38,.65); }
        .empty-state { background:#fff; border:1.5px dashed #cfe1e7; border-radius:16px; color:var(--muted); }
        @keyframes toast-in { from { opacity:0; margin-top:-8px; } to { opacity:1; margin-top:0; } }
        @keyframes fade-in { from { opacity:0; } to { opacity:1; } }
        @keyframes pop-in { from { opacity:0; transform:translateY(10px) scale(.97); } to { opacity:1; transform:none; } }
        @media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation:none !important; transition:none !important; } }
        @media (max-width:720px) {
          .app { padding:10px 10px 32px; }
          .header { padding:16px; border-radius:18px; }
          .card { padding:14px; border-radius:18px; }
          .grid-products { gap:10px; }
          .product-code { font-size:28px; }
          .toast { left:10px; right:10px; }
        }

        /* ===== Admin: bố cục mới (thanh thêm sản phẩm ngang, thống kê gọn, chuông nổi) ===== */
        .admin-mode .admin-stats-row { grid-template-columns:repeat(2, minmax(0,1fr)); gap:8px; margin-bottom:12px; }
        .admin-tabs-row { display:flex; align-items:center; gap:10px; }
        .admin-tabs-row .admin-tabs { margin-bottom:0; }
        .admin-mode .admin-tabs-row .admin-sync-btn { width:44px; min-width:44px; height:44px; min-height:44px; flex:none; }
        .admin-mode .admin-stat { flex-direction:column-reverse; padding:7px 10px 7px 14px; border-radius:14px; }
        .admin-mode .admin-stat-value { font-size:19px; font-weight:800; }
        .admin-mode .admin-stats-row .admin-stat-label { min-height:0; font-size:11px; font-weight:600; white-space:nowrap; }
        .admin-mode .admin-sync-btn { transition:transform .3s; }
        .admin-mode .admin-sync-btn:hover { transform:rotate(180deg); }

        .admin-addbar { display:grid; grid-template-columns:minmax(180px, 1fr) 3fr; gap:14px; align-items:center; padding:14px 18px; margin-bottom:14px; }
        .admin-addbar-title .section-title { margin:0; }
        .admin-addbar-title .section-subtitle { margin:3px 0 0; }
        .admin-addbar-preview { color:var(--brand-600); }
        .admin-addbar-form { display:grid; grid-template-columns:1fr 1fr auto auto auto; gap:10px; align-items:center; }
        .admin-addbar-form .admin-compact-setting { margin:0; padding:5px 10px; }
        .admin-addbar-form .btn { min-height:44px; white-space:nowrap; padding:0 22px; }

        .admin-mode .admin-main-grid { grid-template-columns:1fr; }

        /* ===== Trang khách: đồng bộ phong cách với trang admin ===== */
        .shop-head { display:flex !important; align-items:center; justify-content:flex-start !important; gap:12px; }
        .shop-head > div:not(.shop-head-ico) { flex:1 1 auto; min-width:0; text-align:left; }
        .shop-head-ico, .cust-title-ico { flex:none; width:42px; height:42px; border-radius:14px; display:grid; place-items:center; font-size:20px; background:#e6f6f8; }
        .shop-head .section-title { margin:0; }
        .shop-head .section-subtitle { margin:2px 0 0; }
        .cust-title-ico { display:inline-grid; width:34px; height:34px; font-size:16px; margin-right:10px; vertical-align:middle; background:#e0ecff; }
        .shop-view .shop-search-card .search-input { border-color:#14b8a6; box-shadow:0 0 0 4px rgba(20,184,166,.14); background:#fff; }
        .shop-view .shop-card { padding:14px 12px 12px !important; gap:10px !important; border-radius:22px; align-items:stretch; text-align:center; }
        .shop-view .grid-products { grid-template-columns:repeat(auto-fit, minmax(150px, 220px)); justify-content:center; }
        .shop-view .shop-card .product-main { display:grid; justify-items:center; gap:8px; }
        .shop-view .shop-card .sc-pid { flex-direction:column; gap:0; width:100%; padding:12px 8px; border-radius:20px; border:0; color:#fff; background:linear-gradient(135deg,#0e7490,#14b8a6); box-shadow:0 12px 22px -10px rgba(14,116,144,.8); }
        .shop-view .shop-card .sc-pid small { font-size:10px; font-weight:700; letter-spacing:1.5px; opacity:.85; line-height:1; }
        .shop-view .shop-card .sc-pid b { font-size:36px; font-weight:900; line-height:1.1; letter-spacing:-1px; color:#fff; }
        .shop-view .shop-card.sc-reserved .sc-pid, .shop-view .shop-card.sc-customer_payment .sc-pid, .shop-view .shop-card.sc-pending_payment .sc-pid { background:linear-gradient(135deg,#d97706,#fbbf24); box-shadow:0 12px 22px -10px rgba(217,119,6,.8); }
        .shop-view .shop-card.sc-waiting_confirm .sc-pid { background:linear-gradient(135deg,#4f46e5,#818cf8); box-shadow:0 12px 22px -10px rgba(79,70,229,.8); }
        .shop-view .shop-card.sc-sold .sc-pid { background:linear-gradient(135deg,#94a3b8,#cbd5e1); box-shadow:none; }
        .shop-view .shop-card .sc-price { font-size:20px; font-weight:800; color:#b45309; letter-spacing:-.3px; }
        .shop-view .shop-card.sc-sold .sc-price { color:#8aa0ac; }
        .shop-view .shop-card .product-buy-btn { width:100%; background:linear-gradient(135deg,#0e7490,#14b8a6); box-shadow:0 10px 20px -8px rgba(14,116,144,.7); }
        .shop-steps li > span, .shop-step-btn > span { background:linear-gradient(135deg,#0e7490,#14b8a6); box-shadow:0 8px 14px -8px rgba(14,116,144,.8); }
        .shop-tabs { background:#fff; border:1px solid var(--line); box-shadow:var(--shadow); padding:6px; }
        .shop-tab { padding:10px 8px; }
        .shop-tab.active { background:linear-gradient(135deg,#0e7490,#0891b2); color:#fff; box-shadow:0 8px 16px -8px rgba(14,116,144,.8); }
        .shop-tab span { display:inline-flex; align-items:center; justify-content:center; gap:6px; }
        .shop-tab .admin-badge { font-style:normal; margin-left:0; }
        .cust-form { grid-template-columns:repeat(2, minmax(0,1fr)) !important; gap:10px !important; }
        .cust-form > * { min-width:0; }
        .cust-full, .cust-note, .cust-save { grid-column:1 / -1; }
        .cust-note { padding:10px 12px; border-radius:14px; background:#fff8e6; border:1px solid #fde7b0; color:#92580a; font-size:12.5px; line-height:1.45; }
        .cust-field { position:relative; }
        .cust-fi { position:absolute; left:13px; top:23px; transform:translateY(-50%); font-size:15px; opacity:.8; pointer-events:none; }
        .cust-field .input { padding-left:40px; }
        .cust-save { margin-top:6px; width:100%; min-height:50px; border-radius:16px; font-size:15px; font-weight:800; background:linear-gradient(135deg,#0e7490,#14b8a6); box-shadow:0 12px 22px -10px rgba(14,116,144,.8); }

        .ord-head { display:flex; align-items:center; gap:12px; }
        .customer-order-section { border-radius:20px !important; }
        .customer-order-item { display:flex !important; align-items:center; gap:14px; padding:10px 12px !important; border-radius:18px !important; background:#fff; }
        .ord-id { flex:none; width:60px; height:60px; border-radius:18px; display:flex; flex-direction:column; align-items:center; justify-content:center; color:#fff; background:linear-gradient(135deg,#0e7490,#14b8a6); box-shadow:0 10px 18px -10px rgba(14,116,144,.8); }
        .ord-id.waiting { background:linear-gradient(135deg,#4f46e5,#818cf8); box-shadow:0 10px 18px -10px rgba(79,70,229,.8); }
        .ord-id.done { background:linear-gradient(135deg,#16a34a,#4ade80); box-shadow:0 10px 18px -10px rgba(22,163,74,.8); }
        .ord-id small { font-size:9px; font-weight:700; letter-spacing:1.5px; opacity:.85; line-height:1; }
        .ord-id b { font-size:24px; font-weight:900; line-height:1.1; letter-spacing:-.5px; }
        .ord-info { min-width:0; display:grid; gap:4px; }
        .ord-info .customer-order-money { margin:0; font-size:18px; font-weight:800; color:#b45309; }
        .ord-chip { justify-self:start; padding:3px 10px; border-radius:999px; font-size:12px; font-weight:700; background:#eef2f6; color:#475569; }
        .ord-chip.waiting { background:#eef2ff; color:#4338ca; }
        .ord-chip.done { background:#d9f7ec; color:#047857; }

        .continue-payment-box.cpb { padding:14px; border-radius:22px; border:1px solid #fde68a; background:linear-gradient(180deg,#fffbeb,#fff); box-shadow:0 10px 24px -14px rgba(217,119,6,.5); }
        .cpb-top { display:flex; align-items:center; gap:14px; }
        .ord-id.pay { width:68px; height:68px; background:linear-gradient(135deg,#d97706,#fbbf24); box-shadow:0 10px 18px -10px rgba(217,119,6,.8); }
        .ord-id.pay b { font-size:28px; }
        .cpb-info { display:grid; gap:3px; min-width:0; }
        .cpb-info .customer-order-money { margin:0; font-size:21px; font-weight:800; color:#b45309; }
        .cpb-info small { font-size:12px; color:var(--muted); line-height:1.35; }
        .ord-chip.pay { background:#fef3c7; color:#b45309; }
        .cpb-actions { display:grid; grid-template-columns:auto 1fr; gap:10px; margin-top:12px; }
        .cpb-actions .btn { min-height:46px; border-radius:14px; font-weight:800; font-size:14px; }
        .cpb-go { background:linear-gradient(135deg,#0e7490,#14b8a6); box-shadow:0 10px 20px -8px rgba(14,116,144,.7); }

        /* ===== Trang thanh toán: đồng bộ trang khách ===== */
        .payment-back-row .back-arrow-btn { border-radius:999px; background:#fff; border:1px solid var(--line); box-shadow:var(--shadow); color:var(--brand-600); font-weight:700; }
        .payment-alert-header { border:1px solid #fecdd3 !important; background:linear-gradient(135deg,#fff1f2,#fff7ed) !important; border-radius:22px !important; box-shadow:0 10px 24px -14px rgba(225,29,72,.45) !important; padding:14px 16px !important; }
        .payment-header-warning { display:flex; align-items:center; justify-content:center; gap:10px; color:#be123c !important; font-size:15px !important; font-weight:800 !important; line-height:1.4; text-align:left !important; }
        .pay-warn-ico { flex:none; width:38px; height:38px; border-radius:12px; display:grid; place-items:center; font-size:19px; background:#ffe4e6; }
        .pay-card, .pay-page .qr-wrap { border-radius:24px !important; border:1px solid var(--line); box-shadow:var(--shadow); }
        .pay-summary { display:flex; align-items:center; gap:14px; margin:14px 0 10px; padding:12px; border-radius:20px; border:1px solid #fde68a; background:linear-gradient(180deg,#fffbeb,#fff); }
        .pay-summary-info small { font-size:12px; color:var(--muted); font-weight:600; }
        .pay-summary-info p { margin:2px 0 0; font-size:24px; font-weight:800; color:#b45309; letter-spacing:-.4px; }
        .pay-page .info-line.highlight { background:#ecfbfd; border-color:#d4f3f8; }
        .pay-page .qr-timer { display:inline-block; padding:6px 18px; margin:10px auto 6px; border-radius:999px; background:#ecfbfd; border:1px solid #d4f3f8; font-size:24px; }
        .pay-page .qr-save-btn { border-radius:14px; border:1.5px solid #14b8a6; color:#0e7490; background:#f0fdfa; font-weight:700; }
        .payment-top-actions { border-radius:22px !important; }
        .payment-top-actions .btn { border-radius:15px; font-weight:800; }
        .payment-confirm-btn { background:linear-gradient(135deg,#0e7490,#14b8a6) !important; color:#fff !important; box-shadow:0 10px 20px -8px rgba(14,116,144,.7) !important; }
        .payment-cancel-btn { background:#fff1f2; color:#be123c; border:1px solid #fecdd3; }

        /* ===== Responsive máy tính ===== */
        @media (min-width:1000px) {
          .shell { max-width:1240px; padding-left:8px; padding-right:8px; }
          .header-photo { min-height:190px; border-radius:30px; }
          .header-photo .shop-title { font-size:28px; }
          .header-photo .logo { width:64px; height:64px; border-radius:20px; font-size:21px; }
          .header-photo .title { gap:16px; }
          .header-photo > .between { padding:0 14px; }
          /* Trang khách: 2 cột (thông tin | tìm sản phẩm) */
          .shop-view { grid-template-columns:minmax(380px,440px) minmax(0,1fr); column-gap:22px; align-items:start; }
          .shop-view > .continue-payment-box { grid-column:1 / -1; grid-row:1; }
          .shop-view > .shop-search-card { grid-column:2; grid-row:2 / span 2; min-height:420px; padding:24px; }
          .shop-view > .shop-tabs { grid-column:1; grid-row:2; margin-bottom:0; }
          .shop-view > .shop-tab-panel { grid-column:1; grid-row:3; }
          .shop-view .shop-search-card .search-input { min-height:60px; font-size:19px; }
          .shop-view .grid-products { grid-template-columns:repeat(auto-fill, minmax(190px, 240px)); justify-content:start; gap:16px; }
          .shop-view .shop-steps { grid-template-columns:repeat(3, minmax(0,1fr)); gap:12px; margin-top:8px; }
          .shop-view .shop-steps li { flex-direction:column; align-items:flex-start; height:100%; }
          .shop-view .shop-steps li.clickable { padding:0; }
          .shop-view .shop-step-btn { flex-direction:column; align-items:flex-start; height:100%; padding:16px; }
          .shop-view .shop-step-btn > i { display:none; }
          .shop-view .shop-steps li > span, .shop-view .shop-step-btn > span { margin-bottom:4px; flex:none; width:34px; height:34px; }
          .shop-view .shop-step-btn > div, .shop-view .shop-steps li > div { flex:none; width:100%; }
          .shop-view .shop-steps li:not(.clickable) { padding:16px; }
          /* Thanh toán: căn giữa, 2 cột rộng hơn */
          .pay-page { max-width:1040px; margin:0 auto; width:100%; }
          .pay-page .payment-layout { grid-template-columns:minmax(0,1fr) minmax(320px,420px); gap:20px; }
          .payment-top-actions { max-width:520px; margin-left:auto; margin-right:auto; }
          .payment-back-row, .payment-alert-header { max-width:1040px; margin-left:auto; margin-right:auto; }
          /* Admin */
          .admin-mode .admin-stats-row { grid-template-columns:repeat(4, minmax(0,1fr)); gap:12px; }
          .admin-mode .grid-products { grid-template-columns:repeat(auto-fill, minmax(170px, 1fr)); gap:14px; }
          .admin-mode .pending-pay-grid { grid-template-columns:repeat(auto-fill, minmax(230px, 1fr)); }
          .packing-list { grid-template-columns:repeat(2, minmax(0,1fr)); gap:16px; align-items:start; }
        }
        @media (min-width:1000px) {
          .packing-list > .pk-card { padding:22px !important; gap:16px; border-radius:24px; }
          .pk-avatar { flex:0 0 52px; height:52px; font-size:22px; }
          .pk-ig { gap:14px; }
          .pk-ig-name { font-size:21px; }
          .pk-count { font-size:14px; }
          .pk-head .status { font-size:14px; padding:7px 14px; }
          .pk-ship { padding:16px 18px; gap:7px; border-radius:18px; }
          .pk-name { font-size:20px; }
          .pk-phone { font-size:19px; }
          .pk-addr { font-size:16px; }
          .pk-copy-icon { width:38px; height:38px; font-size:18px; }
          .pk-items-title { font-size:13px; }
          .pk-chip { min-width:92px; padding:9px 16px; border-radius:16px; }
          .pk-chip b { font-size:32px; }
          .pk-chip small { font-size:13.5px; }
          .pk-total { font-size:16px; padding-top:14px; }
          .pk-total b { font-size:25px; }
          .pk-action { min-height:56px; font-size:17px; border-radius:16px; }
        }
        @media (min-width:1700px) {
          .packing-list { grid-template-columns:repeat(3, minmax(0,1fr)); }
          .shell { max-width:1400px; }
        }

        /* Phân trang */
        .pager { display:flex; align-items:center; justify-content:center; gap:6px; flex-wrap:wrap; margin:16px auto 4px; padding:6px; width:fit-content; max-width:100%; background:#fff; border:1px solid var(--line); border-radius:999px; box-shadow:var(--shadow-sm); }
        .pager-btn { min-width:38px; height:38px; padding:0 8px; border:0; border-radius:999px; background:transparent; color:var(--brand-600); font-weight:700; font-size:14px; cursor:pointer; display:inline-grid; place-items:center; transition:background .15s, transform .15s, box-shadow .15s; font-family:inherit; }
        .pager-btn:hover:not(:disabled):not(.active) { background:var(--brand-50); transform:translateY(-1px); }
        .pager-btn:disabled { opacity:.35; cursor:not-allowed; }
        .pager-arrow { font-size:22px; line-height:1; padding-bottom:3px; background:var(--brand-50); }
        .pager-num.active { color:#fff; background:linear-gradient(135deg,#0e7490,#14b8a6); box-shadow:0 8px 16px -8px rgba(14,116,144,.8); cursor:default; }
        .pager-gap { min-width:20px; text-align:center; color:var(--muted); font-weight:700; }
        .pager-current { padding:0 14px; font-size:14px; color:var(--muted); font-weight:600; white-space:nowrap; }
        .pager-current b { display:inline-grid; place-items:center; min-width:30px; height:30px; margin-left:4px; padding:0 8px; border-radius:999px; color:#fff; background:linear-gradient(135deg,#0e7490,#14b8a6); box-shadow:0 8px 16px -8px rgba(14,116,144,.8); }
        @media (max-width:420px) { .pager-btn { min-width:34px; height:34px; } .pager { gap:3px; padding:5px; } }

        /* Hộp thoại xác nhận hủy đơn */
        .cfm-dialog-scrim { position:fixed; inset:0; z-index:200; background:rgba(15,42,53,.55); display:flex; align-items:center; justify-content:center; padding:20px; animation:adminPopFade .15s ease; font-family:inherit; }
        .cfm-dialog { width:min(380px, 100%); background:#fff; border-radius:22px; padding:22px 20px 18px; text-align:center; box-shadow:0 40px 80px -20px rgba(15,42,53,.6); animation:adminPopIn .2s ease; }
        .cfm-dialog-ico { width:54px; height:54px; margin:0 auto 10px; border-radius:50%; display:grid; place-items:center; font-size:26px; background:#fff1f3; }
        .cfm-dialog h3 { margin:0 0 6px; font-size:18px; font-weight:800; color:#0f172a; }
        .cfm-dialog p { margin:0 0 16px; font-size:13.5px; line-height:1.5; color:#64748b; }
        .cfm-dialog p b { color:#0f172a; }
        .cfm-dialog-actions { display:flex; gap:8px; }
        .cfm-dialog-actions .btn { flex:1; min-height:44px; padding:0 10px; white-space:nowrap; }
        /* Popup / màn "Đơn cần xác nhận" */
        .cfm-head { display:flex; align-items:center; gap:12px; margin-bottom:14px; }
        .cfm-head-text { flex:1; min-width:0; }
        .cfm-head-text .section-title, .cfm-head-text .section-subtitle { margin:0; }
        .cfm-head-text .section-subtitle { margin-top:3px; }
        .cfm-bell { flex:none; width:46px; height:46px; border-radius:15px; display:grid; place-items:center; font-size:22px; background:linear-gradient(135deg,#fde7b0,#fbbf24); box-shadow:0 10px 20px -10px rgba(217,119,6,.7); }
        .cfm-close { flex:none; white-space:nowrap; }
        .cfm-empty { padding:28px 12px; text-align:center; border:1.5px dashed var(--line); border-radius:16px; color:var(--muted); background:var(--brand-50); }
        .cfm-empty span { display:block; font-size:28px; margin-bottom:6px; }
        .cfm-card { display:grid; grid-template-columns:auto 1fr auto; gap:14px; align-items:center; padding:12px 14px; border-left-width:5px; background:linear-gradient(180deg,#fffdf6,#fff 40%); }
        .cfm-id { width:74px; height:74px; border-radius:20px; display:flex; flex-direction:column; align-items:center; justify-content:center; color:#fff; background:linear-gradient(135deg,#0e7490,#14b8a6); box-shadow:0 12px 22px -10px rgba(14,116,144,.8); }
        .cfm-id small { font-size:10px; font-weight:700; letter-spacing:1.5px; opacity:.85; line-height:1; }
        .cfm-id b { font-size:30px; font-weight:900; line-height:1.1; letter-spacing:-1px; color:#fff; }
        .cfm-body { display:grid; gap:6px; min-width:0; justify-items:start; }
        .cfm-line { display:flex; align-items:center; gap:8px; font-size:14px; }
        .cfm-line b { color:var(--ink); word-break:break-word; }
        .cfm-ico { flex:none; width:26px; height:26px; border-radius:8px; display:grid; place-items:center; font-size:13px; background:#f1f7f9; }
        .cfm-ship { display:inline-flex; align-items:center; gap:5px; padding:3px 10px; border-radius:999px; font-size:12px; font-weight:700; }
        .cfm-ship.has { background:#fff1d6; color:#b45309; }
        .cfm-ship.none { background:#e8edf1; color:#64748b; }
        .cfm-side { display:grid; gap:8px; justify-items:end; }
        .cfm-amount { font-size:20px; font-weight:800; color:#b45309; letter-spacing:-.3px; white-space:nowrap; }
        .cfm-actions { display:flex; gap:6px; }
        .cfm-actions .btn { min-height:36px; padding:0 14px; white-space:nowrap; }
        @media (max-width:560px) { .cfm-card { grid-template-columns:auto 1fr; } .cfm-side { grid-column:1 / -1; grid-template-columns:1fr; justify-items:stretch; padding-top:8px; border-top:1px solid var(--line); } .cfm-amount { text-align:left; } .cfm-actions .btn { flex:1; } .cfm-head-text .section-subtitle { display:none; } }
        .admin-popup-scrim { position:fixed; inset:0; z-index:100; background:rgba(15,42,53,.45); backdrop-filter:blur(3px); display:flex; align-items:center; justify-content:center; padding:16px; animation:adminPopFade .2s ease; }
        .admin-popup { position:relative; width:min(720px, 100%); border-radius:24px; animation:adminPopIn .25s ease; }
        .admin-popup-scroll { max-height:calc(100vh - 32px); overflow:auto; border-radius:24px; overscroll-behavior:contain; }
        .admin-popup-scroll > .card { margin:0; box-shadow:0 40px 80px -20px rgba(15,42,53,.55); }
        .admin-popup .cfm-head { padding-right:46px; }
        .admin-popup-x { position:absolute; top:14px; right:14px; z-index:5; width:34px; height:34px; border-radius:50%; border:1px solid #ffd5db; background:#fff1f3; color:#e11d48; font-size:16px; font-weight:800; line-height:1; display:grid; place-items:center; cursor:pointer; box-shadow:0 6px 14px -6px rgba(225,29,72,.5); transition:.2s; }
        .admin-popup-x:hover { background:#e11d48; color:#fff; border-color:#e11d48; }
        @keyframes adminPopFade { from { opacity:0; } to { opacity:1; } }
        @keyframes adminPopIn { from { opacity:0; transform:translateY(16px) scale(.97); } to { opacity:1; transform:none; } }
        .admin-fab { position:fixed; right:24px; bottom:24px; z-index:60; width:60px; height:60px; border:0; border-radius:50%; cursor:pointer; font-size:26px; line-height:1; color:#fff;
          background:linear-gradient(135deg,#f59e0b,#f97316); box-shadow:0 14px 28px -8px rgba(249,115,22,.7); display:grid; place-items:center; transition:transform .2s; }
        .admin-fab:hover { transform:scale(1.08); }
        .admin-fab-badge { position:absolute; top:-4px; right:-4px; min-width:24px; height:24px; padding:0 6px; border-radius:999px; background:var(--brand); color:#fff; font-size:12px; font-weight:800; display:grid; place-items:center; border:2px solid #fff; }
        .admin-fab-tip { position:absolute; right:70px; top:50%; transform:translateY(-50%) translateX(6px); background:#0f172a; color:#fff; font-size:12px; font-weight:600; padding:6px 10px; border-radius:10px; white-space:nowrap; opacity:0; pointer-events:none; transition:.2s; }
        .admin-fab:hover .admin-fab-tip { opacity:1; transform:translateY(-50%); }
        .admin-fab.has-orders { animation:adminFabRing 1.6s infinite; }
        @keyframes adminFabRing { 0%,100% { box-shadow:0 14px 28px -8px rgba(249,115,22,.7), 0 0 0 0 rgba(249,115,22,.5); } 50% { box-shadow:0 14px 28px -8px rgba(249,115,22,.7), 0 0 0 14px rgba(249,115,22,0); } }

        /* Thẻ thống kê: icon màu bên trái như bản thiết kế */
        .admin-mode .admin-stat { display:grid; grid-template-columns:32px 1fr; grid-template-rows:auto auto; column-gap:10px; align-items:center; padding:8px 12px; }
        .admin-mode .admin-stat::before { display:none; }
        .admin-stat-ico { grid-row:1 / span 2; width:32px; height:32px; border-radius:10px; display:grid; place-items:center; font-size:15px; background:#e6f6f8; }
        .admin-mode .admin-stat:nth-child(1) .admin-stat-ico { background:#e0ecff; }
        .admin-mode .admin-stat:nth-child(2) .admin-stat-ico { background:#d9f7ec; }
        .admin-mode .admin-stat:nth-child(3) .admin-stat-ico { background:#fff1d6; }
        .admin-mode .admin-stat:nth-child(4) .admin-stat-ico { background:#e6f6f8; }
        .admin-mode .admin-stat-value { grid-column:2; grid-row:1; }
        .admin-mode .admin-stats-row .admin-stat-label { grid-column:2; grid-row:2; }

        /* Tab dạng viên */
        .admin-mode .admin-tabs { width:fit-content; grid-template-columns:auto auto; gap:6px; padding:6px; border-radius:16px; }
        .admin-mode .admin-tab { padding:10px 22px; border-radius:11px; }
        .admin-mode .admin-tab.active { background:linear-gradient(135deg,var(--brand),#0891b2); box-shadow:0 6px 14px -6px rgba(14,116,144,.7); }

        .admin-mode .admin-tab { display:inline-flex; align-items:center; justify-content:center; gap:8px; }
        .admin-tab-ico { font-size:15px; line-height:1; }
        .admin-badge { display:inline-grid; place-items:center; min-width:20px; height:20px; padding:0 6px; margin-left:6px; border-radius:999px; background:#ef4444; color:#fff; font-size:11px; font-weight:800; line-height:1; box-shadow:0 4px 10px -3px rgba(239,68,68,.7); }
        .admin-mode .admin-tab { white-space:nowrap; }
        @media (max-width:520px) {
          .admin-mode .packing-toolbar { flex-wrap:wrap !important; overflow:visible !important; }
          .admin-mode .packing-toolbar .filter-pill { flex:1 1 auto !important; text-align:center; padding:8px 2px !important; font-size:10.5px !important; letter-spacing:-.2px; white-space:nowrap; min-width:0; }
          .admin-mode .packing-toolbar { gap:4px !important; padding:5px !important; }
          .admin-mode .packing-toolbar-icon { flex:1 1 calc(33.333% - 6px) !important; width:auto !important; height:38px !important; margin-left:0 !important; }
        }
        @media (max-width:520px) {
          .admin-mode .admin-tabs-row { gap:8px; }
          .admin-mode .admin-tabs-row .admin-tabs { flex:1; min-width:0; width:auto; grid-template-columns:1fr 1fr; gap:4px; padding:4px; }
          .admin-mode .admin-tab { padding:10px 6px; font-size:13px; gap:5px; }
          .admin-mode .admin-tab-ico { font-size:14px; }
          .admin-mode .admin-tabs-row .admin-sync-btn { width:40px; min-width:40px; height:40px; min-height:40px; }
        }

        /* Sản phẩm: thẻ dạng dọc, lưới nhiều cột */
        .admin-mode .grid-products { display:grid; grid-template-columns:repeat(auto-fill, minmax(130px, 1fr)); gap:10px; }
        .admin-mode .admin-product-card { display:flex; flex-direction:column; align-items:center; justify-content:flex-start; gap:6px; padding:10px 10px 8px; height:100%; border-radius:14px; text-align:center; }
        .admin-mode .admin-product-card .product-main { width:100%; display:flex; flex-direction:column; align-items:center; gap:4px; flex:none; }
        .admin-mode .admin-product-card .product-label { display:none; margin:0; font-size:11px; font-weight:600; color:var(--muted); }
        .admin-mode .admin-product-card .product-code { width:100%; font-size:22px; font-weight:800; background:var(--brand-50); border-radius:10px; padding:6px 8px; min-width:0; text-align:center; letter-spacing:-.5px; }
        .admin-mode .admin-product-card .product-price-status { flex-direction:column; align-items:center; gap:4px; margin:0; }
        .admin-mode .admin-product-card .product-price-status b { font-size:14px; color:var(--brand-600); }
        .admin-mode .admin-product-card .admin-actions { width:100%; margin:auto 0 0; padding-top:6px; border-top:1px solid var(--line); justify-content:center; flex-wrap:nowrap; gap:5px; }
        .admin-mode .admin-product-card .icon-btn { width:28px; height:28px; min-width:28px; font-size:13px; border-radius:9px; }
        .admin-mode .admin-product-card .status { font-size:11px; padding:2px 8px; }
        .admin-mode .admin-product-card .holder-box { width:100%; }
        .admin-mode .pending-pay-grid { grid-template-columns:repeat(auto-fill, minmax(165px, 1fr)); gap:8px; }
        .admin-mode .pending-pay-grid .admin-product-card { padding:8px 8px 6px; gap:4px; }
        .admin-mode .pending-pay-grid .admin-product-card .product-code { font-size:18px; padding:4px 6px; }
        .admin-mode .pending-pay-grid .admin-product-card .product-price-status b { font-size:13px; }
        .admin-mode .pending-pay-grid .admin-product-card .holder-box { text-align:left; padding:6px 8px; font-size:11px; line-height:1.35; }
        .admin-mode .pending-pay-grid .admin-product-card .holder-box p { margin:0; font-size:11px; }
        .admin-mode .pending-pay-grid .admin-product-card .holder-count { font-size:12px; }

        @media (max-width: 1000px) { .admin-addbar { grid-template-columns:1fr; } .admin-addbar-form { grid-template-columns:1fr 1fr; } .admin-addbar-form .admin-compact-setting, .admin-addbar-form .btn { grid-column:auto; } }
        @media (max-width: 520px) { .admin-fab { right:14px; bottom:14px; width:54px; height:54px; } .admin-fab-tip { display:none; } }
              @media (min-width:1000px) {
          .admin-mode .grid-products { grid-template-columns:repeat(auto-fill, minmax(240px, 280px)); justify-content:start; gap:18px; }
          .admin-mode .grid-products .admin-product-card { padding:18px 16px 14px; gap:12px; border-radius:22px; }
          .admin-mode .grid-products .admin-product-card .product-main { gap:10px; }
          .admin-mode .grid-products .admin-product-card .product-code { font-size:44px; padding:14px 10px; border-radius:18px; }
          .admin-mode .grid-products .admin-product-card .product-price-status { gap:8px; }
          .admin-mode .grid-products .admin-product-card .product-price-status b { font-size:21px; }
          .admin-mode .grid-products .admin-product-card .status { font-size:13.5px; padding:5px 14px; }
          .admin-mode .grid-products .admin-product-card .admin-actions { padding-top:12px; gap:10px; }
          .admin-mode .grid-products .admin-product-card .icon-btn { width:46px; height:46px; min-width:46px; font-size:19px; border-radius:14px; }
          .admin-mode .pending-pay-grid { grid-template-columns:repeat(auto-fill, minmax(280px, 1fr)); }
          .admin-mode .pending-pay-grid .admin-product-card .product-code { font-size:34px; padding:10px; }
          .admin-mode .pending-pay-grid .admin-product-card .product-price-status b { font-size:19px; }
          .admin-mode .pending-pay-grid .admin-product-card .holder-box, .admin-mode .pending-pay-grid .admin-product-card .holder-box p { font-size:14px; padding:10px 12px; }
          .admin-mode .pending-pay-grid .admin-product-card .holder-count { font-size:15px; }
        }
                @media (min-width:1000px) {
          .admin-popup { width:min(1040px, 100%); }
          .admin-popup-scroll { max-height:calc(100vh - 48px); }
          .admin-popup-scroll > .card { padding:30px; }
          .admin-popup .cfm-head { gap:16px; margin-bottom:20px; padding-right:56px; }
          .admin-popup .cfm-bell { width:62px; height:62px; border-radius:20px; font-size:30px; }
          .admin-popup .cfm-head-text .section-title { font-size:26px; }
          .admin-popup .cfm-head-text .section-subtitle { font-size:16px; }
          .admin-popup-x { top:20px; right:20px; width:44px; height:44px; font-size:20px; }
          .admin-popup .cfm-card { grid-template-columns:auto 1fr auto; gap:22px; padding:18px 22px; border-radius:22px; }
          .admin-popup .cfm-id { width:104px; height:104px; border-radius:28px; }
          .admin-popup .cfm-id small { font-size:13px; }
          .admin-popup .cfm-id b { font-size:44px; }
          .admin-popup .cfm-body { gap:10px; }
          .admin-popup .cfm-line { font-size:19px; gap:12px; }
          .admin-popup .cfm-ico { width:36px; height:36px; font-size:18px; border-radius:11px; }
          .admin-popup .cfm-ship { font-size:15px; padding:6px 14px; }
          .admin-popup .cfm-side { gap:12px; }
          .admin-popup .cfm-amount { font-size:30px; }
          .admin-popup .cfm-actions { gap:10px; }
          .admin-popup .cfm-actions .btn { min-height:48px; padding:0 22px; font-size:16px; border-radius:14px; }
          .cfm-dialog { width:min(460px, 100%); padding:30px 28px 24px; }
        }
                /* ===== Mã vận chuyển ===== */
        .pk-track-icon { background:linear-gradient(135deg,#fde7b0,#fbbf24) !important; border:1px solid #f6c453 !important; color:#92580a; }
        .pk-track-icon:hover { filter:brightness(.97); }
        .pk-track-btn { width:100%; min-height:48px; border-radius:14px; font-weight:800; font-size:15px; background:linear-gradient(135deg,#d97706,#fbbf24); color:#fff; box-shadow:0 10px 20px -10px rgba(217,119,6,.8); }
        .trk-code { display:flex; align-items:center; gap:10px; padding:8px 10px; border-radius:14px; background:#fff8e6; border:1px solid #fde7b0; min-width:0; }
        .trk-code-ico { flex:none; width:32px; height:32px; border-radius:10px; display:grid; place-items:center; background:#fde7b0; font-size:16px; }
        .trk-code-text { flex:1; min-width:0; display:grid; line-height:1.25; }
        .trk-code-text small { font-size:11px; color:#92580a; font-weight:600; }
        .trk-code-text b { font-size:15px; color:var(--ink); word-break:break-all; letter-spacing:.3px; }
        .trk-code-copy { flex:none; border:1px solid #fde7b0; background:#fff; color:#b45309; border-radius:10px; padding:6px 10px; font-weight:700; font-size:12.5px; cursor:pointer; }
        .customer-order-section > .trk-code, .customer-order-section > .trk-pending { margin:2px 0 10px; }
        .trk-pending { display:flex; align-items:center; gap:10px; padding:10px 12px; border-radius:14px; background:#f1f5f9; border:1px dashed #cbd5e1; }
        .trk-pending-ico { flex:none; width:32px; height:32px; border-radius:10px; display:grid; place-items:center; background:#e2e8f0; font-size:16px; }
        .trk-pending p { margin:0; font-size:13px; line-height:1.45; color:#475569; font-weight:600; }
        .trk-scrim { z-index:210; }
        .trk-dialog { position:relative; width:min(480px,100%); max-height:calc(100vh - 32px); overflow:auto; background:#fff; border-radius:24px; padding:22px 20px 20px; box-shadow:0 40px 80px -20px rgba(15,42,53,.6); animation:adminPopIn .2s ease; display:grid; gap:14px; }
        .trk-x { position:absolute; top:14px; right:14px; width:34px; height:34px; border-radius:50%; border:1px solid #ffd5db; background:#fff1f3; color:#e11d48; font-weight:800; cursor:pointer; }
        .trk-head { display:flex; align-items:center; gap:12px; padding-right:40px; }
        .trk-head-ico { flex:none; width:46px; height:46px; border-radius:15px; display:grid; place-items:center; font-size:22px; background:linear-gradient(135deg,#fde7b0,#fbbf24); }
        .trk-head h2 { margin:0; font-size:19px; }
        .trk-head p { margin:2px 0 0; font-size:12.5px; color:var(--muted); }
        .trk-section { display:grid; gap:8px; padding:12px; border:1px solid var(--line); border-radius:18px; background:#f8fbfc; }
        .trk-label { font-size:14px; }
        .trk-hint { margin:0; font-size:12.5px; color:var(--muted); line-height:1.45; }
        .trk-fields { display:grid; gap:8px; }
        .trk-add, .trk-upload { min-height:46px; border-radius:14px; font-weight:800; background:linear-gradient(135deg,#0e7490,#14b8a6); color:#fff; display:inline-flex; align-items:center; justify-content:center; cursor:pointer; }
        .trk-upload.disabled { opacity:.55; cursor:not-allowed; }
        .trk-file-row { display:grid; grid-template-columns:1fr 1fr; gap:8px; }
        .trk-template { min-height:46px; border-radius:14px; font-weight:700; }
        .trk-result { white-space:pre-line; padding:10px 12px; border-radius:14px; font-size:13.5px; line-height:1.5; font-weight:600; }
        .trk-result.ok { background:#d9f7ec; color:#047857; }
        .trk-result.warn { background:#fff8e6; color:#92580a; }
        .trk-result.error { background:#fff1f3; color:#be123c; }
        @media (min-width:1000px) {
          .pk-track-btn { width:auto; justify-self:start; padding:0 22px; }
          .trk-dialog { width:min(560px,100%); padding:28px 26px 24px; }
          .trk-fields { grid-template-columns:1fr 1fr auto; }
          .trk-code-text b { font-size:18px; }
          .trk-code { padding:12px 14px; }
        }
                .pk-add-track { width:auto; justify-self:start; min-height:26px !important; height:26px; padding:0 10px !important; border-radius:9px; font-weight:700; font-size:11.5px; line-height:1; box-shadow:0 3px 8px -3px rgba(217,119,6,.45) !important; background:linear-gradient(135deg,#fde7b0,#fbbf24); color:#92580a; border:1px solid #f6c453; }
        .pk-add-track:disabled { opacity:.45; cursor:not-allowed; filter:grayscale(.4); }
        @media (min-width:1000px) { .pk-add-track { min-height:32px !important; height:32px; padding:0 14px !important; font-size:13px; border-radius:11px; } }
                .packing-toolbar .filter-pill { display:inline-flex; align-items:center; justify-content:center; }
        .pk-badge { min-width:18px; height:18px; padding:0 5px; margin-left:4px; font-size:10px; box-shadow:0 3px 7px -3px rgba(239,68,68,.7); }
        @media (max-width:520px) { .admin-mode .packing-toolbar .filter-pill { padding:8px 4px !important; font-size:10.5px !important; } .pk-badge { min-width:16px; height:16px; padding:0 4px; margin-left:3px; font-size:9.5px; } }
                .trk-code { gap:8px; padding:5px 8px; border-radius:11px; }
        .trk-code-ico { width:24px; height:24px; border-radius:8px; font-size:13px; }
        .trk-code-text { line-height:1.15; }
        .trk-code-text small { font-size:10px; }
        .trk-code-text b { font-size:12.5px; letter-spacing:.2px; }
        .trk-code-copy { padding:4px 8px; font-size:11px; border-radius:8px; }
        .pk-action.success { background:linear-gradient(180deg,#22c55e,#16a34a) !important; color:#fff !important; border:0 !important; box-shadow:0 8px 18px -6px rgba(22,163,74,.65), inset 0 1px 0 rgba(255,255,255,.3) !important; font-weight:800; }
        .pk-action.success:hover { filter:brightness(1.05); transform:translateY(-1px); }
        .pk-action.success:active { transform:translateY(1px); box-shadow:0 3px 8px -4px rgba(22,163,74,.7) !important; }
        @media (min-width:1000px) { .trk-code-text b { font-size:14px; } .trk-code { padding:7px 10px; } }
                .pk-action.success { background:linear-gradient(135deg,var(--brand),#0891b2) !important; box-shadow:0 8px 18px -6px rgba(14,116,144,.7), inset 0 1px 0 rgba(255,255,255,.25) !important; }
        .pk-action.success:active { box-shadow:0 3px 8px -4px rgba(14,116,144,.7) !important; }
        .pk-items-head { display:flex; align-items:center; justify-content:space-between; gap:8px; }
        .pk-note-btn { position:relative; flex:none; width:32px; height:32px; display:grid; place-items:center; border-radius:10px; border:1px solid var(--line,#e2e8f0); background:#fff; font-size:16px; line-height:1; cursor:pointer; padding:0; }
        .pk-note-btn:hover { background:#f0fbfd; }
        .pk-note-btn.has-note { background:#fff8e6; border-color:#fde7b0; }
        .pk-note-dot { position:absolute; top:-4px; right:-4px; width:12px; height:12px; border-radius:50%; background:#ef4444; border:2px solid #fff; box-shadow:0 2px 5px -1px rgba(239,68,68,.7); }
        .note-head-ico { background:#fff3c4; }
        .note-area { width:100%; resize:vertical; min-height:110px; font:inherit; line-height:1.45; box-sizing:border-box; }
        .note-actions { display:flex; gap:8px; margin-top:10px; justify-content:flex-end; }
        .note-actions .btn { min-height:42px; }
        .note-actions .trk-add { flex:1; }
        @media (min-width:1000px) { .pk-note-btn { width:38px; height:38px; font-size:19px; } }
        `}</style>

      {toast && <div className="toast">{toast}</div>}
      {deleteTarget && (
        <div className="modal-backdrop">
          <div className="modal">
            <h2>Xác nhận xóa</h2>
            <p>Bạn chắc chắn muốn xóa sản phẩm <b>{deleteTarget.idCode}</b>?</p>
            <p className="muted">Nếu sản phẩm đang có đơn chờ, đơn đó sẽ bị hủy.</p>
            <div className="row" style={{ justifyContent: "flex-end", marginTop: 14 }}>
              <button className="btn secondary" onClick={() => setDeleteTarget(null)}>Không xóa</button>
              <button className="btn danger" onClick={confirmDeleteProduct}>Xóa</button>
            </div>
          </div>
        </div>
      )}

      {adminBulkDeleteTarget && (
        (() => {
          const list = adminBulkDeleteTarget.products;
          const soldCount = list.filter((p) => p.status === "sold").length;
          const availCount = list.filter((p) => p.status === "available").length;
          const holdCount = list.length - soldCount - availCount;
          return (
            <div className="modal-backdrop" onClick={() => setAdminBulkDeleteTarget(null)}>
              <div className="modal danger-modal" role="alertdialog" aria-modal="true" aria-labelledby="bulk-del-title" onClick={(event) => event.stopPropagation()}>
                <div className="dm-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="30" height="30"><path d="M4 7h16M9 7V4h6v3m-8 0 1 13h8l1-13M10 11v5m4-5v5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
                </div>
                <h2 id="bulk-del-title" className="dm-title">Xóa tất cả sản phẩm?</h2>
                <div className="dm-count"><b>{list.length}</b><span>sản phẩm sẽ bị xóa vĩnh viễn</span></div>
                <div className="dm-chips">
                  <span className="dm-chip ok">Còn hàng · {availCount}</span>
                  <span className="dm-chip sold">Đã bán · {soldCount}</span>
                  {holdCount > 0 && <span className="dm-chip hold">Đang giữ · {holdCount}</span>}
                </div>
                <div className="dm-warn">
                  <span aria-hidden="true">⚠️</span>
                  <p>Các đơn đang chờ liên quan sẽ bị hủy. Thao tác này <b>không thể hoàn tác</b>.</p>
                </div>
                <div className="dm-actions">
                  <button className="btn secondary" autoFocus onClick={() => setAdminBulkDeleteTarget(null)}>Giữ lại</button>
                  <button className="btn dm-confirm" onClick={confirmDeleteAdminProducts}>Xóa tất cả</button>
                </div>
              </div>
            </div>
          );
        })()
      )}

      {packingDeleteTarget && (
        <div className="modal-backdrop">
          <div className="modal">
            <h2>Xác nhận xóa</h2>
            <p>
              {packingDeleteTarget.type === "all"
                ? `Bạn chắc chắn muốn xóa toàn bộ ${packingDeleteTarget.orders.length} sản phẩm trong màn hình đóng hàng?`
                : <>Bạn chắc chắn muốn xóa item <b>{packingDeleteTarget.orders[0]?.productCode}</b> khỏi màn hình đóng hàng?</>}
            </p>
            <p className="muted">Thao tác này sẽ xóa các item đã chốt khỏi danh sách đóng hàng.</p>
            <div className="row" style={{ justifyContent: "flex-end", marginTop: 14 }}>
              <button className="btn secondary" onClick={() => setPackingDeleteTarget(null)}>Không xóa</button>
              <button className="btn danger" onClick={confirmDeletePackingOrders}>Xóa</button>
            </div>
          </div>
        </div>
      )}

      {transferNoticeOrder && (
        <div className="modal-backdrop">
          <div className="modal thanks-modal" role="dialog" aria-modal="true" aria-labelledby="thanks-title">
            <div className="thanks-confetti" aria-hidden="true">
              {Array.from({ length: 14 }).map((_, i) => <i key={i} style={{ "--i": i }} />)}
            </div>
            <div className="thanks-check" aria-hidden="true">
              <svg viewBox="0 0 52 52"><circle className="thanks-check-circle" cx="26" cy="26" r="24" /><path className="thanks-check-mark" d="M15 27l8 8 15-17" /></svg>
            </div>
            <h2 id="thanks-title" className="thanks-title">Cảm ơn bạn đã ủng hộ!</h2>
            <p className="thanks-sub">Mình đã nhận được thông báo thanh toán của bạn.</p>
            <div className="thanks-order">
              <div><span>Mã sản phẩm</span><b>{transferNoticeOrder.productCode}</b></div>
              {Number(transferNoticeOrder.amount) > 0 && <div><span>Số tiền</span><b>{money(transferNoticeOrder.amount)}</b></div>}
            </div>
            <ol className="thanks-steps">
              <li className="done"><span>✓</span>Đã báo chuyển khoản</li>
              <li className="now"><span>2</span>Shop kiểm tra &amp; xác nhận</li>
              <li><span>3</span>Đóng gói &amp; gửi hàng</li>
            </ol>
            <p className="thanks-note">Bạn có thể xem trạng thái đơn ở mục “Đơn của bạn” ngoài trang chủ.</p>
            <button className="btn thanks-btn" onClick={() => { clearSavedPaymentOrderId(); setSelectedOrderId(""); setTransferNoticeOrder(null); goTo("/"); }}>Về trang chủ</button>
          </div>
        </div>
      )}

      {customerCancelTarget && (
        <div className="modal-backdrop">
          <div className="modal">
            <h2>Xác nhận hủy đơn</h2>
            <p>Bạn chắc chắn muốn hủy đơn <b>{customerCancelTarget.productCode}</b>?</p>
            <p className="muted">Sau khi hủy, sản phẩm sẽ được mở lại để bạn hoặc khách khác có thể mua.</p>
            <div className="row" style={{ justifyContent: "flex-end", marginTop: 14 }}>
              <button className="btn secondary" onClick={() => setCustomerCancelTarget(null)}>Không hủy</button>
              <button className="btn payment-cancel-btn" onClick={async () => { const order = customerCancelTarget; setCustomerCancelTarget(null); await handleCancelOrder(order); }}>Hủy đơn</button>
            </div>
          </div>
        </div>
      )}

      <div className="shell">
        {mode === "payment" && (
          <div className="payment-back-row">
            <button className="btn secondary back-arrow-btn" onClick={() => goTo("/")} aria-label="Quay lại trang khách" title="Quay lại trang khách">
              <span className="back-icon">←</span>
              <span className="back-text">Quay lại</span>
            </button>
          </div>
        )}

        <header className={`header ${mode === "payment" ? "payment-alert-header" : ""} ${mode === "shop" || mode === "admin" ? "header-photo" : ""}`}>
          {(mode === "shop" || mode === "admin") && <HeaderSlideshow />}
          <div className="between">
            <div className="title">
              {mode !== "payment" && <div className="logo">ĐL</div>}
              <div>
                {mode === "payment" ? (
                  <h1 className="payment-header-warning"><span className="pay-warn-ico" aria-hidden="true">⚠️</span>CK XONG TÍCH CHỌN ĐÃ THANH TOÁN VÀ GỬI BILL QUA IG</h1>
                ) : (
                  <>
                    {mode === "shop" || mode === "admin" ? <h1 className="shop-title">Đinh Linh<br />pass đồ</h1> : <h1>Đinh Linh pass đồ</h1>}
                    {mode !== "shop" && mode !== "admin" && <p className="muted">Chốt đơn theo ID sản phẩm · QR MB tự động · Admin đóng hàng</p>}
                  </>
                )}
              </div>
            </div>
            {adminUnlocked && <button className="btn secondary small" onClick={logoutAdmin}>Thoát admin</button>}
          </div>
          {mode !== "admin" && <div className="tabs" />}
        </header>

        {mode === "shop" && (
          <ShopView
            buyerIg={buyerIg}
            setBuyerIg={setBuyerIg}
            buyerFullName={buyerFullName}
            setBuyerFullName={setBuyerFullName}
            buyerPhone={buyerPhone}
            setBuyerPhone={setBuyerPhone}
            buyerProvince={buyerProvince}
            setBuyerProvince={setBuyerProvince}
            buyerDistrict={buyerDistrict}
            setBuyerDistrict={setBuyerDistrict}
            buyerWard={buyerWard}
            setBuyerWard={setBuyerWard}
            buyerAddress={buyerAddress}
            setBuyerAddress={setBuyerAddress}
            phoneError={phoneError}
            addressError={addressError}
            showBuyerForm={showBuyerForm}
            setShowBuyerForm={setShowBuyerForm}
            search={search}
            setSearch={setSearch}
            products={products}
            now={now}
            closedOrders={customerClosedOrders}
            waitingConfirmOrders={customerWaitingConfirmOrders}
            hasBuyerPhone={Boolean(normalizedCurrentPhone)}
            showClosedOrders={showClosedOrders}
            setShowClosedOrders={setShowClosedOrders}
            handleBuy={handleBuy}
            buyingProductId={buyingProductId}
            continuePaymentOrder={continuePaymentOrder}
            onContinuePayment={() => goTo("/payment")}
            onCancelContinuePayment={(order) => setCustomerCancelTarget(order)}
          />
        )}

        {mode === "payment" && (
          <PaymentView
            activeOrders={customerActiveOrders}
            selectedOrder={selectedOrder}
            selectedOrderId={selectedOrderId}
            setSelectedOrderId={setSelectedOrderId}
            now={now}
            handleConfirmTransferred={handleConfirmTransferred}
            handleDownloadQr={handleDownloadQr}
            handleCancelOrder={handleCancelOrder}
            onGoHome={() => goTo("/")}
          />
        )}

        {mode === "admin" && (
          <AdminView
            adminUnlocked={adminUnlocked}
            pin={pin}
            setPin={setPin}
            loginAdmin={loginAdmin}
            products={products}
            holdOrders={holdOrders}
            activeOrders={adminActiveOrders}
            closedOrders={closedOrders}
            showAdminClosedOrders={showAdminClosedOrders}
            setShowAdminClosedOrders={setShowAdminClosedOrders}
            productForm={productForm}
            setProductForm={setProductForm}
            handleAddProduct={handleAddProduct}
            handleDeleteProduct={handleDeleteProduct}
            handleEditProduct={handleEditProduct}
            cancelEditProduct={cancelEditProduct}
            handleSetProductStatus={handleSetProductStatus}
            handleConfirmPaid={handleConfirmPaid}
            handleCancelOrder={handleCancelOrder}
            settings={settings}
            handleUpdatePaymentMinutes={handleUpdatePaymentMinutes}
            adminProductSearch={adminProductSearch}
            setAdminProductSearch={setAdminProductSearch}
            adminStatusFilter={adminStatusFilter}
            setAdminStatusFilter={setAdminStatusFilter}
            productPage={adminProductPage}
            productHasNextPage={adminProductHasNextPage}
            productLoading={adminProductsLoading}
            onProductPrevPage={goToPrevAdminProductPage}
            onProductNextPage={goToNextAdminProductPage}
            adminScreen={adminScreen}
            setAdminScreen={setAdminScreen}
            handleTogglePackedByPhone={handleTogglePackedByPhone}
            handleSaveTrackingCodes={handleSaveTrackingCodes}
            handleSavePackingNote={handleSavePackingNote}
            requestDeletePackingOrder={requestDeletePackingOrder}
            requestDeleteAllPackingOrders={requestDeleteAllPackingOrders}
            requestDeleteAdminProducts={requestDeleteAdminProducts}
            productStats={productStats}
            rebuildProductStats={rebuildProductStats}
          />
        )}
      </div>
    </div>
  );
}

function SearchIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="11" cy="11" r="7"></circle>
      <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
    </svg>
  );
}



// Ảnh nền header: tự chuyển ảnh mỗi 5 giây (đặt ảnh trong public/header/)
const HEADER_SLIDES = [
  { src: "/header/cat-1.webp", position: "70% 47%" },
  { src: "/header/cat-2.webp", position: "50% 52%" },
  { src: "/header/cat-3.webp", position: "50% 54%" },
];
const HEADER_SLIDE_INTERVAL_MS = 5000;

function HeaderSlideshow() {
  const [index, setIndex] = useState(0);

  useEffect(() => {
    HEADER_SLIDES.forEach((slide) => {
      const img = new Image();
      img.src = slide.src;
    });
    const timer = window.setInterval(() => setIndex((value) => (value + 1) % HEADER_SLIDES.length), HEADER_SLIDE_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, []);

  return (
    <div className="header-slides" aria-hidden="true">
      {HEADER_SLIDES.map((slide, i) => (
        <div
          key={slide.src}
          className={i === index ? "header-slide active" : "header-slide"}
          style={{ backgroundImage: `url(${slide.src})`, backgroundPosition: slide.position }}
        />
      ))}
      <div className="header-slides-shade" />
    </div>
  );
}

function ProductCardItem({ product, displayStatus, canBuy, isBuyingThis, isBuyingOther, isBuying, onBuy }) {
  return (
    <article className={`card product-card shop-card sc-${displayStatus}`}>
      <div className="product-main">
        <div className="product-code sc-pid"><small>ID</small><b>{product.idCode}</b></div>
        <div className="sc-price">{money(product.price)}</div>
        <span className={statusClass(displayStatus)}>{statusLabel(displayStatus)}</span>
        {product.reservedByIg && ["reserved", "customer_payment", "pending_payment", "waiting_confirm"].includes(displayStatus) && (
          <p className="product-holder">
            👤 <b>{product.reservedByIg}</b> {displayStatus === "waiting_confirm" ? "đã chuyển khoản, chờ shop xác nhận" : "đang thanh toán"}
          </p>
        )}
      </div>
      <button
        className="btn product-buy-btn"
        disabled={!canBuy || Boolean(isBuying)}
        style={{ opacity: canBuy && !isBuyingOther ? 1 : .55, cursor: canBuy && !isBuying ? "pointer" : "not-allowed" }}
        onClick={onBuy}
      >
        {isBuyingThis ? "Đang giữ..." : canBuy ? "🛒 Mua ngay" : displayStatus === "sold" ? "Đã bán" : displayStatus === "waiting_confirm" ? "Đang chờ shop xác nhận" : "Đang có người giữ"}
      </button>
    </article>
  );
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const area = document.createElement("textarea");
      area.value = text;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(area);
      return ok;
    } catch {
      return false;
    }
  }
}

function InfoLine({ label, value, highlight = false, copyValue }) {
  const [copied, setCopied] = useState(false);
  async function handleCopy() {
    if (await copyText(String(copyValue))) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }
  }
  return (
    <div className={highlight ? "info-line highlight" : "info-line"}>
      <span>{label}</span>
      <div className="info-value-wrap">
        <b className="info-value">{value}</b>
        {copyValue !== undefined && (
          <button type="button" className={copied ? "copy-btn copied" : "copy-btn"} onClick={handleCopy} aria-label={`Sao chép ${label}`}>
            {copied ? "Đã chép ✓" : "Sao chép"}
          </button>
        )}
      </div>
    </div>
  );
}

function ShopView({ buyerIg, setBuyerIg, buyerFullName, setBuyerFullName, buyerPhone, setBuyerPhone, buyerProvince, setBuyerProvince, buyerDistrict, setBuyerDistrict, buyerWard, setBuyerWard, buyerAddress, setBuyerAddress, phoneError, addressError, showBuyerForm, setShowBuyerForm, search, setSearch, statusFilter, setStatusFilter, products, now, productPage = 1, productHasNextPage = false, productLoading = false, onProductPrevPage, onProductNextPage, closedOrders, waitingConfirmOrders = [], hasBuyerPhone, showClosedOrders, setShowClosedOrders, handleBuy, buyingProductId, continuePaymentOrder, onContinuePayment, onCancelContinuePayment }) {
  const [addressOptions, setAddressOptions] = useState({ provinces: [], districts: [], wards: [] });
  const [selectedProvinceCode, setSelectedProvinceCode] = useState("");
  const [selectedDistrictCode, setSelectedDistrictCode] = useState("");
  const [addressOptionsLoading, setAddressOptionsLoading] = useState(false);
  const [addressOptionsError, setAddressOptionsError] = useState("");

  useEffect(() => {
    let cancelled = false;

    async function loadProvinces() {
      setAddressOptionsLoading(true);
      setAddressOptionsError("");
      try {
        const response = await fetch("https://provinces.open-api.vn/api/v1/p/");
        if (!response.ok) throw new Error("PROVINCES_FETCH_FAILED");
        const provinces = await response.json();
        if (cancelled) return;
        setAddressOptions((current) => ({ ...current, provinces }));

        if (buyerProvince) {
          const savedProvince = provinces.find((item) => item.name === buyerProvince);
          if (savedProvince) setSelectedProvinceCode(String(savedProvince.code));
        }
      } catch (error) {
        console.error("Lỗi tải danh sách tỉnh/thành:", error);
        if (!cancelled) setAddressOptionsError("Không tải được danh sách địa chỉ. Vui lòng thử lại.");
      } finally {
        if (!cancelled) setAddressOptionsLoading(false);
      }
    }

    loadProvinces();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!selectedProvinceCode) {
      setAddressOptions((current) => ({ ...current, districts: [], wards: [] }));
      setSelectedDistrictCode("");
      return undefined;
    }

    let cancelled = false;
    async function loadDistrictsAndWards() {
      setAddressOptionsLoading(true);
      setAddressOptionsError("");
      try {
        const response = await fetch(`https://provinces.open-api.vn/api/v1/p/${selectedProvinceCode}?depth=2`);
        if (!response.ok) throw new Error("DISTRICTS_FETCH_FAILED");
        const province = await response.json();
        if (cancelled) return;
        const districts = province.districts || [];
        setAddressOptions((current) => ({ ...current, districts, wards: [] }));

        const savedDistrict = districts.find((item) => item.name === buyerDistrict);
        setSelectedDistrictCode(savedDistrict ? String(savedDistrict.code) : "");
      } catch (error) {
        console.error("Lỗi tải danh sách quận/huyện:", error);
        if (!cancelled) setAddressOptionsError("Không tải được danh sách quận/huyện.");
      } finally {
        if (!cancelled) setAddressOptionsLoading(false);
      }
    }

    loadDistrictsAndWards();
    return () => { cancelled = true; };
  }, [selectedProvinceCode]);

  useEffect(() => {
    if (!selectedDistrictCode) {
      setAddressOptions((current) => ({ ...current, wards: [] }));
      return undefined;
    }

    let cancelled = false;

    async function loadWards() {
      setAddressOptionsLoading(true);
      setAddressOptionsError("");

      try {
        const response = await fetch(
          `https://provinces.open-api.vn/api/v1/d/${selectedDistrictCode}?depth=2`
        );
        if (!response.ok) throw new Error("WARDS_FETCH_FAILED");

        const district = await response.json();
        if (cancelled) return;

        const wards = district.wards || [];
        setAddressOptions((current) => ({ ...current, wards }));

        if (buyerWard) {
          const savedWard = wards.find((item) => item.name === buyerWard);
          if (!savedWard) setBuyerWard("");
        }
      } catch (error) {
        console.error("Lỗi tải danh sách phường/xã:", error);
        if (!cancelled) {
          setAddressOptions((current) => ({ ...current, wards: [] }));
          setAddressOptionsError("Không tải được danh sách phường/xã. Vui lòng thử lại.");
        }
      } finally {
        if (!cancelled) setAddressOptionsLoading(false);
      }
    }

    loadWards();
    return () => { cancelled = true; };
  }, [selectedDistrictCode]);

  function handleProvinceChange(event) {
    const code = event.target.value;
    const province = addressOptions.provinces.find((item) => String(item.code) === code);
    setSelectedProvinceCode(code);
    setSelectedDistrictCode("");
    setBuyerProvince(province?.name || "");
    setBuyerDistrict("");
    setBuyerWard("");
  }

  function handleDistrictChange(event) {
    const code = event.target.value;
    const district = addressOptions.districts.find((item) => String(item.code) === code);
    setSelectedDistrictCode(code);
    setBuyerDistrict(district?.name || "");
    setBuyerWard("");
  }

  function handleWardChange(event) {
    const code = event.target.value;
    const ward = addressOptions.wards.find((item) => String(item.code) === code);
    setBuyerWard(ward?.name || "");
  }

  const selectedWardCode = String(addressOptions.wards.find((item) => item.name === buyerWard)?.code || "");

  const sortedProducts = useMemo(() => {
    return [...products]
      .filter((product) => {
        const displayStatus = getDisplayProductStatus(product);
        if (statusFilter === "all") return true;
        if (statusFilter === "available") return displayStatus === "available";
        if (statusFilter === "reserved") return ["reserved", "customer_payment", "pending_payment", "waiting_confirm"].includes(displayStatus);
        if (statusFilter === "sold") return displayStatus === "sold";
        return true;
      })
      .sort((a, b) => getProductIdNumber(a.idCode) - getProductIdNumber(b.idCode));
  }, [products, statusFilter]);

  const pagedProducts = sortedProducts;

  const [shopTab, setShopTab] = useState("info");
  useEffect(() => {
    const showInfo = () => setShopTab("info");
    window.addEventListener("shop:show-info", showInfo);
    return () => window.removeEventListener("shop:show-info", showInfo);
  }, []);

  function goToBuyerForm() {
    setShopTab("info");
    setShowBuyerForm(true);
    window.setTimeout(() => {
      const section = document.getElementById("buyer-info-section");
      section?.scrollIntoView({ behavior: "smooth", block: "start" });
      if (section) {
        section.classList.remove("flash-attention");
        void section.offsetWidth;
        section.classList.add("flash-attention");
        window.setTimeout(() => section.classList.remove("flash-attention"), 1800);
      }
      const firstEmpty = ["buyer-ig", "buyer-name", "buyer-phone", "buyer-address"].map((id) => document.getElementById(id)).find((el) => el && !el.value.trim());
      window.setTimeout(() => (firstEmpty || document.getElementById("buyer-ig"))?.focus({ preventScroll: true }), 450);
    }, 60);
  }

  function goToSearch() {
    const input = document.getElementById("shop-search-input");
    const card = input?.closest(".shop-search-card");
    (card || input)?.scrollIntoView({ behavior: "smooth", block: "start" });
    window.setTimeout(() => input?.focus({ preventScroll: true }), 400);
  }

  const buyerSummary = [buyerIg, buyerFullName, buyerPhone, buyerAddress, buyerWard, buyerDistrict, buyerProvince].every((v) => String(v || "").trim())
    ? `${buyerFullName.trim()} · ${buyerPhone.trim()} · ${[buyerWard, buyerDistrict, buyerProvince].map((v) => v.trim()).filter(Boolean).join(", ")}`
    : "";

  return (
    <div className="payment-view shop-view" style={{ display: "grid", gap: 14 }}>
      <div className="shop-tabs" role="tablist" aria-label="Thông tin và đơn hàng" style={{ order: 2 }}>
        <button type="button" role="tab" aria-selected={shopTab === "info"} className={shopTab === "info" ? "shop-tab active" : "shop-tab"} onClick={() => setShopTab("info")}>
          <span>👤 Thông tin khách</span>
          <small>{buyerSummary ? "Đã nhập ✓" : "Chưa nhập"}</small>
        </button>
        <button type="button" role="tab" aria-selected={shopTab === "orders"} className={shopTab === "orders" ? "shop-tab active" : "shop-tab"} onClick={() => setShopTab("orders")}>
          <span>📦 Đơn của bạn{hasBuyerPhone && waitingConfirmOrders.length > 0 && <i className="admin-badge">{waitingConfirmOrders.length}</i>}</span>
          <small>{hasBuyerPhone ? `Chờ xác nhận ${waitingConfirmOrders.length} · Đã chốt ${closedOrders.length}` : "Nhập SĐT để xem"}</small>
        </button>
      </div>

      {shopTab === "info" && <section className="card shop-tab-panel" id="buyer-info-section" style={{ scrollMarginTop: 12, order: 3 }}>
        <button className="between" style={{ width: "100%", border: 0, background: "transparent", padding: 0, textAlign: "left" }} onClick={() => setShowBuyerForm((value) => !value)}>
          <div style={{ minWidth: 0 }}>
            <h2 style={{ marginBottom: 3 }}><span className="cust-title-ico" aria-hidden="true">👤</span>Thông tin khách</h2>
            {!showBuyerForm && buyerSummary ? (
              <p className="muted buyer-summary">{buyerSummary}</p>
            ) : !showBuyerForm ? (
              <p className="muted">Vui lòng nhập đầy đủ thông tin nhận hàng. Tất cả các trường địa chỉ đều bắt buộc.</p>
            ) : null}
          </div>
          <span className="status available">{showBuyerForm ? "Ẩn" : buyerSummary ? "Sửa" : "Nhập"}</span>
        </button>
        {showBuyerForm && (
          <div className="form-grid customer-form-grid cust-form" style={{ marginTop: 12 }}>
            <div className="cust-note">📍 Vui lòng nhập đầy đủ thông tin nhận hàng. Tất cả các trường địa chỉ đều bắt buộc.</div>
            <div className="cust-field"><span className="cust-fi" aria-hidden="true">📸</span><input id="buyer-ig" className="input" value={buyerIg} onChange={(event) => setBuyerIg(event.target.value)} placeholder="Tên IG *" required /></div>
            <div className="cust-field"><span className="cust-fi" aria-hidden="true">🙂</span><input id="buyer-name" className="input" value={buyerFullName} onChange={(event) => setBuyerFullName(event.target.value)} placeholder="Họ tên *" required /></div>
            <div className="cust-field cust-full"><span className="cust-fi" aria-hidden="true">📞</span><input id="buyer-phone" className="input" value={buyerPhone} onChange={(event) => setBuyerPhone(event.target.value)} placeholder="SĐT *" inputMode="tel" required />{phoneError && <p className="field-error">{phoneError}</p>}</div>
            <div className="cust-field cust-full">
              <span className="cust-fi" aria-hidden="true">🗺️</span>
              <select id="buyer-province" className="input" value={selectedProvinceCode} onChange={handleProvinceChange} required disabled={addressOptionsLoading && !addressOptions.provinces.length}>
                <option value="">Chọn Tỉnh/Thành phố *</option>
                {addressOptions.provinces.map((province) => <option key={province.code} value={province.code}>{province.name}</option>)}
              </select>
            </div>
            <div className="cust-field cust-full">
              <span className="cust-fi" aria-hidden="true">📍</span>
              <select id="buyer-district" className="input" value={selectedDistrictCode} onChange={handleDistrictChange} required disabled={!selectedProvinceCode || addressOptionsLoading}>
                <option value="">Chọn Quận/Huyện *</option>
                {addressOptions.districts.map((district) => <option key={district.code} value={district.code}>{district.name}</option>)}
              </select>
            </div>
            <div className="cust-field cust-full">
              <span className="cust-fi" aria-hidden="true">📍</span>
              <select id="buyer-ward" className="input" value={selectedWardCode} onChange={handleWardChange} required disabled={!selectedDistrictCode || addressOptionsLoading}>
                <option value="">Chọn Phường/Xã *</option>
                {addressOptions.wards.map((ward) => <option key={ward.code} value={ward.code}>{ward.name}</option>)}
              </select>
              {addressOptionsError && <p className="field-error">{addressOptionsError}</p>}
              {addressError && <p className="field-error">{addressError}</p>}
            </div>
            <div className="cust-field cust-full"><span className="cust-fi" aria-hidden="true">🏠</span><input id="buyer-address" className="input" value={buyerAddress} onChange={(event) => setBuyerAddress(event.target.value)} placeholder="Địa chỉ chi tiết (số nhà, tên đường) *" required /></div>
            <button type="button" className="btn cust-save" onClick={() => (buyerSummary ? setShowBuyerForm(false) : goToBuyerForm())}>✓ Lưu thông tin</button>
          </div>
        )}
      </section>}

      {continuePaymentOrder && (
        <section className="continue-payment-box cpb" style={{ order: 0 }}>
          <div className="cpb-top">
            <div className="ord-id pay"><small>ID</small><b>{continuePaymentOrder.productCode}</b></div>
            <div className="cpb-info">
              <span className="ord-chip pay">⏳ Đang chờ thanh toán</span>
              <p className="customer-order-money">{money(continuePaymentOrder.amount)}</p>
              <small>Hoàn tất chuyển khoản để giữ sản phẩm.</small>
            </div>
          </div>
          <div className="cpb-actions">
            <button className="btn payment-cancel-btn" onClick={() => onCancelContinuePayment?.(continuePaymentOrder)}>✕ Hủy đơn</button>
            <button className="btn cpb-go" onClick={onContinuePayment}>💳 Tiếp tục thanh toán</button>
          </div>
        </section>
      )}

      {shopTab === "orders" && <section className="card customer-orders-card shop-tab-panel" style={{ order: 3 }}>
        <div className="between customer-orders-top">
          <div className="ord-head" style={{ minWidth: 0 }}>
            <span className="shop-head-ico" style={{ background: "#fff1e0" }} aria-hidden="true">📦</span>
            <div style={{ minWidth: 0 }}>
            <b style={{ fontSize: 18 }}>Đơn của bạn</b>
            <p className="muted" style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {!hasBuyerPhone ? "Nhập đúng SĐT để xem đơn của bạn" : "Theo dõi trạng thái đơn hàng của bạn tại đây"}
            </p>
            </div>
            {hasBuyerPhone && (
              <div className="customer-orders-summary">
                <span className="customer-orders-chip waiting">Chờ xác nhận: {waitingConfirmOrders.length}</span>
                <span className="customer-orders-chip done">Đã chốt: {closedOrders.length}</span>
              </div>
            )}
          </div>
        </div>
        {(
          <div style={{ marginTop: 10 }}>
            {!hasBuyerPhone ? (
              <p className="muted">Nhập đúng SĐT để xem đơn của bạn.</p>
            ) : (
              <>
                <div className="customer-order-section waiting">
                  <div className="customer-order-section-title">
                    <b>⏳ Đơn chờ xác nhận</b>
                    <span className="customer-order-count">{waitingConfirmOrders.length} đơn</span>
                  </div>
                  {waitingConfirmOrders.length ? (
                    waitingConfirmOrders.map((order) => (
                      <div key={order.id} className="customer-order-item">
                        <div className="ord-id waiting"><small>ID</small><b>{order.productCode}</b></div>
                        <div className="ord-info"><p className="customer-order-money">{money(order.amount)}</p><span className="ord-chip waiting">⏳ Shop đang kiểm tra chuyển khoản</span></div>
                      </div>
                    ))
                  ) : (
                    <p className="muted">Chưa có đơn nào đang chờ xác nhận.</p>
                  )}
                </div>

                <div className="customer-order-section done">
                  <div className="customer-order-section-title">
                    <b>✅ Đơn đã chốt</b>
                    <span className="customer-order-count">{closedOrders.length} đơn</span>
                  </div>
                  {closedOrders.some((order) => order.trackingCode) ? (
                    <TrackingCode code={closedOrders.find((order) => order.trackingCode).trackingCode} />
                  ) : closedOrders.length > 0 && (
                    <div className="trk-pending">
                      <span className="trk-pending-ico" aria-hidden="true">{closedOrders.every((order) => order.packed) ? "📦" : "🕒"}</span>
                      <p>{closedOrders.every((order) => order.packed)
                        ? "Shop đã đóng hàng, đang chờ mã vận chuyển. Mã sẽ hiện ở đây khi có."
                        : "Shop chưa đóng hàng nên chưa có mã vận chuyển. Mã sẽ hiện ở đây khi shop gửi hàng."}</p>
                    </div>
                  )}
                  {closedOrders.length ? (
                    closedOrders.map((order) => (
                      <div key={order.id} className="customer-order-item">
                        <div className={order.packed ? "ord-id done" : "ord-id"}><small>ID</small><b>{order.productCode}</b></div>
                        <div className="ord-info"><p className="customer-order-money">{money(order.amount)}</p><span className={order.packed ? "ord-chip done" : "ord-chip"}>{order.packed ? "📦" : "🛍️"} {statusLabel(order.packed ? "packed" : "unpacked")}</span></div>
                      </div>
                    ))
                  ) : (
                    <p className="muted">Chưa có đơn đã chốt theo SĐT này.</p>
                  )}
                </div>
              </>
            )}
          </div>
        )}
      </section>}

      <section className="card shop-search-card" style={{ order: 1 }}>
        <div className="section-head shop-head" style={{ marginBottom: 10 }}>
          <div className="shop-head-ico" aria-hidden="true">🔎</div>
          <div>
            <h2 className="section-title">Tìm sản phẩm</h2>
            <p className="section-subtitle">Nhập chính xác số ID ghi trên sản phẩm</p>
          </div>
        </div>
        <div className="row" style={{ marginBottom: 12 }}><div className="search-box"><SearchIcon /><input id="shop-search-input" className="input search-input" value={search} onChange={(event) => setSearch(event.target.value.replace(/\D/g, ""))} placeholder="Tìm chính xác ID sản phẩm, ví dụ 1..." inputMode="numeric" /></div>{search && <button className="btn secondary small" onClick={() => setSearch("")}>Xóa</button>}</div>
        <div className="grid-products">
          {pagedProducts.map((product) => {
            const displayStatus = getDisplayProductStatus(product);
            const canBuy = displayStatus === "available";
            const isBuyingThis = buyingProductId === product.id;
            const isBuyingOther = Boolean(buyingProductId) && !isBuyingThis;
            return (
              <ProductCardItem
                key={product.id}
                product={product}
                displayStatus={displayStatus}
                canBuy={canBuy}
                isBuyingThis={isBuyingThis}
                isBuyingOther={isBuyingOther}
                isBuying={Boolean(buyingProductId)}
                onBuy={() => handleBuy(product)}
              />
            );
          })}
        </div>
        {productLoading && <p className="muted">Đang tải sản phẩm...</p>}
        {!productLoading && sortedProducts.length === 0 && (search ? (
          <div className="empty-state shop-empty">
            <div className="shop-empty-icon" aria-hidden="true">🔍</div>
            <b>Không thấy sản phẩm ID {search}</b>
            <p className="muted">Kiểm tra lại số ID hoặc nhắn shop để được hỗ trợ nhé.</p>
          </div>
        ) : (
          <ol className="shop-steps">
            <li className="clickable">
              <button type="button" className="shop-step-btn" onClick={goToBuyerForm}>
                <span>1</span><div><b>Nhập thông tin nhận hàng</b><p>Điền tên, SĐT và địa chỉ nhận hàng.</p></div><i aria-hidden="true">›</i>
              </button>
            </li>
            <li className="clickable">
              <button type="button" className="shop-step-btn" onClick={goToSearch}>
                <span>2</span><div><b>Tìm ID &amp; bấm Mua</b><p>Sản phẩm được giữ cho bạn trong thời gian thanh toán.</p></div><i aria-hidden="true">›</i>
              </button>
            </li>
            <li><span>3</span><div><b>Quét QR chuyển khoản</b><p>Chuyển xong bấm “Đã thanh toán” và gửi bill qua IG.</p></div></li>
          </ol>
        ))}
        {!search && (productPage > 1 || productHasNextPage) && <Pager page={productPage} hasNext={productHasNextPage} loading={productLoading} onPrev={onProductPrevPage} onNext={onProductNextPage} />}
      </section>
    </div>
  );
}

function PaymentView({ activeOrders, selectedOrder, selectedOrderId, setSelectedOrderId, now, handleConfirmTransferred, handleDownloadQr, handleCancelOrder, onGoHome }) {
  const [expiredNoticeOrder, setExpiredNoticeOrder] = useState(null);
  const [cancelNoticeOrder, setCancelNoticeOrder] = useState(null);

  useEffect(() => { if (!selectedOrder && activeOrders.length === 1) setSelectedOrderId(activeOrders[0].id); }, [activeOrders, selectedOrder, setSelectedOrderId]);

  const orderToShow = selectedOrder || activeOrders[0] || null;
  const secondsLeft = orderToShow ? Math.ceil(((orderToShow.expiredAt || now) - now) / 1000) : 0;
  const isPaymentExpired = Boolean(orderToShow && ["customer_payment", "pending_payment", "expired"].includes(orderToShow.status) && orderToShow.expiredAt && secondsLeft <= 0);
  const isBeyondGrace = Boolean(orderToShow?.expiredAt && now > orderToShow.expiredAt + PAYMENT_EXPIRED_GRACE_MS);

  useEffect(() => { if (isPaymentExpired && orderToShow && expiredNoticeOrder?.id !== orderToShow.id) { setExpiredNoticeOrder(orderToShow); clearSavedPaymentOrderId(); } }, [isPaymentExpired, orderToShow, expiredNoticeOrder]);

  async function closeExpiredNotice() {
    const order = expiredNoticeOrder;
    clearSavedPaymentOrderId();
    if (order?.id === selectedOrderId) setSelectedOrderId("");
    setExpiredNoticeOrder(null);
    if (order) await handleCancelOrder(order);
    onGoHome?.();
  }
  async function confirmTransferredAfterExpired() { if (!expiredNoticeOrder || isBeyondGrace) return; await handleConfirmTransferred(expiredNoticeOrder); setExpiredNoticeOrder(null); setSelectedOrderId(""); clearSavedPaymentOrderId(); }
  async function confirmCancelPayment() { if (!cancelNoticeOrder) return; await handleCancelOrder(cancelNoticeOrder); setCancelNoticeOrder(null); setSelectedOrderId(""); clearSavedPaymentOrderId(); onGoHome?.(); }

  return (
    <div className="payment-view pay-page" style={{ display: "grid", gap: 14 }}>
      {expiredNoticeOrder && <div className="modal-backdrop"><div className="modal"><h2>Đã hết thời gian chuyển tiền</h2><p className="muted">Đơn <b>{expiredNoticeOrder.productCode}</b> đã quá thời gian thanh toán. Sản phẩm sẽ được mở lại nếu bạn chưa chuyển tiền.</p><p className="muted">Nếu bạn vừa chuyển khoản xong, hãy bấm “Tôi đã chuyển rồi” để gửi thông báo cho shop.</p><div className="row" style={{ justifyContent: "center", marginTop: 14, flexWrap: "wrap" }}><button className="btn secondary modal-home-btn" onClick={closeExpiredNotice}>Trang chủ</button><button className="btn payment-confirm-btn" disabled={isBeyondGrace} style={{ opacity: isBeyondGrace ? .55 : 1, cursor: isBeyondGrace ? "not-allowed" : "pointer" }} onClick={confirmTransferredAfterExpired}>Tôi đã chuyển rồi</button></div></div></div>}
      {cancelNoticeOrder && <div className="modal-backdrop"><div className="modal cancel-modal" role="dialog" aria-modal="true" aria-labelledby="cancel-title"><div className="cancel-icon" aria-hidden="true">!</div><h2 id="cancel-title" className="cancel-title">Hủy đơn này?</h2><p className="cancel-sub">Bạn đang hủy đơn của sản phẩm</p><div className="cancel-order"><div><span>ID sản phẩm</span><b>{cancelNoticeOrder.productCode}</b></div>{cancelNoticeOrder.amount ? <div><span>Số tiền</span><b>{money(cancelNoticeOrder.amount)}</b></div> : null}</div><p className="cancel-note">Sau khi hủy, sản phẩm sẽ được mở lại và người khác có thể mua. Nếu bạn đã chuyển khoản, đừng hủy đơn.</p><div className="cancel-actions"><button className="btn cancel-keep-btn" onClick={() => setCancelNoticeOrder(null)}>Giữ đơn</button><button className="btn cancel-confirm-btn" onClick={confirmCancelPayment}>Vẫn hủy đơn</button></div></div></div>}
      {orderToShow ? (
        <>
          <section className="payment-layout">
            <div className="card pay-card" style={{ padding: 16 }}>
              <div className="shop-head">
                <div className="shop-head-ico" style={{ background: "#e0f7ee" }} aria-hidden="true">💳</div>
                <div><h2 className="section-title" style={{ margin: 0 }}>Thông tin thanh toán</h2><p className="section-subtitle" style={{ margin: "2px 0 0" }}>Kiểm tra lại trước khi chuyển khoản</p></div>
              </div>
              <div className="pay-summary">
                <div className="ord-id pay"><small>ID</small><b>{orderToShow.productCode}</b></div>
                <div className="pay-summary-info"><small>Tổng cần chuyển</small><p>{money(orderToShow.amount)}</p></div>
              </div>
              <div className="payment-info">
                <InfoLine label="📞 SĐT" value={orderToShow.buyerPhone || "-"} />
                <InfoLine label="🏷️ Giá sản phẩm" value={money(orderToShow.productPrice)} />
                <InfoLine label="🚚 Phí ship" value={money(orderToShow.shippingFee)} />
                {Number(orderToShow.shippingFee || 0) > 0 && <p className="shipping-note">Đơn đầu tiên được cộng thêm 20.000đ phí ship.</p>}
                <InfoLine label="💰 Tổng cần chuyển" value={money(orderToShow.amount)} highlight copyValue={Number(orderToShow.amount || 0)} />
                <InfoLine label={`🏦 Số TK (${BANK_CONFIG.id})`} value={BANK_CONFIG.account} copyValue={BANK_CONFIG.account} />
                <InfoLine label="👤 Chủ TK" value={BANK_CONFIG.owner} />
                <InfoLine label="📝 Nội dung CK" value={createTransferContent(orderToShow)} copyValue={createTransferContent(orderToShow)} />
              </div>
            </div>
            <div className="qr-wrap">
              <img src={createVietQrUrl(orderToShow)} alt="Mã QR chuyển khoản" />
              <div className="qr-timer">⏱ {countdown(secondsLeft)}</div>
              <p className="qr-note">Vui lòng chuyển khoản trong thời gian mã QR có hiệu lực</p>
              <button type="button" className="btn secondary qr-save-btn" onClick={() => handleDownloadQr?.(orderToShow)}>⬇ Lưu QR về máy</button>
              {Number(orderToShow.shippingFee || 0) > 0 && <p className="shipping-note">Đơn đầu tiên được cộng thêm 20.000đ phí ship.</p>}
            </div>
          </section>
          <div className="payment-top-actions">
            <button className="btn payment-cancel-btn" disabled={isBeyondGrace} style={{ opacity: isBeyondGrace ? .55 : 1, cursor: isBeyondGrace ? "not-allowed" : "pointer" }} onClick={() => !isBeyondGrace && setCancelNoticeOrder(orderToShow)}>✕ Hủy</button>
            <button className="btn payment-confirm-btn" disabled={isBeyondGrace} style={{ opacity: isBeyondGrace ? .55 : 1, cursor: isBeyondGrace ? "not-allowed" : "pointer" }} onClick={() => !isBeyondGrace && handleConfirmTransferred(orderToShow)}>✓ Đã thanh toán</button>
          </div>
        </>
      ) : <section className="card"><p className="muted">Chưa có đơn đang chờ thanh toán.</p></section>}
    </div>
  );
}

function groupOrdersByPhone(orders) {
  const grouped = new Map();

  orders
    .filter((order) => order.status === "paid" && !order.isManualSold)
    .forEach((order) => {
      const phone = normalizePhone(order.buyerPhone || "khong-co-sdt");
      const current = grouped.get(phone) || {
        phone,
        buyerIg: order.buyerIg || "",
        buyerFullName: order.buyerFullName || "",
        buyerFullAddress: order.buyerFullAddress || order.buyerOldAddress || [order.buyerAddress, order.buyerWard, order.buyerDistrict, order.buyerProvince].filter(Boolean).join(", "),
        orders: [],
        totalAmount: 0,
        totalShippingFee: 0,
        packed: true,
        trackingCode: "",
        note: "",
      };

      current.buyerIg = current.buyerIg || order.buyerIg || "";
      current.buyerFullName = current.buyerFullName || order.buyerFullName || "";
      current.buyerFullAddress = current.buyerFullAddress || order.buyerFullAddress || order.buyerOldAddress || [order.buyerAddress, order.buyerWard, order.buyerDistrict, order.buyerProvince].filter(Boolean).join(", ");
      current.orders.push(order);
      current.totalAmount += Number(order.amount || 0);
      current.totalShippingFee += Number(order.shippingFee || 0);
      current.packed = current.packed && Boolean(order.packed);
      current.trackingCode = current.trackingCode || String(order.trackingCode || "").trim();
      current.note = current.note || String(order.packingNote || "").trim();
      grouped.set(phone, current);
    });

  return Array.from(grouped.values()).sort((a, b) => Number(a.packed) - Number(b.packed));
}

// Phân trang dùng chung: có totalPages thì hiện dãy số (1 2 … N), không có thì chỉ hiện trang hiện tại.
function Pager({ page, totalPages = 0, hasNext = false, loading = false, onPrev, onNext, onGo }) {
  const known = totalPages > 0;
  const items = [];
  if (known) {
    const wanted = new Set([1, totalPages, page - 1, page, page + 1]);
    if (totalPages <= 7) for (let i = 1; i <= totalPages; i += 1) wanted.add(i);
    const sorted = [...wanted].filter((n) => n >= 1 && n <= totalPages).sort((a, b) => a - b);
    sorted.forEach((n, index) => {
      if (index > 0 && n - sorted[index - 1] > 1) items.push({ gap: true, key: `gap-${n}` });
      items.push({ n, key: `p-${n}` });
    });
  }
  const atFirst = page <= 1 || loading;
  const atLast = known ? page >= totalPages : !hasNext || loading;
  return (
    <nav className="pager" aria-label="Phân trang">
      <button type="button" className="pager-btn pager-arrow" disabled={atFirst} onClick={onPrev} aria-label="Trang trước" title="Trang trước">‹</button>
      {known ? (
        items.map((item) => item.gap
          ? <span key={item.key} className="pager-gap" aria-hidden="true">…</span>
          : <button key={item.key} type="button" className={item.n === page ? "pager-btn pager-num active" : "pager-btn pager-num"} aria-current={item.n === page ? "page" : undefined} aria-label={`Trang ${item.n}`} disabled={loading} onClick={() => onGo && onGo(item.n)}>{item.n}</button>)
      ) : (
        <span className="pager-current">Trang <b>{page}</b></span>
      )}
      <button type="button" className="pager-btn pager-arrow" disabled={atLast} onClick={onNext} aria-label="Trang sau" title="Trang sau">›</button>
    </nav>
  );
}

function AdminTabBar({ adminScreen, setAdminScreen, activeCount, unpackedCount }) {
  return (
    <div className="admin-tabs" role="tablist" aria-label="Admin tabs">
      <button className={adminScreen === "main" ? "admin-tab active" : "admin-tab"} onClick={() => setAdminScreen("main")}>
        <span className="admin-tab-ico" aria-hidden="true">⚙️</span>Admin{activeCount > 0 && <span className="admin-badge">{activeCount}</span>}
      </button>
      <button className={adminScreen === "packing" ? "admin-tab active" : "admin-tab"} onClick={() => setAdminScreen("packing")}>
        <span className="admin-tab-ico" aria-hidden="true">📦</span>Đóng hàng{unpackedCount > 0 && <span className="admin-badge">{unpackedCount}</span>}
      </button>
    </div>
  );
}

function AdminProductCard({ product, handleEditProduct, handleSetProductStatus, handleDeleteProduct, showHolder = false, holder = null, now = Date.now() }) {
  const displayStatus = getDisplayProductStatus(product);
  return (
    <article className="card product-card admin-product-card">
      <div className="product-main">
        <p className="product-label">ID sản phẩm</p>
        <div className="product-code">{product.idCode}</div>
        <div className="product-price-status">
          <b>{money(product.price)}</b>
          <span className={statusClass(displayStatus)}>{statusLabel(displayStatus)}</span>
        </div>
      </div>
      {showHolder && (
        <div className="holder-box">
          {holder ? (
            <>
              <p className="holder-title">👤 Người đang giữ</p>
              <p><b>IG:</b> {holder.buyerIg || "-"}</p>
              {holder.expiredAt ? (() => {
                const left = Math.max(0, Math.ceil((holder.expiredAt - now) / 1000));
                const mm = String(Math.floor(left / 60)).padStart(2, "0");
                const ss = String(left % 60).padStart(2, "0");
                const endAt = new Date(holder.expiredAt).toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" });
                return (
                  <>
                    <p className={left === 0 ? "holder-count expired" : "holder-count"}>
                      {left === 0 ? "Đã hết thời gian giữ" : <>⏱ Còn <b>{mm}:{ss}</b></>}
                    </p>
                    <p className="holder-meta">Hết giữ lúc {endAt}</p>
                  </>
                );
              })() : null}
            </>
          ) : (
            <p className="holder-meta">Chưa tìm thấy đơn đang giữ sản phẩm này.</p>
          )}
        </div>
      )}
      <div className="admin-actions">
        <button className="icon-btn" title="Sửa" aria-label={`Sửa sản phẩm ${product.idCode}`} onClick={() => handleEditProduct(product)}>✎</button>
        {product.status === "sold" ? (
          <button className="icon-btn warning" title="Mở lại" aria-label={`Mở lại sản phẩm ${product.idCode}`} onClick={() => handleSetProductStatus(product, "available")}>↻</button>
        ) : (
          <>
            <button className="icon-btn success" title="Đánh dấu đã bán" aria-label={`Đánh dấu đã bán ${product.idCode}`} onClick={() => handleSetProductStatus(product, "sold")}>✓</button>
            {product.status !== "available" && (
              <button className="icon-btn warning" title="Mở lại" aria-label={`Mở lại sản phẩm ${product.idCode}`} onClick={() => handleSetProductStatus(product, "available")}>↻</button>
            )}
          </>
        )}
        <button className="icon-btn danger" title="Xóa" aria-label={`Xóa sản phẩm ${product.idCode}`} onClick={() => handleDeleteProduct(product)}>🗑</button>
      </div>
    </article>
  );
}

function AdminView({ adminUnlocked, pin, setPin, loginAdmin, products, holdOrders = [], activeOrders, closedOrders, showAdminClosedOrders, setShowAdminClosedOrders, productForm, setProductForm, handleAddProduct, handleDeleteProduct, handleEditProduct, cancelEditProduct, handleSetProductStatus, handleConfirmPaid, handleCancelOrder, settings, handleUpdatePaymentMinutes, adminProductSearch, setAdminProductSearch, adminStatusFilter, setAdminStatusFilter, productPage = 1, productHasNextPage = false, productLoading = false, onProductPrevPage, onProductNextPage, adminScreen, setAdminScreen, handleTogglePackedByPhone, requestDeletePackingOrder, requestDeleteAllPackingOrders, handleSaveTrackingCodes, handleSavePackingNote, requestDeleteAdminProducts, productStats = emptyProductStats(), rebuildProductStats }) {
  const adminKeyword = normalizeProductId(adminProductSearch);
  const packingOrders = useMemo(() => groupOrdersByPhone(closedOrders), [closedOrders]);
  const unpackedCount = packingOrders.filter((group) => !group.packed).length;

  const adminVisibleProducts = useMemo(() => {
    return [...products]
      .filter((product) => !adminKeyword || normalizeProductId(product.idCode) === adminKeyword)
      .filter((product) => {
        const displayStatus = getDisplayProductStatus(product);
        if (adminStatusFilter === "all") return true;
        if (adminStatusFilter === "available") return displayStatus === "available";
        if (adminStatusFilter === "reserved") return ["reserved", "customer_payment", "pending_payment", "waiting_confirm"].includes(displayStatus);
        if (adminStatusFilter === "sold") return displayStatus === "sold";
        if (adminStatusFilter === "pending_pay") return PENDING_PAYMENT_PRODUCT_STATUSES.includes(displayStatus);
        return true;
      })
      .sort((a, b) => getProductIdNumber(a.idCode) - getProductIdNumber(b.idCode));
  }, [products, adminKeyword, adminStatusFilter]);
  const isPendingPayView = adminStatusFilter === "pending_pay";
  // Một bộ đếm chung chạy trên trình duyệt, không đụng tới Firebase.
  const [now, setNow] = useState(() => Date.now());
  const [showConfirmPopup, setShowConfirmPopup] = useState(false);
  useEffect(() => {
    if (!showConfirmPopup) return undefined;
    const onKey = (event) => { if (event.key === "Escape") setShowConfirmPopup(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [showConfirmPopup]);
  useEffect(() => {
    if (!isPendingPayView) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [isPendingPayView]);
  const holderByProductId = useMemo(() => {
    const map = new Map();
    [...holdOrders]
      .sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0))
      .forEach((order) => map.set(order.productId, order));
    return map;
  }, [holdOrders]);

  const pagedAdminProducts = adminVisibleProducts;

  if (!adminUnlocked) {
    return (
      <section className="card" style={{ maxWidth: 460, margin: "0 auto" }}>
        <h2>Admin</h2>
        <p className="muted">Nhập mã PIN để vào quản lý. Mã demo: 123456</p>
        <input className="input" type="password" value={pin} onChange={(event) => setPin(event.target.value)} placeholder="Mã admin" onKeyDown={(event) => event.key === "Enter" && loginAdmin()} />
        <button className="btn" style={{ marginTop: 10, width: "100%" }} onClick={loginAdmin}>Vào admin</button>
      </section>
    );
  }

  return (
    <div style={{ display: "grid", gap: 12 }}>
      <div className="admin-tabs-row">
        <AdminTabBar adminScreen={adminScreen} setAdminScreen={setAdminScreen} activeCount={activeOrders.length} unpackedCount={unpackedCount} />
        {adminScreen === "main" && (
          <button type="button" className="btn secondary admin-sync-btn" title="Quét lại toàn bộ sản phẩm và cập nhật stats/main" aria-label="Đồng bộ sản phẩm" onClick={rebuildProductStats}>Đồng bộ</button>
        )}
      </div>

      {adminScreen === "packing" ? (
        <PackingView packingOrders={packingOrders} onTogglePacked={handleTogglePackedByPhone} onRequestDeleteOrder={requestDeletePackingOrder} onRequestDeleteAll={requestDeleteAllPackingOrders} onSaveTrackingCodes={handleSaveTrackingCodes} onSaveNote={handleSavePackingNote} />
      ) : adminScreen === "confirming" ? (
        <AdminConfirmOrdersView
          activeOrders={activeOrders}
          onBack={() => setAdminScreen("main")}
          handleConfirmPaid={handleConfirmPaid}
          handleCancelOrder={handleCancelOrder}
        />
      ) : (
        <>
          <div className="admin-stats-row">
            <div className="admin-stat"><span className="admin-stat-ico" aria-hidden="true">🗂️</span><p className="admin-stat-label">Tổng sản phẩm</p><p className="admin-stat-value">{Number(productStats.totalProducts || 0)}</p></div>
            <div className="admin-stat"><span className="admin-stat-ico" aria-hidden="true">🛍️</span><p className="admin-stat-label">Còn hàng</p><p className="admin-stat-value">{Number(productStats.availableProducts || 0)}</p></div>
            <div className="admin-stat"><span className="admin-stat-ico" aria-hidden="true">⏳</span><p className="admin-stat-label">Chờ xác nhận</p><p className="admin-stat-value">{activeOrders.length}</p></div>
            <div className="admin-stat"><span className="admin-stat-ico" aria-hidden="true">✅</span><p className="admin-stat-label">Đã bán</p><p className="admin-stat-value">{Number(productStats.soldProducts || 0)}</p></div>
          </div>

          <section className="card admin-addbar">
            <div className="admin-addbar-title">
              <h2 className="section-title">{productForm.editingId ? "Sửa sản phẩm" : "Thêm sản phẩm"}</h2>
              <p className="section-subtitle">
                ID chỉ nhập số · giá nhập 120 = 120.000đ
                {productForm.price && <b className="admin-addbar-preview"> → {money(Number(productForm.price || 0) * 1000)}</b>}
              </p>
            </div>
            <form className="admin-addbar-form" onSubmit={handleAddProduct}>
              <input className="input" value={productForm.idCode} onChange={(event) => setProductForm({ ...productForm, idCode: event.target.value.replace(/\D/g, "") })} placeholder="ID sản phẩm: 001" inputMode="numeric" />
              <input className="input" value={productForm.price} onChange={(event) => setProductForm({ ...productForm, price: event.target.value.replace(/\D/g, "") })} placeholder="Giá: nhập 120 = 120.000đ" type="text" inputMode="numeric" />
              <div className="admin-compact-setting">
                <label className="muted">Giữ đơn</label>
                <input className="input" type="number" min="1" max="30" value={settings.paymentMinutes} onChange={(event) => handleUpdatePaymentMinutes(event.target.value)} />
                <span className="muted">phút</span>
              </div>
              <button className="btn">{productForm.editingId ? "Lưu" : "＋ Thêm"}</button>
              {productForm.editingId && <button type="button" className="btn secondary" onClick={cancelEditProduct}>Hủy sửa</button>}
            </form>
          </section>

          <button type="button" className={activeOrders.length > 0 ? "admin-fab has-orders" : "admin-fab"} title="Đơn đang chờ xác nhận" aria-label={`Đơn đang chờ xác nhận: ${activeOrders.length}`} onClick={() => setShowConfirmPopup(true)}>
            <span aria-hidden="true">🔔</span>
            <b className="admin-fab-badge">{activeOrders.length}</b>
            <span className="admin-fab-tip">Đơn chờ xác nhận</span>
          </button>

          {showConfirmPopup && (
            <div className="admin-popup-scrim" onClick={() => setShowConfirmPopup(false)}>
              <div className="admin-popup" role="dialog" aria-modal="true" aria-label="Đơn cần xác nhận" onClick={(event) => event.stopPropagation()}>
                <button type="button" className="admin-popup-x" title="Đóng" aria-label="Đóng" onClick={() => setShowConfirmPopup(false)}>✕</button>
                <div className="admin-popup-scroll">
                  <AdminConfirmOrdersView
                    activeOrders={activeOrders}
                    onBack={() => setShowConfirmPopup(false)}
                    backLabel={null}
                    handleConfirmPaid={handleConfirmPaid}
                    handleCancelOrder={handleCancelOrder}
                  />
                </div>
              </div>
            </div>
          )}

          <div className="admin-main-grid">
            <div style={{ display: "grid", gap: 14 }}>
              <section className="card">
                <div className="between" style={{ marginBottom: 10 }}>
                  <h2 style={{ margin: 0 }}>Sản phẩm</h2>
                  {/* Luôn hiển thị; bấm sẽ hỏi xác nhận rồi xóa TOÀN BỘ sản phẩm */}
                  <button className="btn danger small" onClick={() => requestDeleteAdminProducts?.()}>Xóa tất cả</button>
                </div>
                <div className="admin-filter-pills" role="group" aria-label="Lọc sản phẩm">
                  <button type="button" className={!isPendingPayView ? "filter-pill active" : "filter-pill"} onClick={() => setAdminStatusFilter("all")}>Tìm theo ID</button>
                  <button type="button" className={isPendingPayView ? "filter-pill active" : "filter-pill"} onClick={() => setAdminStatusFilter("pending_pay")}>
                    ⏳ Chờ thanh toán{isPendingPayView && !productLoading && adminVisibleProducts.length > 0 && <span className="admin-badge">{adminVisibleProducts.length}</span>}
                  </button>
                </div>
                <div className="admin-product-toolbar">
                  <div className="search-box">
                    <SearchIcon />
                    <input className="input search-input" value={adminProductSearch} onChange={(event) => setAdminProductSearch(event.target.value.replace(/\D/g, ""))} placeholder={isPendingPayView ? "Lọc theo ID trong danh sách chờ thanh toán..." : "Nhập chính xác ID sản phẩm..."} inputMode="numeric" />
                  </div>
                  {adminProductSearch && <button className="btn secondary small" onClick={() => setAdminProductSearch("")}>Xóa</button>}
                </div>
                {productLoading && <p className="muted">Đang tải sản phẩm...</p>}
                <div className={isPendingPayView ? "grid-products pending-pay-grid" : "grid-products"}>
                  {pagedAdminProducts.map((product) => (
                    <AdminProductCard key={product.id} showHolder={isPendingPayView} now={now} holder={isPendingPayView ? holderByProductId.get(product.id) || null : null} product={product} handleEditProduct={handleEditProduct} handleSetProductStatus={handleSetProductStatus} handleDeleteProduct={handleDeleteProduct} />
                  ))}
                </div>
                {adminVisibleProducts.length === 0 && !productLoading && <p className="empty-state">{isPendingPayView ? (adminKeyword ? `Không có sản phẩm ID ${adminKeyword} đang chờ thanh toán.` : "Hiện không có sản phẩm nào đang chờ thanh toán.") : "Không tìm thấy sản phẩm phù hợp."}</p>}
                {(productPage > 1 || productHasNextPage || productLoading) && (
                  <Pager page={productPage} hasNext={productHasNextPage} loading={productLoading} onPrev={onProductPrevPage} onNext={onProductNextPage} />
                )}
              </section>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function AdminConfirmOrdersView({ activeOrders, onBack, backLabel = "← Quay lại", handleConfirmPaid, handleCancelOrder }) {
  const [query, setQuery] = useState("");
  const [cancelTarget, setCancelTarget] = useState(null);
  const keyword = query.trim();
  const numericKeyword = normalizeProductId(keyword);

  function confirmCancel() {
    const order = cancelTarget;
    setCancelTarget(null);
    if (order) handleCancelOrder(order);
  }

  const visibleOrders = useMemo(() => {
    return activeOrders.filter((order) => {
      if (!keyword) return true;

      if (isNumericSearch(keyword)) {
        return normalizeProductId(order.productCode) === numericKeyword;
      }

      return String(order.buyerFullName || "")
        .toLowerCase()
        .includes(keyword.toLowerCase());
    });
  }, [activeOrders, keyword, numericKeyword]);

  return (
    <section className="card cfm">
      <div className="cfm-head">
        <div className="cfm-bell" aria-hidden="true">🔔</div>
        <div className="cfm-head-text">
          <h2 className="section-title">Đơn cần xác nhận</h2>
          <p className="section-subtitle">Các đơn khách đã bấm “Đã thanh toán” — đối chiếu chuyển khoản rồi xác nhận.</p>
        </div>
        {backLabel !== null && <button className="btn secondary small cfm-close" onClick={onBack}>{backLabel}</button>}
      </div>

      <div className="admin-confirm-toolbar">
        <div className="search-box">
          <SearchIcon />
          <input
            className="input search-input"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Nhập chính xác ID hoặc tên người mua..."
          />
        </div>
        {query && <button className="btn secondary small" onClick={() => setQuery("")}>Xóa</button>}
        <span className="status waiting">⏳ {visibleOrders.length}/{activeOrders.length} đơn</span>
      </div>

      {visibleOrders.length === 0 ? (
        <div className="cfm-empty"><span aria-hidden="true">🎉</span>Không có đơn chờ xác nhận phù hợp.</div>
      ) : (
        visibleOrders.map((order) => (
          <article key={order.id} className="admin-confirm-card cfm-card">
            <div className="cfm-id" aria-label={`ID sản phẩm ${order.productCode}`}>
              <small>ID</small>
              <b>{order.productCode}</b>
            </div>
            <div className="cfm-body">
              <div className="cfm-line"><span className="cfm-ico" aria-hidden="true">📸</span><b>{order.buyerIg || "-"}</b></div>
              <div className="cfm-line"><span className="cfm-ico" aria-hidden="true">📞</span><b>{order.buyerPhone || "-"}</b></div>
              {Number(order.shippingFee || 0) > 0 ? (
                <span className="cfm-ship has">🚚 Có phí ship · {money(order.shippingFee)}</span>
              ) : (
                <span className="cfm-ship none">📦 Không có phí ship</span>
              )}
            </div>
            <div className="cfm-side">
              <span className="cfm-amount">{money(order.amount)}</span>
              <div className="cfm-actions">
                <button className="btn danger small" title="Hủy đơn" onClick={() => setCancelTarget(order)}>✕ Hủy</button>
                <button className="btn success small" onClick={() => handleConfirmPaid(order)}>✓ Đã nhận tiền</button>
              </div>
            </div>
          </article>
        ))
      )}

      {cancelTarget && createPortal(
        <div className="cfm-dialog-scrim" onClick={() => setCancelTarget(null)}>
          <div className="cfm-dialog" role="alertdialog" aria-modal="true" aria-label="Xác nhận hủy đơn" onClick={(event) => event.stopPropagation()}>
            <div className="cfm-dialog-ico" aria-hidden="true">⚠️</div>
            <h3>Hủy đơn này?</h3>
            <p>Đơn của <b>{cancelTarget.buyerIg || cancelTarget.buyerPhone || "khách"}</b> cho sản phẩm <b>#{cancelTarget.productCode}</b> ({money(cancelTarget.amount)}) sẽ bị hủy và sản phẩm được mở bán lại.</p>
            <div className="cfm-dialog-actions">
              <button type="button" className="btn secondary" autoFocus onClick={() => setCancelTarget(null)}>Không, giữ đơn</button>
              <button type="button" className="btn danger" onClick={confirmCancel}>✕ Hủy đơn</button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </section>
  );
}

// Cột Tỉnh trong Excel: bỏ chữ "Tỉnh", riêng Hồ Chí Minh ghi là "TP Hồ Chí Minh".
function formatProvinceForExcel(value) {
  const name = String(value || "").normalize("NFC").replace(/\s+/g, " ").trim();
  if (!name) return "";
  if (/^(thành phố|tp\.?)?\s*(hồ chí minh|hcm|tp\.?\s*hcm)$/i.test(name)) return "TP Hồ Chí Minh";
  return name.replace(/^tỉnh\s+/i, "");
}

function createShippingExcelRows(groups) {
  return groups.map((group) => {
    const firstOrder = Array.isArray(group.orders)
      ? group.orders[0] || {}
      : {};

    // Địa chỉ chi tiết
    const detailAddress =
      firstOrder.buyerAddress ||
      "";

    // Xã / Phường
    const ward =
      firstOrder.buyerWard ||
      "";

    // Quận / Huyện
    const district =
      firstOrder.buyerDistrict ||
      "";

    // Tỉnh / Thành phố
    const province = formatProvinceForExcel(firstOrder.buyerProvince);

    // Giữ đúng 25 cột của file mẫu
    // B: Tên
    // C: SĐT
    // D: Tỉnh/Thành phố
    // E: Quận/Huyện
    // F: Xã/Phường
    // G: Địa chỉ chi tiết
    return [
      "",                                      // A
      group.buyerFullName || firstOrder.buyerFullName || "", // B
      group.phone || firstOrder.buyerPhone || "",            // C
      province,                                // D
      district,                                // E
      ward,                                    // F
      detailAddress,                           // G
      "",                                      // H
      "",                                      // I
      "",                                      // J
      "",                                      // K
      "",                                      // L
      "",                                      // M
      "",                                      // N
      "",                                      // O
      "",                                      // P
      "",                                      // Q
      "",                                      // R
      "",                                      // S
      "",                                      // T
      "",                                      // U
      "",                                      // V
      "",                                      // W
      "",                                      // X
      "",                                      // Y
    ];
  });
}

async function downloadShippingExcel(groups) {
  if (!groups.length) return false;

  let workbook;
  try {
    const response = await fetch("/shipping-template.xlsx", { cache: "no-store" });
    if (!response.ok) throw new Error(`Không tải được template: ${response.status}`);
    const templateBuffer = await response.arrayBuffer();
    workbook = XLSX.read(templateBuffer, { type: "array", cellStyles: true });
  } catch (error) {
    console.warn("Không đọc được shipping-template.xlsx, tạo workbook dự phòng:", error);
    workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      workbook,
      XLSX.utils.aoa_to_sheet([SHIPPING_TEMPLATE_HEADERS]),
      "Tạo đơn"
    );
  }

  let orderSheet = workbook.Sheets["Tạo đơn"];
  if (!orderSheet) {
    orderSheet = XLSX.utils.aoa_to_sheet([SHIPPING_TEMPLATE_HEADERS]);
    XLSX.utils.book_append_sheet(workbook, orderSheet, "Tạo đơn");
  }

  const exportRows = createShippingExcelRows(groups);
  XLSX.utils.sheet_add_aoa(orderSheet, exportRows, { origin: "A2" });
  orderSheet["!cols"] = orderSheet["!cols"] || [
    { wch: 18 }, { wch: 24 }, { wch: 15 }, { wch: 20 }, { wch: 20 },
    { wch: 20 }, { wch: 38 }, { wch: 24 }, { wch: 14 }, { wch: 24 },
    { wch: 14 }, { wch: 14 }, { wch: 16 }, { wch: 12 }, { wch: 12 },
    { wch: 12 }, { wch: 18 }, { wch: 16 }, { wch: 20 }, { wch: 18 },
    { wch: 28 }, { wch: 28 }, { wch: 24 }, { wch: 16 }, { wch: 16 },
  ];

  const dateText = new Date().toISOString().slice(0, 10);
  XLSX.writeFile(workbook, `don-dong-hang-${dateText}.xlsx`, { compression: true });
  return true;
}

function TrackingCode({ code }) {
  const [copied, setCopied] = useState(false);
  async function handleCopy() {
    if (await copyText(code)) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }
  }
  return (
    <span className="trk-code">
      <span className="trk-code-ico" aria-hidden="true">🚚</span>
      <span className="trk-code-text"><small>Mã vận chuyển</small><b>{code}</b></span>
      <button type="button" className="trk-code-copy" onClick={handleCopy}>{copied ? "✓ Copied" : "Copy"}</button>
    </span>
  );
}

function TrackingModal({ onClose, onSave, initialPhone = "" }) {
  const [phone, setPhone] = useState(initialPhone);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);

  useEffect(() => {
    const onKey = (event) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  function showResult(res, extra = "") {
    if (res.error) return setResult({ type: "error", text: "Không lưu được, thử lại nhé." });
    const lines = [];
    if (res.updated) lines.push(`✓ Đã gán mã vận chuyển cho ${res.updated} khách.${extra}`);
    if (res.notFound.length) lines.push(`Không thấy đơn đã thanh toán của ${res.notFound.length} SĐT: ${res.notFound.slice(0, 8).join(", ")}${res.notFound.length > 8 ? "…" : ""}`);
    if (!lines.length) lines.push("Không có dòng hợp lệ để lưu.");
    setResult({ type: res.updated ? (res.notFound.length ? "warn" : "ok") : "error", text: lines.join("\n") });
  }

  async function handleAdd(event) {
    event.preventDefault();
    if (!phone.trim() || !code.trim()) return setResult({ type: "error", text: "Nhập đủ số điện thoại và mã vận chuyển." });
    setBusy(true);
    const res = await onSave([{ phone, code }]);
    setBusy(false);
    showResult(res);
    if (res.updated) { setPhone(""); setCode(""); }
  }

  async function handleFile(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setBusy(true);
    try {
      const workbook = XLSX.read(await file.arrayBuffer(), { type: "array" });
      const sheet = workbook.Sheets[workbook.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: "" });
      const entries = parseTrackingRows(rows);
      if (!entries.length) {
        setResult({ type: "error", text: "Không đọc được dòng nào. File cần có mã vận đơn (cột A) và số điện thoại (cột N), hoặc 2 cột Số điện thoại, Mã vận chuyển." });
      } else {
        const res = await onSave(entries);
        showResult(res, ` (đọc ${entries.length} dòng)`);
      }
    } catch (error) {
      console.error("Lỗi đọc file mã vận chuyển:", error);
      setResult({ type: "error", text: "Không đọc được file. Hãy dùng file .xlsx, .xls hoặc .csv." });
    }
    setBusy(false);
  }

  function handleTemplate() {
    const sheet = XLSX.utils.aoa_to_sheet([["Số điện thoại", "Mã vận chuyển"], ["0901234567", "SPXVN0123456789"], ["0912345678", "GHN9XYZ12345"]]);
    sheet["!cols"] = [{ wch: 18 }, { wch: 26 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sheet, "Mã vận chuyển");
    XLSX.writeFile(wb, "mau-ma-van-chuyen.xlsx");
  }

  return createPortal(
    <div className="cfm-dialog-scrim trk-scrim" onClick={onClose} role="presentation">
      <div className="trk-dialog" role="dialog" aria-modal="true" aria-labelledby="trk-title" onClick={(event) => event.stopPropagation()}>
        <button type="button" className="trk-x" onClick={onClose} aria-label="Đóng">✕</button>
        <div className="trk-head">
          <span className="trk-head-ico" aria-hidden="true">🚚</span>
          <div><h2 id="trk-title">Mã vận chuyển</h2><p>Khách sẽ thấy mã này ở mục “Đơn của bạn”.</p></div>
        </div>

        <form className="trk-section" onSubmit={handleAdd}>
          <b className="trk-label">✍️ Nhập tay</b>
          <div className="trk-fields">
            <input className="input" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="Số điện thoại khách" inputMode="tel" />
            <input className="input" value={code} onChange={(e) => setCode(e.target.value)} placeholder="Mã vận chuyển" />
            <button className="btn trk-add" type="submit" disabled={busy}>＋ Thêm</button>
          </div>
        </form>

        <div className="trk-section">
          <b className="trk-label">📄 Tải file Excel</b>
          <div className="trk-file-row">
            <label className={busy ? "btn trk-upload disabled" : "btn trk-upload"}>
              ⬆ Chọn file Excel
              <input type="file" accept=".xlsx,.xls,.csv" onChange={handleFile} disabled={busy} hidden />
            </label>
            <button type="button" className="btn secondary trk-template" onClick={handleTemplate}>⬇ Tải file mẫu</button>
          </div>
        </div>

        {result && <div className={`trk-result ${result.type}`}>{result.text}</div>}
      </div>
    </div>,
    document.body
  );
}

function NoteModal({ group, onClose, onSave }) {
  const [text, setText] = useState(group.note || "");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const onKey = (event) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function submit(value) {
    setBusy(true);
    const ok = await onSave(group.phone, value);
    setBusy(false);
    if (ok) onClose();
  }

  return createPortal(
    <div className="cfm-dialog-scrim trk-scrim" onClick={onClose} role="presentation">
      <div className="trk-dialog" role="dialog" aria-modal="true" aria-labelledby="note-title" onClick={(event) => event.stopPropagation()}>
        <button type="button" className="trk-x" onClick={onClose} aria-label="Đóng">✕</button>
        <div className="trk-head">
          <span className="trk-head-ico note-head-ico" aria-hidden="true">📝</span>
          <div><h2 id="note-title">Ghi chú đơn</h2><p>{group.buyerIg || group.buyerFullName || group.phone} · chỉ admin thấy.</p></div>
        </div>
        <form className="trk-section" onSubmit={(event) => { event.preventDefault(); submit(text); }}>
          <textarea className="input note-area" value={text} onChange={(event) => setText(event.target.value)} placeholder="Ví dụ: khách dặn gói riêng, giao giờ hành chính…" rows={5} maxLength={500} autoFocus />
          <div className="note-actions">
            {group.note && <button type="button" className="btn secondary" disabled={busy} onClick={() => submit("")}>Xóa ghi chú</button>}
            <button type="submit" className="btn trk-add" disabled={busy}>Lưu ghi chú</button>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
}

function PackingView({ packingOrders, onTogglePacked, onRequestDeleteOrder, onRequestDeleteAll, onSaveTrackingCodes, onSaveNote }) {
  const [showTracking, setShowTracking] = useState(false);
  const [noteKey, setNoteKey] = useState(null);
  const [trackingPrefill, setTrackingPrefill] = useState("");
  const [query, setQuery] = useState("");
  const [packingFilter, setPackingFilter] = useState("all");
  const [filterOpen, setFilterOpen] = useState(false);
  const [packingPage, setPackingPage] = useState(1);
  const [copiedPhone, setCopiedPhone] = useState("");

  const totalProducts = packingOrders.reduce((sum, group) => sum + group.orders.length, 0);
  const allPackingOrderItems = packingOrders.flatMap((group) => group.orders);
  const unpackedCount = packingOrders.filter((group) => !group.packed).length;
  const packedCount = packingOrders.length - unpackedCount;
  const noTrackingCount = packingOrders.filter((group) => !group.trackingCode).length;
  const noteCount = packingOrders.filter((group) => String(group.note || "").trim()).length;
const normalizedQuery = query.trim().toLowerCase();
const visiblePackingOrders = useMemo(() => {
  return packingOrders.filter((group) => {
    const hasNote = Boolean(String(group.note || "").trim());
    const matchStatus =
      packingFilter === "all" ||
      (packingFilter === "note" ? hasNote : packingFilter === "notrack" ? !group.trackingCode : packingFilter === "packed" ? group.packed : !group.packed);

    if (!normalizedQuery) return matchStatus;

    // Tìm theo nội dung ghi chú của đơn
    if (matchStatus && String(group.note || "").toLowerCase().includes(normalizedQuery)) return true;

    const matchId = isNumericSearch(normalizedQuery)
      ? group.orders.some(
          (order) => normalizeProductId(order.productCode) === normalizeProductId(normalizedQuery)
        )
      : false;

    const matchName = !isNumericSearch(normalizedQuery) &&
      String(group.buyerFullName || "")
        .toLowerCase()
        .includes(normalizedQuery);

    return matchStatus && (matchId || matchName);
  });
}, [packingOrders, packingFilter, normalizedQuery]);

  const packingTotalPages = Math.max(1, Math.ceil(visiblePackingOrders.length / PACKING_ITEMS_PER_PAGE));
  const paginatedPackingOrders = useMemo(() => {
    const startIndex = (packingPage - 1) * PACKING_ITEMS_PER_PAGE;
    return visiblePackingOrders.slice(startIndex, startIndex + PACKING_ITEMS_PER_PAGE);
  }, [visiblePackingOrders, packingPage]);

  useEffect(() => {
    setPackingPage(1);
  }, [packingFilter, normalizedQuery]);

  useEffect(() => {
    setPackingPage((currentPage) => Math.min(currentPage, packingTotalPages));
  }, [packingTotalPages]);

  function handleDownloadShippingExcel() {
    const groupsToExport = visiblePackingOrders;
    downloadShippingExcel(groupsToExport).then((downloaded) => {
      if (!downloaded) window.alert("Không có đơn phù hợp để xuất Excel.");
    }).catch((error) => {
      console.error("Lỗi xuất Excel:", error);
      window.alert("Không xuất được file Excel. Hãy kiểm tra thư viện xlsx và file template.");
    });
  }

  async function copyCustomerInfo(group) {
    const text = [group.buyerFullName || "", group.phone || "", group.buyerFullAddress || ""].filter(Boolean).join("\n");
    if (!text) return;

    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const textarea = document.createElement("textarea");
        textarea.value = text;
        textarea.style.position = "fixed";
        textarea.style.opacity = "0";
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand("copy");
        textarea.remove();
      }
      setCopiedPhone(group.phone);
      window.setTimeout(() => setCopiedPhone(""), 1300);
    } catch (error) {
      console.error("Không copy được thông tin khách:", error);
    }
  }

  return (
    <div style={{ display: "grid", gap: 12 }}>
      {noteKey && packingOrders.find((g) => g.phone === noteKey) && <NoteModal key={noteKey} group={packingOrders.find((g) => g.phone === noteKey)} onClose={() => setNoteKey(null)} onSave={onSaveNote} />}
      {showTracking && <TrackingModal initialPhone={trackingPrefill} onClose={() => setShowTracking(false)} onSave={onSaveTrackingCodes} />}
      <div className="pk-progress card">
        <div className="pk-progress-top">
          <b>Tiến độ đóng hàng</b>
          <span><b>{packedCount}</b>/{packingOrders.length} khách</span>
        </div>
        <div className="pk-bar" role="progressbar" aria-valuemin={0} aria-valuemax={packingOrders.length} aria-valuenow={packedCount}>
          <i style={{ width: packingOrders.length ? `${Math.round((packedCount / packingOrders.length) * 100)}%` : "0%" }} />
        </div>
        <p className="pk-progress-note">{unpackedCount > 0 ? `Còn ${unpackedCount} khách chưa đóng` : packingOrders.length ? "Đã đóng xong tất cả 🎉" : "Chưa có đơn để đóng"}</p>
      </div>

      <section className="card">
        <div className="packing-toolbar">
          <button
            type="button"
            className="icon-btn packing-toolbar-icon pk-track-icon"
            onClick={() => { setTrackingPrefill(""); setShowTracking(true); }}
            title="Thêm mã vận chuyển"
            aria-label="Thêm mã vận chuyển"
            style={{ marginLeft: "auto" }}
          >
            <span aria-hidden="true" style={{ fontSize: 18, lineHeight: 1 }}>🚚</span>
          </button>

          <button
            type="button"
            className="icon-btn success packing-toolbar-icon"
            disabled={!visiblePackingOrders.length}
            onClick={handleDownloadShippingExcel}
            title={`Tải Excel (${visiblePackingOrders.length} khách hàng)`}
            aria-label={`Tải Excel ${visiblePackingOrders.length} khách hàng`}
            style={{
              opacity: visiblePackingOrders.length ? 1 : .45,
              cursor: visiblePackingOrders.length ? "pointer" : "not-allowed",
            }}
          >
            <svg viewBox="0 0 24 24" width="19" height="19" aria-hidden="true">
              <path d="M12 3v12m0 0 5-5m-5 5-5-5M5 19h14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>

          <button
            type="button"
            className="icon-btn danger packing-toolbar-icon"
            disabled={!allPackingOrderItems.length}
            onClick={() => onRequestDeleteAll(allPackingOrderItems)}
            title="Xóa toàn bộ sản phẩm"
            aria-label="Xóa toàn bộ sản phẩm"
            style={{
              opacity: allPackingOrderItems.length ? 1 : .45,
              cursor: allPackingOrderItems.length ? "pointer" : "not-allowed",
            }}
          >
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
              <path d="M4 7h16M9 7V4h6v3m-8 0 1 13h8l1-13M10 11v5m4-5v5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        </div>

        <div className="pk-search-row" style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
          <div className="search-box" style={{ flex: 1 }}>
            <SearchIcon />
            <input
              className="input search-input"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Nhập ID, tên người mua hoặc nội dung ghi chú..."
            />
          </div>
          <div style={{ position: "relative", flex: "0 0 auto" }}>
            <button
              type="button"
              className="icon-btn pk-filter-btn"
              style={{ width: 44, height: 44, position: "relative", ...(packingFilter !== "all" ? { background: "#0e7490", color: "#fff", borderColor: "#0e7490" } : null) }}
              onClick={() => setFilterOpen((open) => !open)}
              title="Lọc đơn"
              aria-label="Lọc đơn"
              aria-haspopup="true"
              aria-expanded={filterOpen}
            >
              <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
                <path d="M3 5h18l-7 8v6l-4-2v-4L3 5z" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              {packingFilter !== "all" && <i className="pk-note-dot" aria-hidden="true" />}
            </button>
            {filterOpen && (
              <>
                <div onClick={() => setFilterOpen(false)} style={{ position: "fixed", inset: 0, zIndex: 40 }} />
                <div role="menu" aria-label="Lọc đơn đóng hàng" style={{ position: "absolute", right: 0, top: "calc(100% + 6px)", zIndex: 41, minWidth: 200, padding: 6, background: "#fff", border: "1px solid #b3ebf2", borderRadius: 14, boxShadow: "0 14px 32px rgba(15,23,42,.18)", display: "grid", gap: 2 }}>
                  {[
                    ["all", "Tất cả", packingOrders.length],
                    ["unpacked", "Chưa đóng", unpackedCount],
                    ["packed", "Đã đóng", packedCount],
                    ["notrack", "Chưa có mã", noTrackingCount],
                    ["note", "📝 Có ghi chú", noteCount],
                  ].map(([key, label, count]) => (
                    <button key={key} type="button" role="menuitemradio" aria-checked={packingFilter === key} className={packingFilter === key ? "filter-pill active" : "filter-pill"} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, textAlign: "left", width: "100%" }} onClick={() => { setPackingFilter(key); setFilterOpen(false); }}>
                      <span>{label}</span>
                      <span style={{ opacity: .75, fontSize: 12 }}>{count}</span>
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>

        {packingOrders.length === 0 ? (
          <p className="muted">Chưa có đơn đã chốt để đóng hàng.</p>
        ) : visiblePackingOrders.length === 0 ? (
          <p className="empty-state">Không tìm thấy đơn đóng hàng phù hợp.</p>
        ) : (
          <>
            <div className="packing-list">
              {paginatedPackingOrders.map((group) => {
                const productCount = group.orders.length;
                const productCodes = group.orders.map((order) => order.productCode).filter(Boolean).join(", ");
                return (
                  <article key={group.phone} className={group.packed ? "card pk-card packed" : "card pk-card"}>
                    <div className="pk-head">
                      <div className="pk-ig">
                        <span className="pk-avatar" aria-hidden="true">{(group.buyerIg || "?").trim().charAt(0).toUpperCase()}</span>
                        <div style={{ minWidth: 0 }}>
                          <b className="pk-ig-name">{group.buyerIg || "Không có IG"}</b>
                          <span className="pk-count">{productCount} sản phẩm</span>
                        </div>
                      </div>
                      <span className={statusClass(group.packed ? "packed" : "unpacked")}>{group.packed ? "Đã đóng" : "Chưa đóng"}</span>
                    </div>

                    <div className="pk-ship">
                      <div className="pk-name-row">
                        <p className="pk-name">{group.buyerFullName || "Chưa có họ tên"}</p>
                        <button type="button" className="pk-copy-icon" onClick={() => copyCustomerInfo(group)} title="Sao chép tên, SĐT, địa chỉ" aria-label="Sao chép tên, SĐT, địa chỉ">
                          {copiedPhone === group.phone ? "✓" : "⧉"}
                        </button>
                      </div>
                      {group.phone && group.phone !== "khong-co-sdt" ? <a className="pk-phone" href={`tel:${group.phone}`}>📞 {group.phone}</a> : <p className="pk-phone">-</p>}
                      <p className="pk-addr">📍 {group.buyerFullAddress || "-"}</p>
                    </div>

                    <div className="pk-items-wrap">
                      <div className="pk-items-head">
                        <p className="pk-items-title">ID đã mua</p>
                        <button type="button" className={group.note ? "pk-note-btn has-note" : "pk-note-btn"} onClick={() => setNoteKey(group.phone)} title={group.note ? "Xem / sửa ghi chú" : "Thêm ghi chú"} aria-label={group.note ? "Xem hoặc sửa ghi chú" : "Thêm ghi chú"}>
                          <span aria-hidden="true">📝</span>
                          {group.note && <i className="pk-note-dot" aria-hidden="true" />}
                        </button>
                      </div>
                      <div className="pk-items">
                        {group.orders.map((order) => (
                          <span key={order.id} className="pk-chip"><b>{order.productCode}</b><small>{money(order.productPrice ?? order.amount)}</small></span>
                        ))}
                      </div>
                    </div>

                    <div className="pk-total">
                      <span>Tổng thu{group.totalShippingFee > 0 ? ` (gồm ship ${money(group.totalShippingFee)})` : ""}</span>
                      <b>{money(group.totalAmount)}</b>
                    </div>

                    {group.trackingCode && <TrackingCode code={group.trackingCode} />}
                    {!group.trackingCode && (
                      <button
                        type="button"
                        className="btn pk-add-track"
                        title="Thêm mã vận chuyển cho khách này"
                        onClick={() => { setTrackingPrefill(group.phone && group.phone !== "khong-co-sdt" ? group.phone : ""); setShowTracking(true); }}
                      >
                        🚚 Thêm mã vận chuyển
                      </button>
                    )}

                    <button type="button" className={group.packed ? "btn secondary pk-action" : "btn success pk-action"} onClick={() => onTogglePacked(group.phone, !group.packed)}>
                      {group.packed ? "↩ Chuyển về chưa đóng" : "✓ Đã đóng hàng"}
                    </button>
                  </article>
                );
              })}
            </div>

            {packingTotalPages > 1 && (
              <Pager
                page={packingPage}
                totalPages={packingTotalPages}
                onPrev={() => setPackingPage((page) => Math.max(1, page - 1))}
                onNext={() => setPackingPage((page) => Math.min(packingTotalPages, page + 1))}
                onGo={(page) => setPackingPage(page)}
              />
            )}
          </>
        )}
      </section>
    </div>
  );
}
