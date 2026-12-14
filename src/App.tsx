import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Boxes,
  CalendarDays,
  Check,
  CheckCircle2,
  ClipboardList,
  ClipboardPlus,
  ListChecks,
  Cloud,
  Database,
  Download,
  DownloadCloud,
  Factory,
  HardHat,
  Mail,
  PackageCheck,
  PackagePlus,
  Pencil,
  Phone,
  Plus,
  RefreshCw,
  Search,
  Send,
  Trash2,
  Truck,
  UserPlus,
  Users,
  Wrench,
  X,
} from "lucide-react";
import { Fragment, FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { workbookSeed } from "./data/seed";
import { businessDateValue, businessDottedDate, dateOnlyDate, dateOnlyValue, formatDateOnly } from "./dateTime";
import { supabase, supabaseConfigured } from "./lib/supabase";
import { pickupConfig, cartonsForSku } from "./pickupConfig";
import {
  buildPackRequestInner,
  buildPickupSlipInner,
  buildReportEmailBodyInner,
  buildSignatureHtml,
  buildWarehouseReportEmailBodyInner,
  formatSlipDate,
  messageToHtml,
  wrapDocument,
  type PickupLine,
  type StockReportInput,
} from "./pickupSlip";
import {
  buildMovementDocketPdfBase64,
  buildPackPdfBase64,
  buildPickupPdfBase64,
  buildReportPdfBase64,
  buildWarehouseReportPdfBase64,
} from "./reportPdf";
import { formatJobDateTime, statusCardClass, statusChipClass, statusLabels } from "./warranty";
import WarrantyTracker from "./WarrantyTracker";
import type {
  BalanceRow,
  Holder,
  HolderType,
  Movement,
  MovementType,
  Product,
  ProductCondition,
  StockData,
  WarrantyJob,
  WarrantyJobStatus,
  WarrantyJobType,
} from "./types";

const LOCAL_STORAGE_KEY = "stock-tracker-data-v1";

// Move Stock covers warehouse-level actions only. Issuing and installing stock
// for electricians lives on the Electricians tab, so they are not offered here.
const generalMovementTypes: MovementType[] = ["opening", "receive", "return", "warehouse_transfer", "mark_faulty", "tested_good", "supplier_return", "supplier_replacement", "adjustment"];

const movementLabels: Record<MovementType, string> = {
  opening: "Opening",
  receive: "Receive",
  issue: "Issue",
  return: "Return",
  install: "Install",
  customer_post: "Post to customer",
  faulty_collect: "Faulty collected",
  mark_faulty: "Marked faulty",
  warehouse_transfer: "Warehouse transfer",
  tested_good: "Tested good",
  supplier_return: "Sent to supplier",
  supplier_replacement: "Replacement received",
  adjustment: "Adjustment",
};

// Plain-English action names and explanations for the movement picker,
// so it is obvious what each option does before you save it.
const movementActionLabels: Record<MovementType, string> = {
  opening: "Set opening count",
  receive: "Receive new stock",
  issue: "Send to electrician",
  return: "Return to warehouse",
  install: "Install / use on job",
  customer_post: "Post to customer",
  faulty_collect: "Faulty collected",
  mark_faulty: "Mark stock faulty",
  warehouse_transfer: "Transfer between warehouses",
  tested_good: "Tested OK (faulty → good)",
  supplier_return: "Send faulty back to supplier",
  supplier_replacement: "Receive replacement from supplier",
  adjustment: "Adjust count",
};

// Heading printed on a movement's docket.
const movementDocketTitles: Record<MovementType, string> = {
  opening: "Opening Stock Count",
  receive: "Stock Received",
  issue: "Stock Issue",
  return: "Stock Return",
  install: "Stock Installed",
  customer_post: "Stock Posted To Customer",
  faulty_collect: "Faulty Stock Collected",
  mark_faulty: "Stock Marked Faulty",
  warehouse_transfer: "Warehouse Transfer",
  tested_good: "Stock Tested And Marked Good",
  supplier_return: "Faulty Stock Returned To Supplier",
  supplier_replacement: "Replacement Stock Received From Supplier",
  adjustment: "Stock Adjustment",
};

const movementDescriptions: Record<MovementType, string> = {
  opening: "Set a starting stock count for a holder. Nothing is taken from anywhere else.",
  receive: "New stock has arrived into a warehouse.",
  issue: "Move stock from a warehouse out to an electrician.",
  return: "An electrician sends stock back to a warehouse.",
  install: "Stock is installed on a job and permanently leaves the electrician.",
  customer_post: "Replacement stock posted to a customer (managed on the Warranty tab).",
  faulty_collect: "A faulty unit is collected and held by the electrician (Warranty tab).",
  mark_faulty: "A holder's good stock is now faulty. Moves it from good to faulty for the same holder.",
  warehouse_transfer: "Move good or faulty stock from one warehouse to another.",
  tested_good: "Faulty stock was tested and is fine. Moves it from faulty to good in the same warehouse, ready to send out.",
  supplier_return: "Faulty units leave a warehouse and go back to the supplier (e.g. China) for a replacement. Add the RMA / tracking number.",
  supplier_replacement: "The supplier's replacement units have arrived as good stock. This clears what the supplier still owes you.",
  adjustment: "Manually correct a count up or down (e.g. stocktake, loss, found stock).",
};

const movementTone: Record<MovementType, string> = {
  opening: "neutral",
  receive: "positive",
  issue: "info",
  return: "warning",
  install: "negative",
  customer_post: "info",
  faulty_collect: "warning",
  mark_faulty: "warning",
  warehouse_transfer: "info",
  tested_good: "positive",
  supplier_return: "warning",
  supplier_replacement: "positive",
  adjustment: "neutral",
};

const conditionLabels: Record<ProductCondition, string> = {
  good: "Good",
  faulty: "Faulty",
};

const today = () => businessDateValue();

// Placeholder electricians seeded with no real name, e.g. "Electrician - 10".
const STALE_ELECTRICIAN = /^electrician\s*-\s*\d+$/i;

const emptyData: StockData = {
  products: [],
  holders: [],
  movements: [],
  warrantyJobs: [],
};

function getMovementCondition(movement: Movement): ProductCondition {
  return movement.product_condition ?? "good";
}

// Stock released to an electrician but not yet collected. It has already left
// the warehouse, so it is deducted there, but it is not on the electrician's
// count until the pickup is confirmed.
function isPendingMovement(movement: Movement): boolean {
  return movement.movement_status === "pending";
}

// Stock moved straight between two electricians, rather than issued by a
// warehouse. Stored as an issue with a technician at both ends.
function isTransferBetween(movement: Movement, technicianIds: Set<string>): boolean {
  return (
    movement.movement_type === "issue" &&
    !!movement.from_holder_id &&
    !!movement.to_holder_id &&
    technicianIds.has(movement.from_holder_id) &&
    technicianIds.has(movement.to_holder_id)
  );
}

// Released stock either gets collected by the electrician (Pickup) or sent out
// by the warehouse (Delivery). The slip reference records which, and every
// label downstream follows it so the two are never confused.
type FulfilmentMode = "Pickup" | "Delivery";

function fulfilmentModeOf(reference: string | null | undefined): FulfilmentMode {
  return (reference ?? "").toLowerCase().startsWith("delivery") ? "Delivery" : "Pickup";
}

const modeWords: Record<
  FulfilmentMode,
  { noun: string; waiting: string; notYet: string; action: string; confirmTitle: string }
> = {
  Pickup: {
    noun: "pickup",
    waiting: "Awaiting pickup",
    notYet: "Not collected yet",
    action: "Mark as picked up",
    confirmTitle: "Confirm pickup",
  },
  Delivery: {
    noun: "delivery",
    waiting: "Awaiting delivery",
    notYet: "Not delivered yet",
    action: "Mark as delivered",
    confirmTitle: "Confirm delivery",
  },
};

function normalizeData(value: Partial<StockData> | null | undefined): StockData {
  return {
    products: value?.products ?? [],
    holders: value?.holders ?? [],
    movements: (value?.movements ?? []).map((movement) => ({
      ...movement,
      product_condition: movement.product_condition ?? "good",
      movement_status: movement.movement_status ?? "confirmed",
      warranty_job_id: movement.warranty_job_id ?? null,
      job_number: movement.job_number ?? null,
      customer_name: movement.customer_name ?? null,
      is_loss: movement.is_loss ?? false,
      charged: movement.charged ?? null,
      charge_amount: movement.charge_amount ?? null,
    })),
    warrantyJobs: value?.warrantyJobs ?? [],
  };
}

function cloneLocalSeed(): StockData {
  return normalizeData({
    products: workbookSeed.products.map((product) => ({ ...product })),
    holders: workbookSeed.holders.map((holder) => ({ ...holder })),
    movements: workbookSeed.movements.map((movement) => ({ ...movement, product_condition: "good" })),
    warrantyJobs: [],
  });
}

function createRemoteSeed(): StockData {
  const productMap = new Map<string, string>();
  const holderMap = new Map<string, string>();

  const products = workbookSeed.products.map((product) => {
    const id = crypto.randomUUID();
    productMap.set(product.id, id);
    return { ...product, id };
  });

  const holders = workbookSeed.holders.map((holder) => {
    const id = crypto.randomUUID();
    holderMap.set(holder.id, id);
    return { ...holder, id };
  });

  const movements = workbookSeed.movements.map((movement) => ({
    ...movement,
    id: crypto.randomUUID(),
    product_condition: "good" as ProductCondition,
    product_id: productMap.get(movement.product_id)!,
    from_holder_id: movement.from_holder_id ? holderMap.get(movement.from_holder_id)! : null,
    to_holder_id: movement.to_holder_id ? holderMap.get(movement.to_holder_id)! : null,
    warranty_job_id: null,
    job_number: null,
    customer_name: null,
  }));

  return { products, holders, movements, warrantyJobs: [] };
}

function titleCase(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function formatDate(value: string) {
  return formatDateOnly(value);
}

// Products always list in this order, matched by SKU or name.
const PRODUCT_ORDER = ["RH638-AC-RF", "RH638-B-RF", "RHRC2"];

function productRank(product: Product) {
  const key = `${product.sku ?? ""} ${product.name}`.toUpperCase();
  const index = PRODUCT_ORDER.findIndex((token) => key.includes(token));
  return index === -1 ? PRODUCT_ORDER.length : index;
}

function sortProducts(products: Product[]) {
  return [...products].sort((a, b) => productRank(a) - productRank(b) || a.name.localeCompare(b.name));
}

// Warehouses list with the main holding first, then the rest.
const WAREHOUSE_ORDER = ["specific freight", "melbourne"];

function warehouseRank(holder: Holder) {
  const name = holder.name.toLowerCase();
  const index = WAREHOUSE_ORDER.findIndex((token) => name.includes(token));
  return index === -1 ? WAREHOUSE_ORDER.length : index;
}

function sortWarehouses(holders: Holder[]) {
  return [...holders].sort((a, b) => warehouseRank(a) - warehouseRank(b) || a.name.localeCompare(b.name));
}

// The Sunday that ends the week containing the given date.
function weekEndingSunday(value: string) {
  const date = dateOnlyDate(value);
  const day = date.getUTCDay();
  if (day !== 0) date.setUTCDate(date.getUTCDate() + (7 - day));
  return dateOnlyValue(date);
}

function formatWeekEnding(value: string) {
  return `Week ending ${formatDateOnly(value, true)}`;
}

// Recent week-ending Sundays, newest first, for the whole-week install entry.
function recentWeekEndings(count: number) {
  const weeks: string[] = [];
  const date = dateOnlyDate(weekEndingSunday(today()));
  for (let i = 0; i < count; i += 1) {
    weeks.push(dateOnlyValue(date));
    date.setUTCDate(date.getUTCDate() - 7);
  }
  return weeks;
}

function calculateBalances(movements: Movement[], condition: ProductCondition): BalanceRow[] {
  const balances = new Map<string, BalanceRow>();

  const add = (holderId: string, productId: string, quantity: number) => {
    const key = `${holderId}:${productId}`;
    const current = balances.get(key) ?? { holderId, productId, quantity: 0 };
    current.quantity += quantity;
    balances.set(key, current);
  };

  movements.forEach((movement) => {
    if (getMovementCondition(movement) !== condition) return;

    // The source is debited as soon as the stock is released, so warehouse
    // counts stay live. The destination is only credited once the movement is
    // confirmed — until then the stock is in transit, on nobody's count.
    if (movement.to_holder_id && !isPendingMovement(movement)) {
      add(movement.to_holder_id, movement.product_id, movement.quantity);
    }

    if (movement.from_holder_id) {
      add(movement.from_holder_id, movement.product_id, -movement.quantity);
    }
  });

  return Array.from(balances.values());
}

function getBalance(balanceMap: Map<string, number>, holderId: string | null, productId: string) {
  if (!holderId) return 0;
  return balanceMap.get(`${holderId}:${productId}`) ?? 0;
}

function sortHolders(holders: Holder[]) {
  const rank: Record<HolderType, number> = {
    warehouse: 0,
    technician: 1,
    other: 2,
  };

  return [...holders].sort((a, b) => rank[a.holder_type] - rank[b.holder_type] || a.name.localeCompare(b.name));
}

function loadLocalData(): StockData {
  const saved = localStorage.getItem(LOCAL_STORAGE_KEY);
  if (!saved) {
    const seeded = cloneLocalSeed();
    localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(seeded));
    return seeded;
  }

  try {
    const parsed = normalizeData(JSON.parse(saved) as Partial<StockData>);
    localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(parsed));
    return parsed;
  } catch {
    const seeded = cloneLocalSeed();
    localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(seeded));
    return seeded;
  }
}

function saveLocalData(data: StockData) {
  localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(normalizeData(data)));
}

function getJobMovements(job: WarrantyJob, movements: Movement[]) {
  return movements.filter(
    (movement) => movement.warranty_job_id === job.id || (!movement.warranty_job_id && movement.job_number === job.job_number),
  );
}

function sumJobMovement(job: WarrantyJob, movements: Movement[], movementType: MovementType, condition?: ProductCondition) {
  return getJobMovements(job, movements)
    .filter((movement) => movement.movement_type === movementType)
    .filter((movement) => !condition || getMovementCondition(movement) === condition)
    .reduce((total, movement) => total + movement.quantity, 0);
}

function describeMovementProducts(job: WarrantyJob, movements: Movement[], products: Product[], movementType: MovementType) {
  const names = new Map(products.map((product) => [product.id, product.name]));
  const totals = new Map<string, number>();

  getJobMovements(job, movements)
    .filter((movement) => movement.movement_type === movementType)
    .forEach((movement) => {
      totals.set(movement.product_id, (totals.get(movement.product_id) ?? 0) + movement.quantity);
    });

  return Array.from(totals.entries())
    .map(([productId, quantity]) => `${quantity} ${names.get(productId) ?? "item"}`)
    .join(", ");
}

function sortWarrantyJobs(jobs: WarrantyJob[]) {
  return [...jobs].sort(
    (a, b) =>
      (b.created_at ?? "").localeCompare(a.created_at ?? "") ||
      b.job_number.localeCompare(a.job_number, undefined, { numeric: true }),
  );
}

type Tab = "dashboard" | "daily" | "movements" | "electricians" | "warranty" | "warehouseReport" | "setup";
type AdjustmentDirection = "set" | "in" | "out";

const tabMeta: Record<Tab, { title: string; section: string }> = {
  dashboard: { title: "Inventory overview", section: "Control centre" },
  daily: { title: "Daily installs", section: "Operations" },
  electricians: { title: "Field inventory", section: "Operations" },
  warranty: { title: "Warranty operations", section: "Customer service" },
  warehouseReport: { title: "Warehouse stock report", section: "Stock control" },
  movements: { title: "Movement ledger", section: "Stock control" },
  setup: { title: "Workspace settings", section: "Administration" },
};

export default function App() {
  const [data, setData] = useState<StockData>(emptyData);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [localOnly, setLocalOnly] = useState(!supabaseConfigured);
  const [activeTab, setActiveTab] = useState<Tab>("dashboard");
  const [lastSynced, setLastSynced] = useState<Date | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const [movementDate, setMovementDate] = useState(today());
  const [movementType, setMovementType] = useState<MovementType>("receive");
  const [productId, setProductId] = useState("");
  const [fromHolderId, setFromHolderId] = useState("");
  const [toHolderId, setToHolderId] = useState("");
  const [adjustmentDirection, setAdjustmentDirection] = useState<AdjustmentDirection>("set");
  // The counted total for a "set to counted total" stock reconciliation.
  const [countedTotal, setCountedTotal] = useState("");
  // Condition of the stock being returned to a warehouse: good or faulty.
  const [moveCondition, setMoveCondition] = useState<ProductCondition>("good");
  const [quantity, setQuantity] = useState("1");
  const [reference, setReference] = useState("");
  const [tracking, setTracking] = useState("");
  const [notes, setNotes] = useState("");

  const [productName, setProductName] = useState("");
  const [productSku, setProductSku] = useState("");
  const [holderName, setHolderName] = useState("");
  const [holderType, setHolderType] = useState<HolderType>("technician");
  const [holderPhone, setHolderPhone] = useState("");
  const [holderAddress, setHolderAddress] = useState("");
  const [holderEmail, setHolderEmail] = useState("");
  const [editingHolderId, setEditingHolderId] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState("");
  const [movementFilter, setMovementFilter] = useState<MovementType | "all">("all");
  const [ledgerFull, setLedgerFull] = useState(false);
  const [ledgerHolderId, setLedgerHolderId] = useState("");

  const [selectedWarrantyJobId, setSelectedWarrantyJobId] = useState("");
  const [selectedJobIds, setSelectedJobIds] = useState<string[]>([]);
  const [warrantyTrackerOpen, setWarrantyTrackerOpen] = useState(false);
  const [warrantySearch, setWarrantySearch] = useState("");
  const [warrantyJobNumber, setWarrantyJobNumber] = useState("");
  const [warrantyCustomerName, setWarrantyCustomerName] = useState("");
  const [warrantyCustomerPhone, setWarrantyCustomerPhone] = useState("");
  const [warrantyCustomerAddress, setWarrantyCustomerAddress] = useState("");
  const [warrantyJobNotes, setWarrantyJobNotes] = useState("");
  const [warrantyJobType, setWarrantyJobType] = useState<WarrantyJobType>("warranty");
  const [warrantyDate, setWarrantyDate] = useState(today());
  const [postProductId, setPostProductId] = useState("");
  const [postWarehouseId, setPostWarehouseId] = useState("");
  const [postQuantity, setPostQuantity] = useState("1");
  const [postReference, setPostReference] = useState("");
  const [postTracking, setPostTracking] = useState("");
  const [changeProductId, setChangeProductId] = useState("");
  const [changeTechnicianId, setChangeTechnicianId] = useState("");
  const [changeQuantity, setChangeQuantity] = useState("1");
  const [changeNotes, setChangeNotes] = useState("");
  const [packQty, setPackQty] = useState<Record<string, string>>({});
  const [packType, setPackType] = useState<"warranty" | "oneoff">("warranty");
  const [packReference, setPackReference] = useState("");

  const [selectedElectricianId, setSelectedElectricianId] = useState("");
  const [giveWarehouseId, setGiveWarehouseId] = useState("");
  const [giveDate, setGiveDate] = useState(today());
  const [giveReference, setGiveReference] = useState("");
  const [giveQty, setGiveQty] = useState<Record<string, string>>({});
  const [installDate, setInstallDate] = useState(today());
  const [installReference, setInstallReference] = useState("");
  const [installQty, setInstallQty] = useState<Record<string, string>>({});
  const [pickupReleaseDate, setPickupReleaseDate] = useState(today());
  const [pickupQty, setPickupQty] = useState<Record<string, string>>({});
  const [pickupNotes, setPickupNotes] = useState("");
  const [pickupMode, setPickupMode] = useState<"Pickup" | "Delivery">("Pickup");
  // Which warehouse a stock request comes out of ("" = Specific Freight, the
  // default) and whether it is arranged by hand instead of emailed.
  const [pickupWarehouseId, setPickupWarehouseId] = useState("");
  const [pickupManual, setPickupManual] = useState(false);
  const [sendingSlip, setSendingSlip] = useState(false);
  // Electrician-to-electrician transfer.
  const [transferToId, setTransferToId] = useState("");
  const [transferDate, setTransferDate] = useState(today());
  const [transferReference, setTransferReference] = useState("");
  const [transferTracking, setTransferTracking] = useState("");
  const [transferQty, setTransferQty] = useState<Record<string, string>>({});
  // The pending pickup waiting to be approved, and the tracking link it needs.
  const [confirmBatch, setConfirmBatch] = useState<PendingPickupBatch | null>(null);
  const [confirmTracking, setConfirmTracking] = useState("");
  const [confirmTrackingError, setConfirmTrackingError] = useState<string | null>(null);
  const [lossDate, setLossDate] = useState(today());
  const [lossQty, setLossQty] = useState<Record<string, string>>({});
  const [lossCharged, setLossCharged] = useState(false);
  const [lossAmount, setLossAmount] = useState("");
  const [lossNotes, setLossNotes] = useState("");
  const [logoDataUri, setLogoDataUri] = useState("");
  const [composeOpen, setComposeOpen] = useState(false);
  const [composeKind, setComposeKind] = useState<"pickup" | "report" | "pack" | "warehouse">("pickup");
  const [composeBodyInner, setComposeBodyInner] = useState("");
  const [composeAttachment, setComposeAttachment] = useState<{ filename: string; content: string } | null>(null);
  const [composeTo, setComposeTo] = useState("");
  const [composeSubject, setComposeSubject] = useState("");
  const [composeCc, setComposeCc] = useState("");
  const [composeMessage, setComposeMessage] = useState("");

  // Warehouse stock report: which warehouse, and "movements since" this date.
  const [warehouseReportHolderId, setWarehouseReportHolderId] = useState("");
  // Baseline date the warehouse figures were last reconciled with Specific
  // Freight. Reports default to showing movements since then; editable in the UI.
  const [warehouseReportSince, setWarehouseReportSince] = useState("2026-09-23");

  const usingRemote = Boolean(supabase && !localOnly);

  const goodBalances = useMemo(() => calculateBalances(data.movements, "good"), [data.movements]);
  const faultyBalances = useMemo(() => calculateBalances(data.movements, "faulty"), [data.movements]);
  const goodBalanceMap = useMemo(() => {
    const map = new Map<string, number>();
    goodBalances.forEach((row) => map.set(`${row.holderId}:${row.productId}`, row.quantity));
    return map;
  }, [goodBalances]);
  const faultyBalanceMap = useMemo(() => {
    const map = new Map<string, number>();
    faultyBalances.forEach((row) => map.set(`${row.holderId}:${row.productId}`, row.quantity));
    return map;
  }, [faultyBalances]);

  const activeProducts = useMemo(() => sortProducts(data.products.filter((product) => product.active)), [data.products]);
  const activeHolders = useMemo(() => sortHolders(data.holders.filter((holder) => holder.active)), [data.holders]);
  const warehouses = useMemo(
    () => sortWarehouses(activeHolders.filter((holder) => holder.holder_type === "warehouse")),
    [activeHolders],
  );
  const technicians = useMemo(
    () => activeHolders.filter((holder) => holder.holder_type === "technician"),
    [activeHolders],
  );
  const sortedWarrantyJobs = useMemo(() => sortWarrantyJobs(data.warrantyJobs), [data.warrantyJobs]);
  const selectedWarrantyJob = sortedWarrantyJobs.find((job) => job.id === selectedWarrantyJobId) ?? null;

  const visibleDashboardHolders = useMemo(
    () =>
      activeHolders.filter((holder) => {
        if (holder.holder_type !== "technician") return true;
        return activeProducts.some(
          (product) =>
            getBalance(goodBalanceMap, holder.id, product.id) !== 0 ||
            getBalance(faultyBalanceMap, holder.id, product.id) !== 0,
        );
      }),
    [activeHolders, activeProducts, goodBalanceMap, faultyBalanceMap],
  );

  // Faulty units sent back to the supplier, less replacements received so far.
  const supplierOwed = useMemo(
    () =>
      activeProducts
        .map((product) => {
          const sum = (type: MovementType) =>
            data.movements
              .filter((movement) => movement.movement_type === type && movement.product_id === product.id)
              .reduce((total, movement) => total + movement.quantity, 0);
          const sent = sum("supplier_return");
          const received = sum("supplier_replacement");
          return { product, sent, received, owed: sent - received };
        })
        .filter((row) => row.sent > 0),
    [activeProducts, data.movements],
  );

  // Pending pickups sit on nobody's count, so they are tracked separately to
  // keep the product totals adding up.
  const pendingByProduct = useMemo(() => {
    const byProduct = new Map<string, number>();
    data.movements.filter(isPendingMovement).forEach((movement) => {
      byProduct.set(movement.product_id, (byProduct.get(movement.product_id) ?? 0) + movement.quantity);
    });
    return byProduct;
  }, [data.movements]);

  // The same, per holder and product, keyed like the balance maps. Counted
  // against whoever the stock is heading to, since the source is already
  // debited.
  const pendingBalanceMap = useMemo(() => {
    const map = new Map<string, number>();
    data.movements.filter(isPendingMovement).forEach((movement) => {
      if (!movement.to_holder_id) return;
      const key = `${movement.to_holder_id}:${movement.product_id}`;
      map.set(key, (map.get(key) ?? 0) + movement.quantity);
    });
    return map;
  }, [data.movements]);

  const productTotals = useMemo(
    () =>
      activeProducts.map((product) => {
        const warehouseTotal = warehouses.reduce(
          (total, holder) => total + getBalance(goodBalanceMap, holder.id, product.id),
          0,
        );
        const fieldTotal = technicians.reduce(
          (total, holder) => total + getBalance(goodBalanceMap, holder.id, product.id),
          0,
        );
        const faultyTotal = [...warehouses, ...technicians].reduce(
          (total, holder) => total + getBalance(faultyBalanceMap, holder.id, product.id),
          0,
        );
        const transitTotal = pendingByProduct.get(product.id) ?? 0;
        return {
          product,
          warehouseTotal,
          fieldTotal,
          transitTotal,
          faultyTotal,
          total: warehouseTotal + fieldTotal + transitTotal,
        };
      }),
    [activeProducts, goodBalanceMap, faultyBalanceMap, pendingByProduct, technicians, warehouses],
  );

  const totalStock = productTotals.reduce((total, row) => total + row.total, 0);
  const specificFreightTotals = useMemo(() => {
    const specificFreight = warehouses.find((holder) => holder.name.toLowerCase().includes("specific freight"));
    return PRODUCT_ORDER.map((sku) => {
      const product = activeProducts.find((item) => `${item.sku ?? ""} ${item.name}`.toUpperCase().includes(sku));
      return {
        sku,
        quantity: specificFreight && product ? getBalance(goodBalanceMap, specificFreight.id, product.id) : 0,
      };
    });
  }, [activeProducts, goodBalanceMap, warehouses]);
  const latestMovement = useMemo(
    () =>
      [...data.movements].sort(
        (a, b) =>
          b.movement_date.localeCompare(a.movement_date) ||
          (b.created_at ?? "").localeCompare(a.created_at ?? ""),
      )[0],
    [data.movements],
  );
  const negativeBalances = goodBalances.filter((row) => row.quantity < 0);

  // Pending pickups, grouped into one batch per slip (same electrician, release
  // date and reference), newest first.
  const pendingPickups = useMemo(() => {
    const batches = new Map<
      string,
      {
        key: string;
        ids: string[];
        holderId: string;
        holderName: string;
        fromName: string;
        date: string;
        reference: string;
        mode: FulfilmentMode;
        notes: string;
        lines: { product: string; sku: string; qty: number }[];
        total: number;
      }
    >();
    data.movements
      .filter(isPendingMovement)
      .sort((a, b) => b.movement_date.localeCompare(a.movement_date) || (b.created_at ?? "").localeCompare(a.created_at ?? ""))
      .forEach((movement) => {
        const holderId = movement.to_holder_id ?? "";
        const key = `${holderId}|${movement.movement_date}|${movement.reference ?? ""}`;
        const batch = batches.get(key) ?? {
          key,
          ids: [],
          holderId,
          holderName: data.holders.find((holder) => holder.id === holderId)?.name ?? "Unknown",
          fromName: data.holders.find((holder) => holder.id === movement.from_holder_id)?.name ?? "",
          date: movement.movement_date,
          reference: movement.reference ?? "",
          mode: fulfilmentModeOf(movement.reference),
          notes: movement.notes ?? "",
          lines: [] as { product: string; sku: string; qty: number }[],
          total: 0,
        };
        const product = data.products.find((item) => item.id === movement.product_id);
        batch.ids.push(movement.id);
        batch.lines.push({
          product: product?.name ?? "Unknown product",
          sku: product?.sku ?? product?.name ?? "Unknown",
          qty: movement.quantity,
        });
        batch.total += movement.quantity;
        batches.set(key, batch);
      });
    return Array.from(batches.values());
  }, [data.holders, data.movements, data.products]);

  const pendingTotal = pendingPickups.reduce((total, batch) => total + batch.total, 0);

  const lossSummary = useMemo(() => {
    const byHolder = new Map<string, { lost: number; charged: number; unchargedUnits: number }>();
    data.movements
      .filter((movement) => movement.is_loss)
      .forEach((movement) => {
        const id = movement.from_holder_id ?? "";
        const current = byHolder.get(id) ?? { lost: 0, charged: 0, unchargedUnits: 0 };
        current.lost += movement.quantity;
        if (movement.charged) current.charged += movement.charge_amount ?? 0;
        else current.unchargedUnits += movement.quantity;
        byHolder.set(id, current);
      });
    return Array.from(byHolder.entries())
      .map(([id, value]) => ({ holder: data.holders.find((holder) => holder.id === id), ...value }))
      .filter((row): row is { holder: Holder; lost: number; charged: number; unchargedUnits: number } => Boolean(row.holder))
      .sort((a, b) => b.lost - a.lost);
  }, [data.holders, data.movements]);

  const filteredMovements = useMemo(() => {
    const term = searchTerm.trim().toLowerCase();

    return [...data.movements]
      .sort(
        (a, b) =>
          b.movement_date.localeCompare(a.movement_date) ||
          (b.created_at ?? "").localeCompare(a.created_at ?? ""),
      )
      .filter((movement) => movementFilter === "all" || movement.movement_type === movementFilter)
      .filter(
        (movement) =>
          !ledgerFull ||
          !ledgerHolderId ||
          movement.from_holder_id === ledgerHolderId ||
          movement.to_holder_id === ledgerHolderId,
      )
      .filter((movement) => {
        if (!term) return true;
        const product = data.products.find((item) => item.id === movement.product_id)?.name ?? "";
        const from = data.holders.find((item) => item.id === movement.from_holder_id)?.name ?? "";
        const to = data.holders.find((item) => item.id === movement.to_holder_id)?.name ?? "";
        const haystack = [
          product,
          from,
          to,
          movement.reference,
          movement.tracking,
          movement.notes,
          movement.job_number,
          movement.customer_name,
          conditionLabels[getMovementCondition(movement)],
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        return haystack.includes(term);
      });
  }, [data.holders, data.movements, data.products, movementFilter, searchTerm, ledgerFull, ledgerHolderId]);

  useEffect(() => {
    if (!supabase || localOnly) {
      setData(loadLocalData());
      setLoading(false);
      return;
    }

    void loadRemoteData();
  }, [localOnly]);

  // Keep the Daily installs view live: re-pull every 30 seconds while it is
  // open and the tab is visible, and again the moment the browser tab regains
  // focus (e.g. after switching back from email).
  useEffect(() => {
    if (activeTab !== "daily" || loading) return;
    const tick = () => {
      if (document.visibilityState === "visible") void refreshQuietly();
    };
    tick();
    const timer = window.setInterval(tick, 30000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, loading, localOnly]);

  // Load the logo once and keep it as a data URI so PDFs and the print preview
  // embed the image bytes directly. Downscale it to keep the PDF small (jsPDF
  // stores the full bitmap, so the 2400px source would make an 8 MB+ file).
  useEffect(() => {
    let active = true;
    const image = new Image();
    image.onload = () => {
      if (!active) return;
      const maxWidth = 640;
      const scale = Math.min(1, maxWidth / image.width);
      const width = Math.max(1, Math.round(image.width * scale));
      const height = Math.max(1, Math.round(image.height * scale));
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d");
      if (!context) return;
      context.drawImage(image, 0, 0, width, height);
      try {
        setLogoDataUri(canvas.toDataURL("image/png"));
      } catch {
        /* ignore */
      }
    };
    image.onerror = () => {};
    image.src = pickupConfig.logoPath;
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!productId && activeProducts[0]) setProductId(activeProducts[0].id);
    if (!postProductId && activeProducts[0]) setPostProductId(activeProducts[0].id);
    if (!changeProductId && activeProducts[0]) setChangeProductId(activeProducts[0].id);
  }, [activeProducts, changeProductId, postProductId, productId]);

  useEffect(() => {
    if (!fromHolderId && warehouses[0]) setFromHolderId(warehouses[0].id);
    if (!toHolderId && technicians[0]) setToHolderId(technicians[0].id);
  }, [fromHolderId, technicians, toHolderId, warehouses]);

  useEffect(() => {
    if (!warehouseReportHolderId && warehouses[0]) {
      const specificFreight = warehouses.find((holder) => holder.name.toLowerCase().includes("specific freight"));
      setWarehouseReportHolderId((specificFreight ?? warehouses[0]).id);
    }
  }, [warehouseReportHolderId, warehouses]);

  useEffect(() => {
    const stockedWarehouse = warehouses.find((holder) => getBalance(goodBalanceMap, holder.id, postProductId) > 0);
    if (!postWarehouseId || getBalance(goodBalanceMap, postWarehouseId, postProductId) <= 0) {
      setPostWarehouseId(stockedWarehouse?.id ?? warehouses[0]?.id ?? "");
    }
  }, [goodBalanceMap, postProductId, postWarehouseId, warehouses]);

  useEffect(() => {
    const stockedTechnician = technicians.find((holder) => getBalance(goodBalanceMap, holder.id, changeProductId) > 0);
    if (!changeTechnicianId || getBalance(goodBalanceMap, changeTechnicianId, changeProductId) <= 0) {
      setChangeTechnicianId(stockedTechnician?.id ?? technicians[0]?.id ?? "");
    }
  }, [changeProductId, changeTechnicianId, goodBalanceMap, technicians]);


  useEffect(() => {
    if ((!selectedElectricianId || !technicians.some((holder) => holder.id === selectedElectricianId)) && technicians[0]) {
      const withStock = technicians.find((holder) =>
        activeProducts.some((product) => getBalance(goodBalanceMap, holder.id, product.id) !== 0),
      );
      setSelectedElectricianId((withStock ?? technicians[0]).id);
    }
  }, [selectedElectricianId, technicians, activeProducts, goodBalanceMap]);

  useEffect(() => {
    if ((!giveWarehouseId || !warehouses.some((holder) => holder.id === giveWarehouseId)) && warehouses[0]) {
      setGiveWarehouseId(warehouses[0].id);
    }
  }, [giveWarehouseId, warehouses]);

  // Remove leftover placeholder electricians (e.g. "Electrician - 10") that have
  // no stock history. Runs once after the first data load.
  const staleCleanupDone = useRef(false);
  useEffect(() => {
    if (loading || staleCleanupDone.current) return;
    const stale = data.holders.filter(
      (holder) =>
        STALE_ELECTRICIAN.test(holder.name) &&
        !data.movements.some((movement) => movement.from_holder_id === holder.id || movement.to_holder_id === holder.id),
    );
    if (!stale.length) return;
    staleCleanupDone.current = true;
    void purgeHolders(stale.map((holder) => holder.id));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, data.holders, data.movements]);

  async function fetchRemoteData() {
    if (!supabase) return { error: "Not connected", data: null as StockData | null };
    const [productsResult, holdersResult, movementsResult, warrantyJobsResult] = await Promise.all([
      supabase.from("products").select("*").order("name"),
      supabase.from("holders").select("*").order("holder_type").order("name"),
      supabase.from("stock_movements").select("*").order("movement_date", { ascending: false }),
      supabase.from("warranty_jobs").select("*").order("created_at", { ascending: false }),
    ]);

    const firstError = productsResult.error ?? holdersResult.error ?? movementsResult.error ?? warrantyJobsResult.error;
    if (firstError) return { error: firstError.message, data: null as StockData | null };
    return {
      error: null as string | null,
      data: normalizeData({
        products: (productsResult.data ?? []) as Product[],
        holders: (holdersResult.data ?? []) as Holder[],
        movements: (movementsResult.data ?? []) as Movement[],
        warrantyJobs: (warrantyJobsResult.data ?? []) as WarrantyJob[],
      }),
    };
  }

  async function loadRemoteData() {
    if (!supabase) return;
    setLoading(true);
    setError(null);

    const result = await fetchRemoteData();
    if (result.error || !result.data) {
      setError(`${result.error}. If this mentions warranty_jobs or product_condition, run the updated schema SQL in Supabase.`);
    } else {
      setData(result.data);
      setLastSynced(new Date());
    }

    setLoading(false);
  }

  // Pull the latest numbers without the loading flash. Used by the live
  // refresh on the Daily installs view; it never shows an error banner, so a
  // dropped connection just leaves the last good figures on screen.
  async function refreshQuietly() {
    if (!supabase || !usingRemote) {
      setLastSynced(new Date());
      return;
    }
    setRefreshing(true);
    const result = await fetchRemoteData();
    if (!result.error && result.data) {
      const fresh = result.data;
      setData((current) => (JSON.stringify(current) === JSON.stringify(fresh) ? current : fresh));
      setLastSynced(new Date());
    }
    setRefreshing(false);
  }

  function updateLocal(next: StockData | ((current: StockData) => StockData)) {
    setData((current) => {
      const normalized = normalizeData(typeof next === "function" ? next(current) : next);
      saveLocalData(normalized);
      return normalized;
    });
  }

  // Update in-memory state, persisting to browser storage only when not using the cloud.
  function updateLocalOrState(updater: (current: StockData) => StockData) {
    if (usingRemote) {
      setData((current) => normalizeData(updater(current)));
    } else {
      updateLocal(updater);
    }
  }

  async function saveProduct(product: Product) {
    if (usingRemote && supabase) {
      const { data: inserted, error: insertError } = await supabase
        .from("products")
        .insert({ ...product })
        .select("*")
        .single();
      if (insertError) throw insertError;
      setData((current) => normalizeData({ ...current, products: [...current.products, inserted as Product] }));
      return;
    }

    updateLocal((current) => ({ ...current, products: [...current.products, product] }));
  }

  async function saveHolder(holder: Holder) {
    if (usingRemote && supabase) {
      const { data: inserted, error: insertError } = await supabase
        .from("holders")
        .insert({ ...holder })
        .select("*")
        .single();
      if (insertError) throw insertError;
      setData((current) => normalizeData({ ...current, holders: [...current.holders, inserted as Holder] }));
      return;
    }

    updateLocal((current) => ({ ...current, holders: [...current.holders, holder] }));
  }

  async function updateHolder(holderId: string, updates: Partial<Holder>) {
    if (usingRemote && supabase) {
      const { data: updated, error: updateError } = await supabase
        .from("holders")
        .update(updates)
        .eq("id", holderId)
        .select("*")
        .single();
      if (updateError) throw updateError;
      setData((current) =>
        normalizeData({
          ...current,
          holders: current.holders.map((holder) => (holder.id === holderId ? (updated as Holder) : holder)),
        }),
      );
      return;
    }

    updateLocal((current) => ({
      ...current,
      holders: current.holders.map((holder) => (holder.id === holderId ? { ...holder, ...updates } : holder)),
    }));
  }

  async function saveWarrantyJob(job: WarrantyJob) {
    if (usingRemote && supabase) {
      let { data: inserted, error: insertError } = await supabase
        .from("warranty_jobs")
        .insert({ ...job })
        .select("*")
        .single();
      // Older databases may not have the job_type column yet: retry without it
      // so job creation still works before the schema migration is run.
      if (insertError && /job_type/i.test(insertError.message)) {
        const { job_type: _omit, ...rest } = job;
        ({ data: inserted, error: insertError } = await supabase
          .from("warranty_jobs")
          .insert({ ...rest })
          .select("*")
          .single());
      }
      if (insertError) throw insertError;
      const saved = { job_type: job.job_type, ...(inserted as WarrantyJob) } as WarrantyJob;
      setData((current) => normalizeData({ ...current, warrantyJobs: [saved, ...current.warrantyJobs] }));
      return saved;
    }

    updateLocal((current) => ({ ...current, warrantyJobs: [job, ...current.warrantyJobs] }));
    return job;
  }

  async function handleChangeJobStatus(jobId: string, status: WarrantyJobStatus) {
    setError(null);
    try {
      await updateWarrantyJob(jobId, { status });
    } catch (statusError) {
      setError(statusError instanceof Error ? statusError.message : "Could not update the job status.");
    }
  }

  async function handleSaveJobNotes(jobId: string, notes: string) {
    setError(null);
    setMessage(null);
    try {
      await updateWarrantyJob(jobId, { notes: notes.trim() || null });
      setMessage("Job notes updated.");
    } catch (noteError) {
      setError(noteError instanceof Error ? noteError.message : "Could not update the notes.");
    }
  }

  async function deleteWarrantyJobs(ids: string[]) {
    if (!ids.length) return;
    if (usingRemote && supabase) {
      const { error: deleteError } = await supabase.from("warranty_jobs").delete().in("id", ids);
      if (deleteError) throw deleteError;
      setData((current) =>
        normalizeData({ ...current, warrantyJobs: current.warrantyJobs.filter((job) => !ids.includes(job.id)) }),
      );
      return;
    }
    updateLocal((current) => ({
      ...current,
      warrantyJobs: current.warrantyJobs.filter((job) => !ids.includes(job.id)),
    }));
  }

  async function handleDeleteJobs(ids: string[]) {
    if (!ids.length) return;
    const label = ids.length === 1 ? "this warranty job" : `${ids.length} warranty jobs`;
    if (!window.confirm(`Delete ${label}? This cannot be undone. Stock movements already recorded are kept.`)) return;
    setError(null);
    setMessage(null);
    try {
      await deleteWarrantyJobs(ids);
      if (ids.includes(selectedWarrantyJobId)) setSelectedWarrantyJobId("");
      setSelectedJobIds((current) => current.filter((id) => !ids.includes(id)));
      setMessage(ids.length === 1 ? "Warranty job deleted." : `${ids.length} warranty jobs deleted.`);
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : "Could not delete the job(s).");
    }
  }

  async function updateWarrantyJob(jobId: string, updates: Partial<WarrantyJob>) {
    if (usingRemote && supabase) {
      const { data: updated, error: updateError } = await supabase
        .from("warranty_jobs")
        .update({ ...updates, updated_at: new Date().toISOString() })
        .eq("id", jobId)
        .select("*")
        .single();
      if (updateError) throw updateError;
      setData((current) =>
        normalizeData({
          ...current,
          warrantyJobs: current.warrantyJobs.map((job) => (job.id === jobId ? (updated as WarrantyJob) : job)),
        }),
      );
      return;
    }

    updateLocal((current) => ({
      ...current,
      warrantyJobs: current.warrantyJobs.map((job) =>
        job.id === jobId ? { ...job, ...updates, updated_at: new Date().toISOString() } : job,
      ),
    }));
  }

  async function saveMovements(movements: Movement[]) {
    const prepared = movements.map((movement) => ({
      ...movement,
      product_condition: movement.product_condition ?? "good",
      movement_status: movement.movement_status ?? "confirmed",
    }));

    if (usingRemote && supabase) {
      const { data: inserted, error: insertError } = await supabase
        .from("stock_movements")
        .insert(prepared.map((movement) => ({ ...movement })))
        .select("*");
      if (insertError) throw insertError;
      setData((current) =>
        normalizeData({ ...current, movements: [...((inserted ?? []) as Movement[]), ...current.movements] }),
      );
      return;
    }

    updateLocal((current) => ({ ...current, movements: [...prepared, ...current.movements] }));
  }

  async function saveMovement(movement: Movement) {
    await saveMovements([movement]);
  }

  async function deleteMovement(movementId: string) {
    if (!window.confirm("Delete this movement?")) return;
    setSubmitting(true);
    setError(null);

    try {
      if (usingRemote && supabase) {
        const { error: deleteError } = await supabase.from("stock_movements").delete().eq("id", movementId);
        if (deleteError) throw deleteError;
        setData((current) =>
          normalizeData({
            ...current,
            movements: current.movements.filter((movement) => movement.id !== movementId),
          }),
        );
      } else {
        updateLocal((current) => ({
          ...current,
          movements: current.movements.filter((movement) => movement.id !== movementId),
        }));
      }

      setMessage("Movement deleted.");
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : "Could not delete movement.");
    } finally {
      setSubmitting(false);
    }
  }

  // Delete several movements at once (used by the electrician history picker).
  async function deleteMovements(ids: string[]) {
    if (!ids.length) return;
    if (!window.confirm(`Delete ${ids.length} movement${ids.length === 1 ? "" : "s"}? This can't be undone.`)) return;
    setSubmitting(true);
    setError(null);
    try {
      if (usingRemote && supabase) {
        const { error: deleteError } = await supabase.from("stock_movements").delete().in("id", ids);
        if (deleteError) throw deleteError;
        setData((current) =>
          normalizeData({ ...current, movements: current.movements.filter((movement) => !ids.includes(movement.id)) }),
        );
      } else {
        updateLocal((current) => ({
          ...current,
          movements: current.movements.filter((movement) => !ids.includes(movement.id)),
        }));
      }
      setMessage(`${ids.length} movement${ids.length === 1 ? "" : "s"} deleted.`);
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : "Could not delete the movements.");
    } finally {
      setSubmitting(false);
    }
  }

  async function purgeHolders(ids: string[]) {
    if (!ids.length) return;
    try {
      if (usingRemote && supabase) {
        const { error: deleteError } = await supabase.from("holders").delete().in("id", ids);
        if (deleteError) throw deleteError;
      }
      updateLocalOrState((current) => ({
        ...current,
        holders: current.holders.filter((holder) => !ids.includes(holder.id)),
      }));
    } catch {
      // Cleanup is best-effort; ignore failures so the app still loads.
    }
  }

  // Save several product lines in one go (batch issue or batch install).
  async function saveBatch(
    lines: { productId: string; quantity: number }[],
    build: (line: { productId: string; quantity: number }) => Movement,
    successMessage: string,
  ) {
    if (!lines.length) {
      setError("Enter a quantity for at least one product.");
      return false;
    }

    setSubmitting(true);
    setError(null);
    setMessage(null);
    try {
      await saveMovements(lines.map(build));
      setMessage(successMessage);
      return true;
    } catch (batchError) {
      setError(batchError instanceof Error ? batchError.message : "Could not save these movements.");
      return false;
    } finally {
      setSubmitting(false);
    }
  }

  function collectLines(quantities: Record<string, string>) {
    return activeProducts
      .map((product) => ({ productId: product.id, quantity: Number(quantities[product.id]) }))
      .filter((line) => Number.isInteger(line.quantity) && line.quantity > 0);
  }

  async function handleGiveStock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const electrician = technicians.find((holder) => holder.id === selectedElectricianId);
    const warehouse = warehouses.find((holder) => holder.id === giveWarehouseId);
    if (!electrician || !warehouse) {
      setError("Choose a warehouse and an electrician.");
      return;
    }

    const lines = collectLines(giveQty);
    for (const line of lines) {
      const available = getBalance(goodBalanceMap, warehouse.id, line.productId);
      if (available < line.quantity) {
        const productName = activeProducts.find((product) => product.id === line.productId)?.name ?? "product";
        setError(`${warehouse.name} only has ${available} of ${productName}.`);
        return;
      }
    }

    const createdAt = new Date().toISOString();
    const ok = await saveBatch(
      lines,
      (line) => ({
        id: crypto.randomUUID(),
        movement_date: giveDate,
        movement_type: "issue",
        product_condition: "good",
        product_id: line.productId,
        quantity: line.quantity,
        from_holder_id: warehouse.id,
        to_holder_id: electrician.id,
        warranty_job_id: null,
        job_number: null,
        customer_name: null,
        reference: giveReference.trim() || null,
        tracking: null,
        notes: null,
        created_at: createdAt,
      }),
      `Stock given to ${electrician.name}.`,
    );
    if (ok) {
      setGiveQty({});
      setGiveReference("");
    }
  }

  async function handleRecordInstall(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const electrician = technicians.find((holder) => holder.id === selectedElectricianId);
    if (!electrician) {
      setError("Choose an electrician.");
      return;
    }

    const lines = collectLines(installQty);
    for (const line of lines) {
      const available = getBalance(goodBalanceMap, electrician.id, line.productId);
      if (available < line.quantity) {
        const productName = activeProducts.find((product) => product.id === line.productId)?.name ?? "product";
        setError(
          `${electrician.name} only has ${available} of ${productName} to install. If a different product was fitted, use Product swap on this page to move the units across first.`,
        );
        return;
      }
    }

    const createdAt = new Date().toISOString();
    const ok = await saveBatch(
      lines,
      (line) => ({
        id: crypto.randomUUID(),
        movement_date: installDate,
        movement_type: "install",
        product_condition: "good",
        product_id: line.productId,
        quantity: line.quantity,
        from_holder_id: electrician.id,
        to_holder_id: null,
        warranty_job_id: null,
        job_number: null,
        customer_name: null,
        reference: installReference.trim() || null,
        tracking: null,
        notes: null,
        created_at: createdAt,
      }),
      `Installation recorded for ${electrician.name}.`,
    );
    if (ok) {
      setInstallQty({});
      setInstallReference("");
    }
  }

  // A printable docket for a stock movement, so a transfer or a return has
  // paperwork that can travel with the stock and be signed at the handover.
  function downloadMovementDocket(input: {
    title: string;
    date: string;
    fromId: string | null;
    toId: string | null;
    reference: string;
    tracking: string;
    condition: ProductCondition;
    notes: string;
    lines: { productId: string; quantity: number }[];
  }) {
    const nameOf = (id: string | null) => data.holders.find((holder) => holder.id === id)?.name ?? "";
    const lines = input.lines
      .map((line) => {
        const product = data.products.find((item) => item.id === line.productId);
        return { product: product?.name ?? "Unknown product", sku: product?.sku ?? null, quantity: line.quantity };
      })
      .filter((line) => line.quantity > 0);
    if (!lines.length) {
      setError("Enter a quantity for at least one product first.");
      return;
    }
    setError(null);
    const fromName = nameOf(input.fromId);
    const toName = nameOf(input.toId);
    // Dockets are filed by what moved and between whom, so they keep the full
    // title rather than the first-name-only form used for slips.
    const who = [fromName, toName].filter(Boolean).join(" to ");
    const fileName = `${input.title}${who ? ` - ${who}` : ""} - ${formatSlipDate(input.date)}.pdf`.replace(
      /[\\/:*?"<>|]/g,
      "-",
    );
    downloadBase64Pdf(
      fileName,
      buildMovementDocketPdfBase64(
        {
          title: input.title,
          date: formatDate(input.date),
          fromName,
          toName,
          reference: input.reference.trim(),
          tracking: input.tracking.trim(),
          condition: conditionLabels[input.condition],
          notes: input.notes.trim(),
          lines,
        },
        logoDataUri || undefined,
      ),
    );
  }

  // Stock moving straight from one electrician to another, without going back
  // through the warehouse. Recorded as a single movement per product so both
  // counts move together and the ledger shows who handed it over.
  async function handleTransferStock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const from = technicians.find((holder) => holder.id === selectedElectricianId);
    const to = technicians.find((holder) => holder.id === transferToId);
    if (!from) {
      setError("Choose an electrician.");
      return;
    }
    if (!to || to.id === from.id) {
      setError("Choose a different electrician to transfer to.");
      return;
    }

    const lines = collectLines(transferQty);
    if (!lines.length) {
      setError("Enter a quantity for at least one product.");
      return;
    }
    for (const line of lines) {
      const available = getBalance(goodBalanceMap, from.id, line.productId);
      if (available < line.quantity) {
        const name = activeProducts.find((product) => product.id === line.productId)?.name ?? "product";
        setError(`${from.name} only has ${available.toLocaleString()} of ${name} to transfer.`);
        return;
      }
    }

    const createdAt = new Date().toISOString();
    const ok = await saveBatch(
      lines,
      (line) => ({
        id: crypto.randomUUID(),
        movement_date: transferDate,
        movement_type: "issue" as MovementType,
        product_condition: "good" as ProductCondition,
        movement_status: "confirmed" as const,
        product_id: line.productId,
        quantity: line.quantity,
        from_holder_id: from.id,
        to_holder_id: to.id,
        warranty_job_id: null,
        job_number: null,
        customer_name: null,
        reference: transferReference.trim() || `Transfer to ${to.name}`,
        tracking: transferTracking.trim() || null,
        notes: `Transferred from ${from.name} to ${to.name}.`,
        created_at: createdAt,
      }),
      `Transferred stock from ${from.name} to ${to.name}.`,
    );
    if (ok) {
      setTransferQty({});
      setTransferReference("");
      setTransferTracking("");
    }
  }

  // An electrician can install more of one product than they were issued when
  // a different product was physically fitted — a hardwired alarm in place of
  // a battery one, say. The count is corrected by swapping the units across,
  // which keeps the overall quantity honest instead of writing stock off.
  async function handleSwapProduct(holderId: string, fromProductId: string, toProductId: string, quantity: number) {
    const holder = data.holders.find((item) => item.id === holderId);
    const fromProduct = data.products.find((item) => item.id === fromProductId);
    const toProduct = data.products.find((item) => item.id === toProductId);
    if (!holder || !fromProduct || !toProduct) return;
    if (fromProduct.id === toProduct.id) {
      setError("Pick a different product to take the stock from.");
      return;
    }
    if (!Number.isInteger(quantity) || quantity <= 0) {
      setError("Enter how many units to swap.");
      return;
    }
    const available = getBalance(goodBalanceMap, holder.id, fromProduct.id);
    if (available < quantity) {
      setError(`${holder.name} only has ${available.toLocaleString()} ${fromProduct.name} to swap.`);
      return;
    }

    setSubmitting(true);
    setError(null);
    setMessage(null);

    const date = today();
    const createdAt = new Date().toISOString();
    const notes = `Product swap: ${quantity} x ${fromProduct.name} fitted in place of ${toProduct.name}.`;
    const base = {
      movement_date: date,
      movement_type: "adjustment" as MovementType,
      product_condition: "good" as ProductCondition,
      movement_status: "confirmed" as const,
      warranty_job_id: null,
      job_number: null,
      customer_name: null,
      reference: "Product swap",
      tracking: null,
      notes,
      created_at: createdAt,
    };

    try {
      await saveMovements([
        {
          ...base,
          id: crypto.randomUUID(),
          product_id: fromProduct.id,
          quantity,
          from_holder_id: holder.id,
          to_holder_id: null,
        },
        {
          ...base,
          id: crypto.randomUUID(),
          product_id: toProduct.id,
          quantity,
          from_holder_id: null,
          to_holder_id: holder.id,
        },
      ]);
      setMessage(
        `Swapped ${quantity.toLocaleString()} ${fromProduct.name} to ${toProduct.name} for ${holder.name}.`,
      );
    } catch (swapError) {
      setError(swapError instanceof Error ? swapError.message : "Could not record the swap.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRecordLoss(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const electrician = technicians.find((holder) => holder.id === selectedElectricianId);
    if (!electrician) {
      setError("Choose an electrician.");
      return;
    }

    const lines = collectLines(lossQty);
    if (!lines.length) {
      setError("Enter a lost quantity for at least one product.");
      return;
    }
    for (const line of lines) {
      const available = getBalance(goodBalanceMap, electrician.id, line.productId);
      if (available < line.quantity) {
        const productName = activeProducts.find((product) => product.id === line.productId)?.name ?? "product";
        setError(`${electrician.name} only has ${available} of ${productName} on record.`);
        return;
      }
    }

    const amount = lossCharged && lossAmount.trim() ? Number(lossAmount) : null;
    const createdAt = new Date().toISOString();
    const ok = await saveBatch(
      lines,
      (line) => ({
        id: crypto.randomUUID(),
        movement_date: lossDate,
        movement_type: "adjustment",
        product_condition: "good",
        product_id: line.productId,
        quantity: line.quantity,
        from_holder_id: electrician.id,
        to_holder_id: null,
        warranty_job_id: null,
        job_number: null,
        customer_name: null,
        reference: "Stock loss",
        tracking: null,
        notes: lossNotes.trim() || null,
        is_loss: true,
        charged: lossCharged,
        charge_amount: amount && Number.isFinite(amount) ? amount : null,
        created_at: createdAt,
      }),
      `Stock loss recorded for ${electrician.name}.`,
    );
    if (ok) {
      setLossQty({});
      setLossAmount("");
      setLossNotes("");
      setLossCharged(false);
    }
  }

  async function updateMovement(movementId: string, updates: Partial<Movement>) {
    if (usingRemote && supabase) {
      const { data: updated, error: updateError } = await supabase
        .from("stock_movements")
        .update(updates)
        .eq("id", movementId)
        .select("*")
        .single();
      if (updateError) throw updateError;
      setData((current) =>
        normalizeData({
          ...current,
          movements: current.movements.map((movement) => (movement.id === movementId ? (updated as Movement) : movement)),
        }),
      );
      return;
    }
    updateLocal((current) => ({
      ...current,
      movements: current.movements.map((movement) => (movement.id === movementId ? { ...movement, ...updates } : movement)),
    }));
  }

  // Confirm a pending pickup: the stock has been collected, so it now lands on
  // the electrician's count. The tracking link is stamped on every line of the
  // batch as the proof of delivery.
  async function confirmPendingPickup(ids: string[], trackingLink: string, mode: FulfilmentMode) {
    if (!ids.length) return;
    setSubmitting(true);
    setError(null);
    setMessage(null);
    const confirmed = { movement_status: "confirmed" as const, tracking: trackingLink };
    try {
      if (usingRemote && supabase) {
        const { error: updateError } = await supabase.from("stock_movements").update(confirmed).in("id", ids);
        if (updateError) throw updateError;
        setData((current) =>
          normalizeData({
            ...current,
            movements: current.movements.map((movement) =>
              ids.includes(movement.id) ? { ...movement, ...confirmed } : movement,
            ),
          }),
        );
      } else {
        updateLocal((current) => ({
          ...current,
          movements: current.movements.map((movement) =>
            ids.includes(movement.id) ? { ...movement, ...confirmed } : movement,
          ),
        }));
      }
      setMessage(
        `${mode === "Delivery" ? "Delivery" : "Pickup"} confirmed. Stock added to the electrician.`,
      );
    } catch (confirmError) {
      setError(
        confirmError instanceof Error
          ? confirmError.message
          : `Could not confirm the ${modeWords[mode].noun}.`,
      );
    } finally {
      setSubmitting(false);
    }
  }

  // A pickup is only approved once there is a tracking link to back it up, so
  // confirming always goes through the modal rather than straight to the save.
  function openPickupConfirm(batch: PendingPickupBatch) {
    setConfirmBatch(batch);
    setConfirmTracking("");
    setConfirmTrackingError(null);
  }

  async function submitPickupConfirm() {
    if (!confirmBatch) return;
    const link = confirmTracking.trim();
    if (!link) {
      setConfirmTrackingError("Add the tracking link before approving this pickup.");
      return;
    }
    setConfirmTrackingError(null);
    await confirmPendingPickup(confirmBatch.ids, link, confirmBatch.mode);
    setConfirmBatch(null);
    setConfirmTracking("");
  }

  // Cancel a pending pickup: it never happened, so the stock goes back to the
  // warehouse by removing the movements entirely.
  async function cancelPendingPickup(batch: PendingPickupBatch) {
    const ids = batch.ids;
    if (!ids.length) return;
    if (!window.confirm(`Cancel this pending ${modeWords[batch.mode].noun}? The stock returns to the warehouse.`)) return;
    setSubmitting(true);
    setError(null);
    setMessage(null);
    try {
      if (usingRemote && supabase) {
        const { error: deleteError } = await supabase.from("stock_movements").delete().in("id", ids);
        if (deleteError) throw deleteError;
        setData((current) =>
          normalizeData({
            ...current,
            movements: current.movements.filter((movement) => !ids.includes(movement.id)),
          }),
        );
      } else {
        updateLocal((current) => ({
          ...current,
          movements: current.movements.filter((movement) => !ids.includes(movement.id)),
        }));
      }
      setMessage(`Pending ${modeWords[batch.mode].noun} cancelled. Stock returned to the warehouse.`);
    } catch (cancelError) {
      setError(
        cancelError instanceof Error
          ? cancelError.message
          : `Could not cancel the pending ${modeWords[batch.mode].noun}.`,
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function toggleLossCharged(movement: Movement) {    setError(null);
    setMessage(null);
    try {
      await updateMovement(movement.id, { charged: !movement.charged });
    } catch (toggleError) {
      setError(toggleError instanceof Error ? toggleError.message : "Could not update the charged status.");
    }
  }

  // Build the slip inputs (recipients + PickupSlipInput) from the current selection.
  function buildSlipForSelected() {
    const electrician = technicians.find((holder) => holder.id === selectedElectricianId);
    if (!electrician) return null;
    const lines: PickupLine[] = activeProducts
      .map((product) => ({
        productName: product.name,
        sku: product.sku,
        quantity: Number(pickupQty[product.id]),
        mode: pickupMode,
      }))
      .filter((line) => Number.isInteger(line.quantity) && line.quantity > 0);
    if (!lines.length) return null;

    const chosenWarehouse = resolveRequestWarehouse();
    const isFreightWarehouse = !chosenWarehouse || chosenWarehouse.id === defaultRequestWarehouse()?.id;
    const slipInput = {
      // Other warehouses show their own name and details on the slip.
      warehouse:
        chosenWarehouse && !isFreightWarehouse
          ? { name: chosenWarehouse.name, address: chosenWarehouse.address, phone: chosenWarehouse.phone }
          : undefined,
      requestDate: formatSlipDate(today()),
      releaseDate: formatSlipDate(pickupReleaseDate),
      recipientName: electrician.name,
      recipientAddress: electrician.address ?? "",
      recipientPhone: electrician.phone ?? "",
      lines,
      notes: pickupNotes,
    };

    const cc = [...pickupConfig.freight.cc];
    if (electrician.email) cc.push(electrician.email);

    return {
      electrician,
      slipInput,
      to: pickupConfig.freight.to,
      cc,
      subject: `${pickupMode === "Delivery" ? "Stock Delivery Request" : "Stock Release Request"} - ${electrician.name} - ${formatSlipDate(pickupReleaseDate)}`,
    };
  }

  // dateValue defaults to today, but pickup-slip attachments pass the requested
  // release date instead, since that is the date the stock actually goes out.
  function attachmentFileName(name: string, dateValue: string = today()) {
    const firstName = name.trim().split(/\s+/)[0] || "Electrician";
    return `${firstName} ${formatSlipDate(dateValue)}.pdf`;
  }

  function defaultSlipMessage(electricianName: string) {
    if (pickupMode === "Delivery") {
      return `Hi Damien,\n\nCould you please pack the stock listed below for ${electricianName} and provide the carton/package dimensions and total weight?\n\nOnce I receive these details, I will send through the shipping labels.`;
    }
    return `Hi Damien,\n\nPlease find our stock release request attached for ${electricianName}, with a requested release date of ${formatSlipDate(
      pickupReleaseDate,
    )}.\n\nCould you please arrange the items for pickup? Let me know if you need anything further.`;
  }

  // Open the review/edit modal for a pickup slip instead of sending straight away.
  function openComposePickupSlip() {
    setError(null);
    setMessage(null);
    const slip = buildSlipForSelected();
    if (!slip) {
      setError("Enter a quantity for at least one product first.");
      return;
    }
    setComposeKind("pickup");
    // Email body: slip table without the footer (footer lives in the PDF).
    setComposeBodyInner(buildPickupSlipInner({ ...slip.slipInput, withFooter: false }));
    setComposeAttachment({
      filename: attachmentFileName(slip.electrician.name, pickupReleaseDate),
      content: buildPickupPdfBase64(slip.slipInput, logoDataUri || undefined),
    });
    setComposeTo(slip.to.join(", "));
    setComposeSubject(slip.subject);
    setComposeCc([...slip.cc, ...pickupConfig.alwaysCc].join(", "));
    setComposeMessage(defaultSlipMessage(slip.electrician.name));
    setComposeOpen(true);
  }

  // Build a monthly stock statement for the selected electrician.
  function buildReportForSelected() {
    const electrician = technicians.find((holder) => holder.id === selectedElectricianId);
    if (!electrician) return null;
    const monthPrefix = today().slice(0, 7);
    const inMonth = (date: string) => date.startsWith(monthPrefix);
    const holderName = (id: string | null) => data.holders.find((holder) => holder.id === id)?.name ?? "";
    const productName = (id: string) => activeProducts.find((product) => product.id === id)?.name ?? "Unknown product";

    const remaining = activeProducts.map((product) => ({
      product: product.name,
      good: getBalance(goodBalanceMap, electrician.id, product.id),
      faulty: getBalance(faultyBalanceMap, electrician.id, product.id),
    }));

    // All good stock ever received by this electrician, oldest first, with exact
    // dates — so a report run in a later month still shows earlier issuances.
    const technicianIds = new Set(technicians.map((holder) => holder.id));
    const isTechnicianTransfer = (movement: Movement) => isTransferBetween(movement, technicianIds);

    // Only stock actually in their hands. Anything still pending is listed in
    // its own In Transit section instead, so it is never counted as received.
    const received = data.movements
      .filter(
        (m) => m.to_holder_id === electrician.id && getMovementCondition(m) === "good" && !isPendingMovement(m),
      )
      .sort((a, b) => a.movement_date.localeCompare(b.movement_date))
      .map((m) => ({
        date: formatDate(m.movement_date),
        // Stock from another electrician reads as a transfer, not a warehouse
        // issue, so the row says where it really came from.
        from: holderName(m.from_holder_id) || (isTechnicianTransfer(m) ? "Transfer in" : "Opening"),
        productId: m.product_id,
        product: productName(m.product_id),
        qty: m.quantity,
      }));

    // Pivot into a row per date and source, with a column per product.
    const receivedProductIds = new Set(received.map((row) => row.productId));
    const receivedProducts = activeProducts
      .filter((product) => receivedProductIds.has(product.id))
      .map((product) => product.name);
    const receivedGroups = new Map<string, { date: string; from: string; items: { product: string; qty: number }[] }>();
    received.forEach((row) => {
      const key = `${row.date}|${row.from}`;
      const group = receivedGroups.get(key) ?? { date: row.date, from: row.from, items: [] };
      const existing = group.items.find((item) => item.product === row.product);
      if (existing) existing.qty += row.qty;
      else group.items.push({ product: row.product, qty: row.qty });
      receivedGroups.set(key, group);
    });
    const receivedByDate = Array.from(receivedGroups.values());

    // Stock handed straight to another electrician. Without this the report
    // showed their count dropping with nothing to account for it.
    const transferredOut = data.movements
      .filter((m) => m.from_holder_id === electrician.id && isTechnicianTransfer(m))
      .sort((a, b) => a.movement_date.localeCompare(b.movement_date))
      .map((m) => ({
        date: formatDate(m.movement_date),
        product: productName(m.product_id),
        to: holderName(m.to_holder_id),
        qty: m.quantity,
        tracking: m.tracking ?? "",
      }));

    // Everything this electrician has returned to a warehouse (good or faulty),
    // oldest first, so returns are visible on the report and not just implied by
    // a lower on-hand count.
    const returned = data.movements
      .filter((m) => m.from_holder_id === electrician.id && m.movement_type === "return")
      .sort((a, b) => a.movement_date.localeCompare(b.movement_date))
      .map((m) => ({
        date: formatDate(m.movement_date),
        product: productName(m.product_id),
        condition: conditionLabels[getMovementCondition(m)],
        to: holderName(m.to_holder_id),
        qty: m.quantity,
      }));

    const weekGroups = new Map<string, Map<string, number>>();
    data.movements
      .filter((m) => m.from_holder_id === electrician.id && m.movement_type === "install" && inMonth(m.movement_date))
      .forEach((m) => {
        const week = weekEndingSunday(m.movement_date);
        const byProduct = weekGroups.get(week) ?? new Map<string, number>();
        byProduct.set(m.product_id, (byProduct.get(m.product_id) ?? 0) + m.quantity);
        weekGroups.set(week, byProduct);
      });
    // Column order for the installs matrix: every product with an install in
    // the period, in the usual product order.
    const installedProductIds = new Set<string>();
    weekGroups.forEach((byProduct) => byProduct.forEach((_qty, pid) => installedProductIds.add(pid)));
    const installProducts = activeProducts
      .filter((product) => installedProductIds.has(product.id))
      .map((product) => product.name);

    const installsByWeek = Array.from(weekGroups.entries())
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([week, byProduct]) => ({
        week: formatWeekEnding(week),
        items: Array.from(byProduct.entries()).map(([pid, qty]) => ({ product: productName(pid), qty })),
      }));

    const lost = data.movements
      .filter((m) => m.is_loss && m.from_holder_id === electrician.id && inMonth(m.movement_date))
      .sort((a, b) => b.movement_date.localeCompare(a.movement_date))
      .map((m) => ({
        date: formatDate(m.movement_date),
        product: productName(m.product_id),
        qty: m.quantity,
        charged: m.charged ? `Charged${m.charge_amount ? ` $${m.charge_amount.toLocaleString()}` : ""}` : "Not charged",
      }));

    // This week's installs (week ending the Sunday of the current week).
    const thisWeek = weekEndingSunday(today());
    const thisWeekGroups = new Map<string, number>();
    data.movements
      .filter(
        (m) =>
          m.from_holder_id === electrician.id &&
          m.movement_type === "install" &&
          weekEndingSunday(m.movement_date) === thisWeek,
      )
      .forEach((m) => thisWeekGroups.set(m.product_id, (thisWeekGroups.get(m.product_id) ?? 0) + m.quantity));
    const installedThisWeek = activeProducts
      .filter((product) => thisWeekGroups.has(product.id))
      .map((product) => ({ product: product.name, qty: thisWeekGroups.get(product.id) ?? 0 }));

    // Stock released to this electrician that has not been confirmed yet. It
    // sits on neither count, so the report calls it out separately.
    const inTransit = data.movements
      .filter((m) => m.to_holder_id === electrician.id && isPendingMovement(m))
      .sort((a, b) => b.movement_date.localeCompare(a.movement_date))
      .map((m) => ({
        date: formatDate(m.movement_date),
        mode: fulfilmentModeOf(m.reference),
        product: productName(m.product_id),
        from: holderName(m.from_holder_id),
        qty: m.quantity,
        tracking: m.tracking ?? "",
      }));

    // Whole-history totals per product, so what was taken can be reconciled
    // against what was fitted. Received less everything that left, plus any
    // adjustments, equals what is on hand.
    const summary = activeProducts
      .map((product) => {
        const mine = data.movements.filter(
          (m) => m.product_id === product.id && getMovementCondition(m) === "good",
        );
        const sum = (predicate: (m: Movement) => boolean) =>
          mine.filter(predicate).reduce((total, m) => total + m.quantity, 0);
        const receivedTotal = sum((m) => m.to_holder_id === electrician.id && !isPendingMovement(m));
        const installed = sum((m) => m.from_holder_id === electrician.id && m.movement_type === "install");
        const returnedTotal = sum((m) => m.from_holder_id === electrician.id && m.movement_type === "return");
        const transferred = sum((m) => m.from_holder_id === electrician.id && isTechnicianTransfer(m));
        const lostTotal = sum((m) => m.from_holder_id === electrician.id && m.is_loss === true);
        // Whatever else left them (adjustments out, swaps, posts), shown as a
        // single signed figure so the row still balances.
        const otherOut = sum(
          (m) =>
            m.from_holder_id === electrician.id &&
            m.movement_type !== "install" &&
            m.movement_type !== "return" &&
            !isTechnicianTransfer(m) &&
            m.is_loss !== true,
        );
        return {
          product: product.name,
          received: receivedTotal,
          installed,
          returned: returnedTotal,
          transferred,
          lost: lostTotal,
          adjustments: otherOut === 0 ? 0 : -otherOut,
          onHand: getBalance(goodBalanceMap, electrician.id, product.id),
        };
      })
      .filter(
        (row) =>
          row.received || row.installed || row.returned || row.transferred || row.lost || row.adjustments || row.onHand,
      );

    const asOfDate = formatDate(today());
    const reportData: StockReportInput = {
      electricianName: electrician.name,
      asOfDate,
      remaining,
      receivedProducts,
      receivedByDate,
      inTransit,
      returned,
      transferredOut,
      summary,
      installProducts,
      installsByWeek,
      lost,
    };

    return {
      electrician,
      reportData,
      asOfDate,
      weekEndingLabel: formatWeekEnding(thisWeek),
      remaining,
      installedThisWeek,
      inTransit,
    };
  }

  function openComposeStockReport() {
    setError(null);
    setMessage(null);
    const report = buildReportForSelected();
    if (!report) {
      setError("Select an electrician first.");
      return;
    }
    const firstName = report.electrician.name.split(" ")[0];
    const bodyInner = buildReportEmailBodyInner({
      asOfDate: report.asOfDate,
      weekEndingLabel: report.weekEndingLabel,
      remaining: report.remaining,
      installedThisWeek: report.installedThisWeek,
      inTransit: report.inTransit,
    });
    const pdf = buildReportPdfBase64(report.reportData, logoDataUri || undefined);

    setComposeKind("report");
    setComposeBodyInner(bodyInner);
    setComposeAttachment({
      filename: attachmentFileName(report.electrician.name),
      content: pdf,
    });
    setComposeTo(report.electrician.email ?? "");
    setComposeCc(pickupConfig.alwaysCc.join(", "));
    setComposeSubject(`Goldsure stock report - ${report.electrician.name} - as of ${report.asOfDate}`);
    setComposeMessage(
      `Hi ${firstName},\n\nHere is your current Goldsure stock report as of ${report.asOfDate}. Your stock on hand and this week's installs are below, with the full report attached as a PDF.`,
    );
    setComposeOpen(true);
  }

  function downloadStockReport() {
    setError(null);
    const report = buildReportForSelected();
    if (!report) {
      setError("Select an electrician first.");
      return;
    }
    downloadBase64Pdf(
      attachmentFileName(report.electrician.name),
      buildReportPdfBase64(report.reportData, logoDataUri || undefined),
    );
  }

  // Build a stock report for a chosen warehouse: current holding plus every
  // movement touching it since a chosen date, so the warehouse can confirm
  // what they should physically be holding.
  function buildWarehouseReportForSelected() {
    const warehouse = warehouses.find((holder) => holder.id === warehouseReportHolderId);
    if (!warehouse) return null;
    const holderName = (id: string | null) => data.holders.find((holder) => holder.id === id)?.name ?? "";
    const productName = (id: string) => activeProducts.find((product) => product.id === id)?.name ?? "Unknown product";

    const onHand = activeProducts.map((product) => ({
      product: product.name,
      good: getBalance(goodBalanceMap, warehouse.id, product.id),
      faulty: getBalance(faultyBalanceMap, warehouse.id, product.id),
    }));

    const since = warehouseReportSince;
    const movements = data.movements
      .filter(
        (movement) =>
          (movement.from_holder_id === warehouse.id || movement.to_holder_id === warehouse.id) &&
          (!since || movement.movement_date >= since),
      )
      .sort(
        (a, b) => a.movement_date.localeCompare(b.movement_date) || (a.created_at ?? "").localeCompare(b.created_at ?? ""),
      )
      .map((movement) => {
        const direction: "in" | "out" = movement.to_holder_id === warehouse.id ? "in" : "out";
        const counterpart = direction === "in" ? holderName(movement.from_holder_id) : holderName(movement.to_holder_id);
        return {
          date: formatDate(movement.movement_date),
          // Flag releases that have not been collected yet, so this history
          // cannot be mistaken for stock that has already landed.
          type: isPendingMovement(movement)
            ? `${movementLabels[movement.movement_type]} (in transit)`
            : movementLabels[movement.movement_type],
          condition: conditionLabels[getMovementCondition(movement)],
          product: productName(movement.product_id),
          direction,
          counterpart,
          qty: movement.quantity,
        };
      });

    // Already off this warehouse's holding but not confirmed as collected, so
    // it is listed separately rather than silently missing.
    const inTransit = data.movements
      .filter((movement) => movement.from_holder_id === warehouse.id && isPendingMovement(movement))
      .sort((a, b) => a.movement_date.localeCompare(b.movement_date))
      .map((movement) => ({
        date: formatDate(movement.movement_date),
        mode: fulfilmentModeOf(movement.reference),
        product: productName(movement.product_id),
        to: holderName(movement.to_holder_id),
        qty: movement.quantity,
      }));

    const asOfDate = formatDate(today());
    const sinceDate = since ? formatDate(since) : "the beginning";
    const reportData = { warehouseName: warehouse.name, asOfDate, sinceDate, onHand, movements, inTransit };
    return { warehouse, reportData, asOfDate, sinceDate };
  }

  function openComposeWarehouseReport() {
    setError(null);
    setMessage(null);
    const report = buildWarehouseReportForSelected();
    if (!report) {
      setError("Choose a warehouse first.");
      return;
    }
    const bodyInner = buildWarehouseReportEmailBodyInner({
      warehouseName: report.warehouse.name,
      asOfDate: report.asOfDate,
      sinceDate: report.sinceDate,
      onHand: report.reportData.onHand,
      inTransit: report.reportData.inTransit,
    });
    const pdf = buildWarehouseReportPdfBase64(report.reportData, logoDataUri || undefined);

    setComposeKind("warehouse");
    setComposeBodyInner(bodyInner);
    setComposeAttachment({
      filename: `${report.warehouse.name} stock report ${formatSlipDate(today())}.pdf`,
      content: pdf,
    });
    setComposeTo(pickupConfig.freight.to.join(", "));
    setComposeCc([...pickupConfig.freight.cc, ...pickupConfig.alwaysCc].join(", "));
    setComposeSubject(`Goldsure warehouse stock report - ${report.warehouse.name} - as of ${report.asOfDate}`);
    setComposeMessage(
      `Hi Damien,\n\nPlease see attached the stock reconciliation report from Goldsure for ${report.warehouse.name}, for your information.\n\nIf you notice any discrepancies, please let us know.`,
    );
    setComposeOpen(true);
  }

  function downloadWarehouseReport() {
    setError(null);
    const report = buildWarehouseReportForSelected();
    if (!report) {
      setError("Choose a warehouse first.");
      return;
    }
    downloadBase64Pdf(
      `${report.warehouse.name} stock report ${formatSlipDate(today())}.pdf`,
      buildWarehouseReportPdfBase64(report.reportData, logoDataUri || undefined),
    );
  }

  // Warranty: ask Specific Freight to pack items for a customer post.
  function openComposePackRequest() {
    setError(null);
    setMessage(null);
    const lines = activeProducts
      .map((product) => ({ product: product.name, sku: product.sku, quantity: Number(packQty[product.id]) }))
      .filter((line) => Number.isInteger(line.quantity) && line.quantity > 0);
    if (!lines.length) {
      setError("Enter a quantity for at least one product to pack.");
      return;
    }

    const requestDate = businessDottedDate();
    const requestType = packType === "warranty" ? "Warranty" : "One-Off Post";
    const reference = packReference.trim() || (packType === "warranty" && selectedWarrantyJob ? selectedWarrantyJob.job_number : "");
    const packInput = { requestType, reference, requestDate, lines };

    setComposeKind("pack");
    setComposeBodyInner(buildPackRequestInner(packInput));
    setComposeAttachment({
      filename: `stock-pickup-request-${requestDate}.pdf`,
      content: buildPackPdfBase64(packInput, logoDataUri || undefined),
    });
    setComposeTo(pickupConfig.freight.to.join(", "));
    setComposeCc([...pickupConfig.freight.cc, ...pickupConfig.alwaysCc].join(", "));
    setComposeSubject(`Stock pickup request - ${requestDate}${reference ? ` - Reference ${reference}` : ""}`);
    setComposeMessage(
      "Hi Damien,\n\nCould you please pack the items listed below for delivery to a customer and provide the carton/package dimensions and total weight?\n\nOnce I receive these details, I will send through the shipping labels.",
    );
    setComposeOpen(true);
  }

  function handleDownloadPickupSlip() {
    setError(null);
    const slip = buildSlipForSelected();
    if (!slip) {
      setError("Enter a quantity for at least one product first.");
      return;
    }
    downloadBase64Pdf(
      attachmentFileName(slip.electrician.name, pickupReleaseDate),
      buildPickupPdfBase64(slip.slipInput, logoDataUri || undefined),
    );
  }

  // After a pickup slip goes out, record the released stock as pending: it
  // leaves the warehouse immediately and waits for the pickup to be confirmed.
  // The warehouse a request is taken from: the chosen one, else Specific Freight.
  function defaultRequestWarehouse() {
    return warehouses.find((holder) => holder.name.toLowerCase().includes("specific freight")) ?? warehouses[0];
  }

  function resolveRequestWarehouse() {
    return warehouses.find((holder) => holder.id === pickupWarehouseId) ?? defaultRequestWarehouse();
  }

  // Emails only go to Specific Freight, so any other warehouse is arranged by hand.
  function isManualRequest() {
    const chosen = resolveRequestWarehouse();
    return pickupManual || !chosen || chosen.id !== defaultRequestWarehouse()?.id;
  }

  // "Arranged manually": no email, but record the request exactly as if the slip
  // had been sent, so the stock leaves the warehouse and shows as in transit.
  async function recordManualRequest() {
    setError(null);
    setMessage(null);
    const electrician = technicians.find((holder) => holder.id === selectedElectricianId);
    const chosen = resolveRequestWarehouse();
    const hasLines = activeProducts.some((product) => {
      const quantity = Number(pickupQty[product.id]);
      return Number.isInteger(quantity) && quantity > 0;
    });
    if (!electrician || !chosen || !hasLines) {
      setError("Enter a quantity for at least one product first.");
      return;
    }
    setSendingSlip(true);
    try {
      await createPendingPickup();
      setPickupQty({});
      setPickupNotes("");
      setMessage(`Request recorded from ${chosen.name} (no email sent). It shows as in transit for ${electrician.name}.`);
    } finally {
      setSendingSlip(false);
    }
  }

  async function createPendingPickup() {
    const electrician = technicians.find((holder) => holder.id === selectedElectricianId);
    if (!electrician) return;
    const freight = resolveRequestWarehouse();
    if (!freight) return;
    const manual = isManualRequest();

    const createdAt = new Date().toISOString();
    const pending = activeProducts
      .map((product) => ({ product, quantity: Number(pickupQty[product.id]) }))
      .filter((line) => Number.isInteger(line.quantity) && line.quantity > 0)
      .map((line) => ({
        id: crypto.randomUUID(),
        movement_date: pickupReleaseDate,
        movement_type: "issue" as MovementType,
        product_condition: "good" as ProductCondition,
        movement_status: "pending" as const,
        product_id: line.product.id,
        quantity: line.quantity,
        from_holder_id: freight.id,
        to_holder_id: electrician.id,
        warranty_job_id: null,
        job_number: null,
        customer_name: null,
        reference: manual ? `${pickupMode} request (manual)` : `${pickupMode} slip`,
        tracking: null,
        notes: pickupNotes.trim() || null,
        created_at: createdAt,
      }));

    if (!pending.length) return;
    try {
      await saveMovements(pending);
    } catch (pendingError) {
      setError(
        pendingError instanceof Error
          ? `${manual ? "Request" : "Email sent, but the pending pickup"} could not be recorded: ${pendingError.message}`
          : `${manual ? "Request" : "Email sent, but the pending pickup"} could not be recorded.`,
      );
    }
  }

  // Send whatever is in the compose modal (pickup slip or stock report).
  async function confirmSendEmail() {
    const parseEmails = (value: string) =>
      value
        .split(/[,;\s]+/)
        .map((entry) => entry.trim())
        .filter(Boolean);
    const to = parseEmails(composeTo);
    if (!to.length) {
      setError("Enter at least one To address.");
      return;
    }

    // Always CC the configured address(es), deduped and never doubling up with a
    // To recipient (case-insensitive).
    const seen = new Set(to.map((address) => address.toLowerCase()));
    const cc: string[] = [];
    for (const address of [...parseEmails(composeCc), ...pickupConfig.alwaysCc]) {
      const key = address.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      cc.push(address);
    }

    // Email clients block data-URI images, so the signature logo must be a
    // hosted absolute URL (served from this deployed app).
    const signatureLogoUrl = `${window.location.origin}${pickupConfig.logoVerticalPath}`;
    const html = wrapDocument(`${messageToHtml(composeMessage)}${composeBodyInner}${buildSignatureHtml(signatureLogoUrl)}`);

    setSendingSlip(true);
    setError(null);
    setMessage(null);
    try {
      const response = await fetch("/api/send-pickup-slip", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          to,
          cc,
          subject: composeSubject,
          html,
          attachments: composeAttachment ? [composeAttachment] : undefined,
        }),
      });
      const result = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) {
        throw new Error(result.error || "Could not send the email.");
      }
      const label =
        composeKind === "report"
          ? "Stock report"
          : composeKind === "pack"
            ? "Pack request"
            : composeKind === "warehouse"
              ? "Warehouse report"
              : "Pickup slip";
      setMessage(`${label} emailed to ${to.join(", ")}.`);
      setComposeOpen(false);
      if (composeKind === "pickup") {
        // The warehouse has released this stock, so it leaves their count now
        // and sits as a pending pickup until the electrician collects it.
        await createPendingPickup();
        setPickupQty({});
        setPickupNotes("");
      }
      if (composeKind === "pack") {
        setPackQty({});
        setPackReference("");
      }
    } catch (sendError) {
      setError(sendError instanceof Error ? sendError.message : "Could not send the email.");
    } finally {
      setSendingSlip(false);
    }
  }

  async function removeHolder(holderId: string) {
    const holder = data.holders.find((item) => item.id === holderId);
    if (!holder) return;

    const hasHistory = data.movements.some(
      (movement) => movement.from_holder_id === holderId || movement.to_holder_id === holderId,
    );

    const confirmMessage = hasHistory
      ? `${holder.name} has stock movements, so their history stays for the records. Hide them from the lists?`
      : `Remove ${holder.name}?`;
    if (!window.confirm(confirmMessage)) return;

    setSubmitting(true);
    setError(null);
    setMessage(null);

    try {
      if (hasHistory) {
        if (usingRemote && supabase) {
          const { error: updateError } = await supabase
            .from("holders")
            .update({ active: false })
            .eq("id", holderId);
          if (updateError) throw updateError;
          setData((current) =>
            normalizeData({
              ...current,
              holders: current.holders.map((item) => (item.id === holderId ? { ...item, active: false } : item)),
            }),
          );
        } else {
          updateLocal((current) => ({
            ...current,
            holders: current.holders.map((item) => (item.id === holderId ? { ...item, active: false } : item)),
          }));
        }
        setMessage(`${holder.name} hidden. Their past movements are kept.`);
      } else {
        if (usingRemote && supabase) {
          const { error: deleteError } = await supabase.from("holders").delete().eq("id", holderId);
          if (deleteError) throw deleteError;
        }
        updateLocalOrState((current) => ({
          ...current,
          holders: current.holders.filter((item) => item.id !== holderId),
        }));
        setMessage(`${holder.name} removed.`);
      }
    } catch (removeError) {
      setError(removeError instanceof Error ? removeError.message : "Could not remove this holder.");
    } finally {
      setSubmitting(false);
    }
  }

  async function removeProduct(productId: string) {
    const product = data.products.find((item) => item.id === productId);
    if (!product) return;

    const hasHistory = data.movements.some((movement) => movement.product_id === productId);

    const confirmMessage = hasHistory
      ? `${product.name} has stock movements, so its history stays for the records. Hide it from the lists?`
      : `Remove ${product.name}?`;
    if (!window.confirm(confirmMessage)) return;

    setSubmitting(true);
    setError(null);
    setMessage(null);

    try {
      if (hasHistory) {
        if (usingRemote && supabase) {
          const { error: updateError } = await supabase
            .from("products")
            .update({ active: false })
            .eq("id", productId);
          if (updateError) throw updateError;
          setData((current) =>
            normalizeData({
              ...current,
              products: current.products.map((item) => (item.id === productId ? { ...item, active: false } : item)),
            }),
          );
        } else {
          updateLocal((current) => ({
            ...current,
            products: current.products.map((item) => (item.id === productId ? { ...item, active: false } : item)),
          }));
        }
        setMessage(`${product.name} hidden. Its past movements are kept.`);
      } else {
        if (usingRemote && supabase) {
          const { error: deleteError } = await supabase.from("products").delete().eq("id", productId);
          if (deleteError) throw deleteError;
        }
        updateLocalOrState((current) => ({
          ...current,
          products: current.products.filter((item) => item.id !== productId),
        }));
        setMessage(`${product.name} removed.`);
      }
    } catch (removeError) {
      setError(removeError instanceof Error ? removeError.message : "Could not remove this product.");
    } finally {
      setSubmitting(false);
    }
  }

  async function seedWorkbookSnapshot() {
    setSubmitting(true);
    setError(null);
    setMessage(null);

    try {
      if (usingRemote && supabase) {
        const seed = createRemoteSeed();
        const { error: productsError } = await supabase.from("products").insert(seed.products);
        if (productsError) throw productsError;
        const { error: holdersError } = await supabase.from("holders").insert(seed.holders);
        if (holdersError) throw holdersError;
        const { error: movementsError } = await supabase.from("stock_movements").insert(seed.movements);
        if (movementsError) throw movementsError;
        setData(seed);
      } else {
        const seed = cloneLocalSeed();
        updateLocal(seed);
      }

      setMessage("Workbook snapshot loaded.");
    } catch (seedError) {
      setError(seedError instanceof Error ? seedError.message : "Could not load workbook snapshot.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleAddProduct(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = productName.trim();
    if (!name) return;

    setSubmitting(true);
    setError(null);
    setMessage(null);

    try {
      await saveProduct({
        id: crypto.randomUUID(),
        name,
        sku: productSku.trim() || null,
        active: true,
      });
      setProductName("");
      setProductSku("");
      setMessage("Product added.");
    } catch (productError) {
      setError(productError instanceof Error ? productError.message : "Could not add product.");
    } finally {
      setSubmitting(false);
    }
  }

  function resetHolderForm() {
    setEditingHolderId(null);
    setHolderName("");
    setHolderType("technician");
    setHolderPhone("");
    setHolderAddress("");
    setHolderEmail("");
  }

  function startEditHolder(holder: Holder) {
    setEditingHolderId(holder.id);
    setHolderName(holder.name);
    setHolderType(holder.holder_type);
    setHolderPhone(holder.phone ?? "");
    setHolderAddress(holder.address ?? "");
    setHolderEmail(holder.email ?? "");
    setActiveTab("setup");
  }

  async function handleAddHolder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = holderName.trim();
    if (!name) return;

    const fields = {
      name,
      holder_type: holderType,
      phone: holderPhone.trim() || null,
      address: holderAddress.trim() || null,
      email: holderEmail.trim() || null,
    };

    setSubmitting(true);
    setError(null);
    setMessage(null);

    try {
      if (editingHolderId) {
        await updateHolder(editingHolderId, fields);
        setMessage(`${name} updated.`);
      } else {
        await saveHolder({ id: crypto.randomUUID(), active: true, ...fields });
        setMessage(`${name} added.`);
      }
      resetHolderForm();
    } catch (holderError) {
      setError(holderError instanceof Error ? holderError.message : "Could not save this holder.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleAddMovement(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setMessage(null);

    if (!productId) {
      setError("Choose a product.");
      return;
    }

    const isReconcile = movementType === "adjustment" && adjustmentDirection === "set";
    let fromId: string | null = null;
    let toId: string | null = null;
    let parsedQuantity: number;
    let autoReference: string | null = null;
    let autoNotes: string | null = null;

    if (isReconcile) {
      // Reconcile a holder's count to a physically counted total: work out the
      // difference and record it as an adjustment with a clear stocktake note.
      const holder = fromHolderId || activeHolders[0]?.id || null;
      if (!holder) {
        setError("Choose a holder to reconcile.");
        return;
      }
      const counted = Number(countedTotal);
      if (countedTotal.trim() === "" || !Number.isInteger(counted) || counted < 0) {
        setError("Enter the counted total as a whole number (0 or more).");
        return;
      }
      const system = getBalance(moveCondition === "faulty" ? faultyBalanceMap : goodBalanceMap, holder, productId);
      const delta = counted - system;
      if (delta === 0) {
        setError("The counted total already matches the system count — no adjustment needed.");
        return;
      }
      parsedQuantity = Math.abs(delta);
      if (delta > 0) toId = holder;
      else fromId = holder;
      const holderLabel = data.holders.find((item) => item.id === holder)?.name ?? "holder";
      autoReference = reference.trim() || "Stocktake";
      autoNotes = `Stocktake (${moveCondition}): ${holderLabel} system ${system} to counted ${counted} (${
        delta > 0 ? "+" : ""
      }${delta}).${notes.trim() ? ` ${notes.trim()}` : ""}`;
    } else {
      parsedQuantity = Number(quantity);
      if (!Number.isInteger(parsedQuantity) || parsedQuantity <= 0) {
        setError("Choose a product and enter a whole quantity above zero.");
        return;
      }

      if (movementType === "opening" || movementType === "receive") {
        toId = toHolderId || warehouses[0]?.id || activeHolders[0]?.id || null;
      }

      if (movementType === "issue") {
        fromId = fromHolderId || warehouses[0]?.id || null;
        toId = toHolderId || technicians[0]?.id || null;
      }

      if (movementType === "return") {
        fromId = fromHolderId || technicians[0]?.id || null;
        toId = toHolderId || warehouses[0]?.id || null;
      }

      // Marking stock faulty happens in place: the same holder loses good stock
      // and gains the same amount of faulty stock.
      if (movementType === "mark_faulty") {
        fromId = fromHolderId || technicians[0]?.id || activeHolders[0]?.id || null;
      }

      if (movementType === "warehouse_transfer") {
        fromId = fromHolderId || warehouses[0]?.id || null;
        toId = toHolderId || null;
        if (!fromId || !toId || fromId === toId) {
          setError("Choose two different warehouses to transfer between.");
          return;
        }
      }

      // Tested OK happens in place: the warehouse loses faulty stock and gains
      // the same amount of good stock.
      if (movementType === "tested_good" || movementType === "supplier_return") {
        fromId = fromHolderId || warehouses[0]?.id || null;
      }

      if (movementType === "supplier_replacement") {
        toId = toHolderId || warehouses[0]?.id || null;
      }

      if (movementType === "install") {
        fromId = fromHolderId || technicians[0]?.id || null;
      }

      if (movementType === "adjustment") {
        const selectedHolder = fromHolderId || activeHolders[0]?.id || null;
        if (adjustmentDirection === "in") {
          toId = selectedHolder;
        } else {
          fromId = selectedHolder;
        }
      }
    }

    if (!fromId && !toId) {
      setError("Choose a holder for this movement.");
      return;
    }

    // Only a return can move faulty stock; everything else is good stock.
    const condition: ProductCondition =
      movementType === "return" || movementType === "warehouse_transfer" || isReconcile
        ? moveCondition
        : movementType === "tested_good" || movementType === "supplier_return"
          ? "faulty"
          : "good";

    if (fromId) {
      const balanceForCondition = condition === "faulty" ? faultyBalanceMap : goodBalanceMap;
      const available = getBalance(balanceForCondition, fromId, productId);
      if (available < parsedQuantity) {
        const holder = data.holders.find((item) => item.id === fromId)?.name ?? "Selected holder";
        setError(`${holder} has ${available} ${condition} available for this product.`);
        return;
      }
    }

    setSubmitting(true);

    try {
      if (movementType === "mark_faulty") {
        // One holder's good stock becomes faulty: take it out of good and add
        // the same amount to faulty for that holder.
        const base = {
          movement_date: movementDate,
          movement_type: "mark_faulty" as MovementType,
          product_id: productId,
          quantity: parsedQuantity,
          warranty_job_id: null,
          job_number: null,
          customer_name: null,
          reference: reference.trim() || null,
          tracking: null,
          notes: notes.trim() || "Good stock marked faulty.",
          created_at: new Date().toISOString(),
        };
        await saveMovements([
          { ...base, id: crypto.randomUUID(), product_condition: "good", from_holder_id: fromId, to_holder_id: null },
          { ...base, id: crypto.randomUUID(), product_condition: "faulty", from_holder_id: null, to_holder_id: fromId },
        ]);
      } else if (movementType === "tested_good") {
        const base = {
          movement_date: movementDate,
          movement_type: "tested_good" as MovementType,
          product_id: productId,
          quantity: parsedQuantity,
          warranty_job_id: null,
          job_number: null,
          customer_name: null,
          reference: reference.trim() || null,
          tracking: null,
          notes: notes.trim() || "Faulty stock tested OK and marked good.",
          created_at: new Date().toISOString(),
        };
        await saveMovements([
          { ...base, id: crypto.randomUUID(), product_condition: "faulty", from_holder_id: fromId, to_holder_id: null },
          { ...base, id: crypto.randomUUID(), product_condition: "good", from_holder_id: null, to_holder_id: fromId },
        ]);
      } else {
        await saveMovement({
          id: crypto.randomUUID(),
          movement_date: movementDate,
          movement_type: movementType,
          product_condition: condition,
          product_id: productId,
          quantity: parsedQuantity,
          from_holder_id: fromId,
          to_holder_id: toId,
          warranty_job_id: null,
          job_number: null,
          customer_name: null,
          reference: autoReference ?? (reference.trim() || null),
          tracking: tracking.trim() || null,
          notes: autoNotes ?? (notes.trim() || null),
          created_at: new Date().toISOString(),
        });
      }

      setQuantity("1");
      setReference("");
      setTracking("");
      setNotes("");
      setMoveCondition("good");
      setCountedTotal("");
      setMessage(isReconcile ? "Stock reconciled." : "Movement saved.");
      setActiveTab("dashboard");
    } catch (movementError) {
      setError(movementError instanceof Error ? movementError.message : "Could not save movement.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleCreateWarrantyJob(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const jobNumber = warrantyJobNumber.trim();
    const customerName = warrantyCustomerName.trim();

    if (!jobNumber || !customerName) {
      setError("Enter a job number and customer name.");
      return;
    }

    setSubmitting(true);
    setError(null);
    setMessage(null);

    try {
      const saved = await saveWarrantyJob({
        id: crypto.randomUUID(),
        job_number: jobNumber,
        customer_name: customerName,
        customer_phone: warrantyCustomerPhone.trim() || null,
        customer_address: warrantyCustomerAddress.trim() || null,
        status: "open",
        job_type: warrantyJobType,
        notes: warrantyJobNotes.trim() || null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });

      setSelectedWarrantyJobId(saved.id);
      setWarrantyJobNumber("");
      setWarrantyCustomerName("");
      setWarrantyCustomerPhone("");
      setWarrantyCustomerAddress("");
      setWarrantyJobNotes("");
      setWarrantyJobType("warranty");
      setMessage(`${warrantyJobType === "oneoff" ? "One-off post" : "Warranty"} job created.`);
    } catch (jobError) {
      setError(jobError instanceof Error ? jobError.message : "Could not create warranty job.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handlePostStockToCustomer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedWarrantyJob) {
      setError("Select a warranty job first.");
      return;
    }

    const parsedQuantity = Number(postQuantity);
    if (!postProductId || !postWarehouseId || !Number.isInteger(parsedQuantity) || parsedQuantity <= 0) {
      setError("Choose a product, warehouse, and whole quantity above zero.");
      return;
    }

    const available = getBalance(goodBalanceMap, postWarehouseId, postProductId);
    if (available < parsedQuantity) {
      const holder = data.holders.find((item) => item.id === postWarehouseId)?.name ?? "Selected warehouse";
      setError(`${holder} has ${available} available for this product.`);
      return;
    }

    setSubmitting(true);
    setError(null);
    setMessage(null);

    try {
      await saveMovement({
        id: crypto.randomUUID(),
        movement_date: warrantyDate,
        movement_type: "customer_post",
        product_condition: "good",
        product_id: postProductId,
        quantity: parsedQuantity,
        from_holder_id: postWarehouseId,
        to_holder_id: null,
        warranty_job_id: selectedWarrantyJob.id,
        job_number: selectedWarrantyJob.job_number,
        customer_name: selectedWarrantyJob.customer_name,
        reference: postReference.trim() || null,
        tracking: postTracking.trim() || null,
        notes: "Posted replacement stock to customer.",
        created_at: new Date().toISOString(),
      });

      if (selectedWarrantyJob.status === "open") {
        await updateWarrantyJob(selectedWarrantyJob.id, { status: "posted" });
      }

      setPostQuantity("1");
      setPostReference("");
      setPostTracking("");
      setMessage("Customer stock posting saved.");
    } catch (postError) {
      setError(postError instanceof Error ? postError.message : "Could not post stock to customer.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRecordChangeover(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedWarrantyJob) {
      setError("Select a warranty job first.");
      return;
    }

    const parsedQuantity = Number(changeQuantity);
    if (!changeProductId || !changeTechnicianId || !Number.isInteger(parsedQuantity) || parsedQuantity <= 0) {
      setError("Choose an electrician, product, and whole quantity above zero.");
      return;
    }

    const available = getBalance(goodBalanceMap, changeTechnicianId, changeProductId);
    if (available < parsedQuantity) {
      const holder = data.holders.find((item) => item.id === changeTechnicianId)?.name ?? "Selected electrician";
      setError(`${holder} has ${available} good stock available for this product.`);
      return;
    }

    setSubmitting(true);
    setError(null);
    setMessage(null);

    const createdAt = new Date().toISOString();
    const common = {
      movement_date: warrantyDate,
      product_id: changeProductId,
      quantity: parsedQuantity,
      warranty_job_id: selectedWarrantyJob.id,
      job_number: selectedWarrantyJob.job_number,
      customer_name: selectedWarrantyJob.customer_name,
      reference: selectedWarrantyJob.job_number,
      tracking: null,
      created_at: createdAt,
    };

    try {
      await saveMovements([
        {
          ...common,
          id: crypto.randomUUID(),
          movement_type: "install",
          product_condition: "good",
          from_holder_id: changeTechnicianId,
          to_holder_id: null,
          notes: changeNotes.trim() || "Warranty changeover: good stock installed.",
        },
        {
          ...common,
          id: crypto.randomUUID(),
          movement_type: "faulty_collect",
          product_condition: "faulty",
          from_holder_id: null,
          to_holder_id: changeTechnicianId,
          notes: changeNotes.trim() || "Faulty alarm collected and held by electrician.",
        },
      ]);

      const posted = sumJobMovement(selectedWarrantyJob, data.movements, "customer_post", "good");
      const installed = sumJobMovement(selectedWarrantyJob, data.movements, "install", "good") + parsedQuantity;
      if (selectedWarrantyJob.status !== "cancelled" && posted > 0 && installed >= posted) {
        await updateWarrantyJob(selectedWarrantyJob.id, { status: "completed" });
      }

      setChangeQuantity("1");
      setChangeNotes("");
      setMessage("Warranty changeover recorded.");
    } catch (changeError) {
      setError(changeError instanceof Error ? changeError.message : "Could not record changeover.");
    } finally {
      setSubmitting(false);
    }
  }

  const hasAnyData = data.products.length > 0 || data.holders.length > 0 || data.movements.length > 0;

  return (
    <main className="app-shell">
      <aside className="sidebar">
        <header className="topbar">
          <div className="brand">
            <img
              className="brand-logo"
              src="/assets/goldsure-logo-horizontal.png"
              alt="Goldsure"
              onError={(event) => {
                event.currentTarget.onerror = null;
                event.currentTarget.src = "/assets/goldsure-logo.png";
              }}
            />
            <span className="brand-sub">Stock tracker</span>
          </div>
        </header>

        <nav className="tabs" aria-label="Views">
          <button
            className={activeTab === "dashboard" ? "active" : ""}
            type="button"
            aria-current={activeTab === "dashboard" ? "page" : undefined}
            onClick={() => setActiveTab("dashboard")}
          >
            <Boxes size={18} />
            Dashboard
          </button>
          <button
            className={activeTab === "daily" ? "active" : ""}
            type="button"
            aria-current={activeTab === "daily" ? "page" : undefined}
            onClick={() => setActiveTab("daily")}
          >
            <CalendarDays size={18} />
            Daily installs
          </button>
          <button
            className={activeTab === "electricians" ? "active" : ""}
            type="button"
            aria-current={activeTab === "electricians" ? "page" : undefined}
            onClick={() => setActiveTab("electricians")}
          >
            <HardHat size={18} />
            Electricians
          </button>
          <button
            className={activeTab === "warranty" ? "active" : ""}
            type="button"
            aria-current={activeTab === "warranty" ? "page" : undefined}
            onClick={() => setActiveTab("warranty")}
          >
            <ClipboardList size={18} />
            Warranty
          </button>
          <button
            className={activeTab === "warehouseReport" ? "active" : ""}
            type="button"
            aria-current={activeTab === "warehouseReport" ? "page" : undefined}
            onClick={() => setActiveTab("warehouseReport")}
          >
            <Factory size={18} />
            Warehouse Report
          </button>
          <button
            className={activeTab === "movements" ? "active" : ""}
            type="button"
            aria-current={activeTab === "movements" ? "page" : undefined}
            onClick={() => setActiveTab("movements")}
          >
            <RefreshCw size={18} />
            Movements
          </button>
          <button
            className={activeTab === "setup" ? "active" : ""}
            type="button"
            aria-current={activeTab === "setup" ? "page" : undefined}
            onClick={() => setActiveTab("setup")}
          >
            <Wrench size={18} />
            Setup
          </button>
        </nav>

        <div className="sidebar-footer">
          <span className={`status-pill ${usingRemote ? "cloud" : "local"}`}>
            {usingRemote ? <Cloud size={16} /> : <Database size={16} />}
            {usingRemote ? "Shared cloud" : "This device only"}
          </span>
        </div>
      </aside>

      <section className="app-main">
        <header className="page-header">
          <div>
            <span>{tabMeta[activeTab].section}</span>
            <h1>{tabMeta[activeTab].title}</h1>
          </div>
          <button
            className="secondary-button"
            type="button"
            disabled={loading || !hasAnyData}
            onClick={() => {
              setError(null);
              void import("./excelExport")
                .then(({ downloadStockTrackerExcel }) => downloadStockTrackerExcel(data))
                .catch((downloadError) => {
                  setError(downloadError instanceof Error ? downloadError.message : "Could not create the Excel download.");
                });
            }}
          >
            <Download size={18} />
            Download Excel
          </button>
        </header>

        <div className="page-content">
          {loading ? (
        <section className="loading-panel">
          <RefreshCw className="spin" size={24} />
          Loading stock data
        </section>
      ) : (
        <>
          {error ? <div className="notice error">{error}</div> : null}
          {message ? <div className="notice success">{message}</div> : null}

          {!hasAnyData ? (
            <section className="empty-state">
              <Boxes size={36} />
              <h2>No stock data yet</h2>
              <button className="primary-button" type="button" onClick={seedWorkbookSnapshot} disabled={submitting}>
                <DownloadCloud size={18} />
                Load workbook snapshot
              </button>
            </section>
          ) : null}

          {activeTab === "dashboard" ? (
            <DashboardView
              activeHolders={visibleDashboardHolders}
              activeProducts={activeProducts}
              balanceMap={goodBalanceMap}
              faultyBalanceMap={faultyBalanceMap}
              supplierOwed={supplierOwed}
              pendingBalanceMap={pendingBalanceMap}
              latestMovement={latestMovement}
              negativeBalances={negativeBalances}
              productTotals={productTotals}
              specificFreightTotals={specificFreightTotals}
              totalStock={totalStock}
              lossSummary={lossSummary}
              seedWorkbookSnapshot={seedWorkbookSnapshot}
              canSeed={!hasAnyData}
              submitting={submitting}
              pendingPickups={pendingPickups}
              pendingTotal={pendingTotal}
              onConfirmPickup={openPickupConfirm}
              onCancelPickup={cancelPendingPickup}
            />
          ) : null}

          {activeTab === "daily" ? (
            <DailyInstallsView
              movements={data.movements}
              electricians={technicians}
              products={activeProducts}
              balanceMap={goodBalanceMap}
              live={usingRemote}
              lastSynced={lastSynced}
              refreshing={refreshing}
              onRefresh={() => void refreshQuietly()}
            />
          ) : null}

          {activeTab === "warehouseReport" ? (
            <WarehouseReportView
              warehouses={warehouses}
              warehouseReportHolderId={warehouseReportHolderId}
              setWarehouseReportHolderId={setWarehouseReportHolderId}
              warehouseReportSince={warehouseReportSince}
              setWarehouseReportSince={setWarehouseReportSince}
              onEmailWarehouseReport={openComposeWarehouseReport}
              onDownloadWarehouseReport={downloadWarehouseReport}
              sendingSlip={sendingSlip}
            />
          ) : null}

          {activeTab === "movements" && ledgerFull ? (
            <LedgerView
              data={data}
              filteredMovements={filteredMovements}
              movementFilter={movementFilter}
              searchTerm={searchTerm}
              submitting={submitting}
              deleteMovement={deleteMovement}
              deleteMovements={deleteMovements}
              setMovementFilter={setMovementFilter}
              setSearchTerm={setSearchTerm}
              full
              holders={activeHolders}
              holderId={ledgerHolderId}
              setHolderId={setLedgerHolderId}
              onBack={() => {
                setLedgerFull(false);
                setLedgerHolderId("");
              }}
            />
          ) : null}

          {activeTab === "movements" && !ledgerFull ? (
            <section className="workspace-grid">
              <MovementForm
                onDownloadDocket={() =>
                  downloadMovementDocket({
                    title: movementDocketTitles[movementType],
                    date: movementDate,
                    fromId: fromHolderId || null,
                    toId: toHolderId || null,
                    reference,
                    tracking,
                    condition: moveCondition,
                    notes,
                    lines: [{ productId, quantity: Number(quantity) }],
                  })
                }
                activeHolders={activeHolders}
                activeProducts={activeProducts}
                adjustmentDirection={adjustmentDirection}
                balanceMap={goodBalanceMap}
                faultyBalanceMap={faultyBalanceMap}
                moveCondition={moveCondition}
                setMoveCondition={setMoveCondition}
                countedTotal={countedTotal}
                setCountedTotal={setCountedTotal}
                fromHolderId={fromHolderId}
                movementDate={movementDate}
                movementType={movementType}
                notes={notes}
                productId={productId}
                quantity={quantity}
                reference={reference}
                submitting={submitting}
                technicians={technicians}
                toHolderId={toHolderId}
                tracking={tracking}
                warehouses={warehouses}
                setAdjustmentDirection={setAdjustmentDirection}
                setFromHolderId={setFromHolderId}
                setMovementDate={setMovementDate}
                setMovementType={setMovementType}
                setNotes={setNotes}
                setProductId={setProductId}
                setQuantity={setQuantity}
                setReference={setReference}
                setToHolderId={setToHolderId}
                setTracking={setTracking}
                onSubmit={handleAddMovement}
              />

              <LedgerView
                data={data}
                filteredMovements={filteredMovements}
                movementFilter={movementFilter}
                searchTerm={searchTerm}
                submitting={submitting}
                deleteMovement={deleteMovement}
                deleteMovements={deleteMovements}
                setMovementFilter={setMovementFilter}
                setSearchTerm={setSearchTerm}
                onOpenFull={() => setLedgerFull(true)}
              />
            </section>
          ) : null}

          {activeTab === "electricians" ? (
            <ElectriciansView
              technicians={technicians}
              warehouses={warehouses}
              activeProducts={activeProducts}
              goodBalanceMap={goodBalanceMap}
              faultyBalanceMap={faultyBalanceMap}
              data={data}
              selectedElectricianId={selectedElectricianId}
              giveWarehouseId={giveWarehouseId}
              giveDate={giveDate}
              giveReference={giveReference}
              giveQty={giveQty}
              installDate={installDate}
              installReference={installReference}
              installQty={installQty}
              submitting={submitting}
              setSelectedElectricianId={setSelectedElectricianId}
              setGiveWarehouseId={setGiveWarehouseId}
              setGiveDate={setGiveDate}
              setGiveReference={setGiveReference}
              setGiveQty={setGiveQty}
              setInstallDate={setInstallDate}
              setInstallReference={setInstallReference}
              setInstallQty={setInstallQty}
              pickupReleaseDate={pickupReleaseDate}
              pickupQty={pickupQty}
              pickupNotes={pickupNotes}
              pickupMode={pickupMode}
              pickupWarehouseId={pickupWarehouseId}
              setPickupWarehouseId={setPickupWarehouseId}
              pickupManual={pickupManual}
              setPickupManual={setPickupManual}
              onRecordManualRequest={recordManualRequest}
              sendingSlip={sendingSlip}
              setPickupReleaseDate={setPickupReleaseDate}
              setPickupQty={setPickupQty}
              setPickupNotes={setPickupNotes}
              setPickupMode={setPickupMode}
              lossDate={lossDate}
              lossQty={lossQty}
              lossCharged={lossCharged}
              lossAmount={lossAmount}
              lossNotes={lossNotes}
              setLossDate={setLossDate}
              setLossQty={setLossQty}
              setLossCharged={setLossCharged}
              setLossAmount={setLossAmount}
              setLossNotes={setLossNotes}
              onGiveStock={handleGiveStock}
              onRecordInstall={handleRecordInstall}
              onRecordLoss={handleRecordLoss}
              onSwapProduct={handleSwapProduct}
              transferToId={transferToId}
              transferDate={transferDate}
              transferReference={transferReference}
              transferTracking={transferTracking}
              transferQty={transferQty}
              setTransferToId={setTransferToId}
              setTransferDate={setTransferDate}
              setTransferReference={setTransferReference}
              setTransferTracking={setTransferTracking}
              setTransferQty={setTransferQty}
              onTransferStock={handleTransferStock}
              onDownloadTransferDocket={() => {
                const to = technicians.find((holder) => holder.id === transferToId);
                downloadMovementDocket({
                  title: "Stock Transfer",
                  date: transferDate,
                  fromId: selectedElectricianId,
                  toId: transferToId || null,
                  reference: transferReference || (to ? `Transfer to ${to.name}` : "Transfer"),
                  tracking: transferTracking,
                  condition: "good",
                  notes: "",
                  lines: collectLines(transferQty),
                });
              }}
              onToggleLossCharged={toggleLossCharged}
              onDeleteMovement={deleteMovement}
              onDeleteMovements={deleteMovements}
              onDownloadPickupSlip={handleDownloadPickupSlip}
              onSendPickupSlip={openComposePickupSlip}
              pendingPickups={pendingPickups}
              onConfirmPickup={openPickupConfirm}
              onCancelPickup={cancelPendingPickup}
              onEmailReport={openComposeStockReport}
              onDownloadReport={downloadStockReport}
              onViewHistory={(electricianId) => {
                setSearchTerm("");
                setMovementFilter("all");
                setLedgerHolderId(electricianId);
                setLedgerFull(true);
                setActiveTab("movements");
              }}
            />
          ) : null}

          {activeTab === "warranty" && warrantyTrackerOpen ? (
            <WarrantyTracker
              rows={sortedWarrantyJobs.map((job) => ({
                job,
                posted: sumJobMovement(job, data.movements, "customer_post", "good"),
                installed: sumJobMovement(job, data.movements, "install", "good"),
                faulty: sumJobMovement(job, data.movements, "faulty_collect", "faulty"),
                postedProducts: describeMovementProducts(job, data.movements, data.products, "customer_post") || "None",
                installedProducts: describeMovementProducts(job, data.movements, data.products, "install") || "None",
                replacedProducts: describeMovementProducts(job, data.movements, data.products, "faulty_collect") || "None",
              }))}
              onBack={() => setWarrantyTrackerOpen(false)}
              onChangeStatus={handleChangeJobStatus}
              onSaveNotes={handleSaveJobNotes}
              onDelete={handleDeleteJobs}
            />
          ) : null}

          {activeTab === "warranty" && !warrantyTrackerOpen ? (
            <WarrantyView
              activeProducts={activeProducts}
              selectedJobIds={selectedJobIds}
              onToggleJobSelect={(id) =>
                setSelectedJobIds((current) =>
                  current.includes(id) ? current.filter((x) => x !== id) : [...current, id],
                )
              }
              onSelectAllJobs={(ids, checked) => setSelectedJobIds(checked ? ids : [])}
              onDeleteJobs={handleDeleteJobs}
              onSaveJobNotes={handleSaveJobNotes}
              onOpenTracker={() => setWarrantyTrackerOpen(true)}
              changeProductId={changeProductId}
              changeQuantity={changeQuantity}
              changeTechnicianId={changeTechnicianId}
              changeNotes={changeNotes}
              customerAddress={warrantyCustomerAddress}
              customerName={warrantyCustomerName}
              customerPhone={warrantyCustomerPhone}
              data={data}
              faultyBalanceMap={faultyBalanceMap}
              goodBalanceMap={goodBalanceMap}
              jobNotes={warrantyJobNotes}
              jobNumber={warrantyJobNumber}
              jobType={warrantyJobType}
              postProductId={postProductId}
              postQuantity={postQuantity}
              postReference={postReference}
              postTracking={postTracking}
              postWarehouseId={postWarehouseId}
              selectedJob={selectedWarrantyJob}
              selectedJobId={selectedWarrantyJobId}
              searchTerm={warrantySearch}
              submitting={submitting}
              technicians={technicians}
              warrantyDate={warrantyDate}
              warehouses={warehouses}
              jobs={sortedWarrantyJobs}
              onCreateJob={handleCreateWarrantyJob}
              onPostStock={handlePostStockToCustomer}
              onRecordChangeover={handleRecordChangeover}
              setChangeNotes={setChangeNotes}
              setChangeProductId={setChangeProductId}
              setChangeQuantity={setChangeQuantity}
              setChangeTechnicianId={setChangeTechnicianId}
              setCustomerAddress={setWarrantyCustomerAddress}
              setCustomerName={setWarrantyCustomerName}
              setCustomerPhone={setWarrantyCustomerPhone}
              setJobNotes={setWarrantyJobNotes}
              setJobNumber={setWarrantyJobNumber}
              setJobType={setWarrantyJobType}
              onChangeJobStatus={handleChangeJobStatus}
              setPostProductId={setPostProductId}
              setPostQuantity={setPostQuantity}
              setPostReference={setPostReference}
              setPostTracking={setPostTracking}
              setPostWarehouseId={setPostWarehouseId}
              setSearchTerm={setWarrantySearch}
              setSelectedJobId={setSelectedWarrantyJobId}
              setWarrantyDate={setWarrantyDate}
              packQty={packQty}
              setPackQty={setPackQty}
              packType={packType}
              setPackType={setPackType}
              packReference={packReference}
              setPackReference={setPackReference}
              onRequestPack={openComposePackRequest}
            />
          ) : null}

          {activeTab === "setup" ? (
            <SetupView
              activeHolders={activeHolders}
              activeProducts={activeProducts}
              holderName={holderName}
              holderType={holderType}
              holderPhone={holderPhone}
              holderAddress={holderAddress}
              holderEmail={holderEmail}
              editingHolderId={editingHolderId}
              productName={productName}
              productSku={productSku}
              submitting={submitting}
              onAddHolder={handleAddHolder}
              onAddProduct={handleAddProduct}
              onRemoveHolder={removeHolder}
              onRemoveProduct={removeProduct}
              onEditHolder={startEditHolder}
              onCancelEdit={resetHolderForm}
              setHolderName={setHolderName}
              setHolderType={setHolderType}
              setHolderPhone={setHolderPhone}
              setHolderAddress={setHolderAddress}
              setHolderEmail={setHolderEmail}
              setProductName={setProductName}
              setProductSku={setProductSku}
            />
          ) : null}
        </>
          )}
        </div>
      </section>

      {composeOpen ? (
        <ComposeEmailModal
          to={composeTo}
          subject={composeSubject}
          cc={composeCc}
          message={composeMessage}
          sending={sendingSlip}
          attachment={composeAttachment}
          setTo={setComposeTo}
          setSubject={setComposeSubject}
          setCc={setComposeCc}
          setMessage={setComposeMessage}
          onCancel={() => setComposeOpen(false)}
          onSend={confirmSendEmail}
        />
      ) : null}

      {confirmBatch ? (
        <ConfirmPickupModal
          batch={confirmBatch}
          tracking={confirmTracking}
          error={confirmTrackingError}
          saving={submitting}
          setTracking={(value) => {
            setConfirmTracking(value);
            if (confirmTrackingError) setConfirmTrackingError(null);
          }}
          onCancel={() => setConfirmBatch(null)}
          onConfirm={submitPickupConfirm}
        />
      ) : null}
    </main>
  );
}

// Approving a pickup needs proof it actually arrived, so the tracking link is
// required before the stock lands on the electrician's count.
function ConfirmPickupModal({
  batch,
  tracking,
  error,
  saving,
  setTracking,
  onCancel,
  onConfirm,
}: {
  batch: PendingPickupBatch;
  tracking: string;
  error: string | null;
  saving: boolean;
  setTracking: (value: string) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div className="modal-overlay" role="dialog" aria-modal="true" onClick={onCancel}>
      <div className="modal narrow" onClick={(event) => event.stopPropagation()}>
        <div className="modal-header">
          <div>
            <h2>{modeWords[batch.mode].confirmTitle}</h2>
            <p>
              {batch.total.toLocaleString()} unit{batch.total === 1 ? "" : "s"} to {batch.holderName},{" "}
              {batch.mode === "Delivery" ? "sent" : "released"} {formatDate(batch.date)}.
            </p>
          </div>
          <button className="icon-button" type="button" onClick={onCancel} aria-label="Close">
            <X size={18} />
          </button>
        </div>

        <div className="modal-body">
          <ul className="confirm-lines">
            {batch.lines.map((line) => (
              <li key={line.product}>
                <span>{line.product}</span>
                <strong>{line.qty.toLocaleString()}</strong>
              </li>
            ))}
          </ul>
          <label>
            Tracking link
            <input
              autoFocus
              value={tracking}
              onChange={(event) => setTracking(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && tracking.trim() && !saving) onConfirm();
              }}
              placeholder="https://workdrive.zoho.com/… or consignment number"
            />
          </label>
          {error ? <p className="field-error">{error}</p> : null}
          <p className="field-hint">
            Required. It is saved against every line of this {modeWords[batch.mode].noun} and shows as a Tracking link in
            the movement history.
          </p>
        </div>

        <div className="modal-footer">
          <button className="ghost-button" type="button" onClick={onCancel} disabled={saving}>
            Cancel
          </button>
          <button
            className="primary-button"
            type="button"
            onClick={onConfirm}
            disabled={saving || !tracking.trim()}
          >
            <CheckCircle2 size={17} />
            {saving ? "Saving…" : modeWords[batch.mode].confirmTitle}
          </button>
        </div>
      </div>
    </div>
  );
}

// Turn a base64 PDF attachment into a local download.
function downloadBase64Pdf(filename: string, base64: string) {
  const bytes = atob(base64);
  const buffer = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i += 1) buffer[i] = bytes.charCodeAt(i);
  const url = URL.createObjectURL(new Blob([buffer], { type: "application/pdf" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

function ComposeEmailModal({
  to,
  subject,
  cc,
  message,
  sending,
  attachment,
  setTo,
  setSubject,
  setCc,
  setMessage,
  onCancel,
  onSend,
}: {
  to: string;
  subject: string;
  cc: string;
  message: string;
  sending: boolean;
  attachment: { filename: string; content: string } | null;
  setTo: (value: string) => void;
  setSubject: (value: string) => void;
  setCc: (value: string) => void;
  setMessage: (value: string) => void;
  onCancel: () => void;
  onSend: () => void;
}) {
  return (
    <div className="modal-overlay" role="dialog" aria-modal="true" onClick={onCancel}>
      <div className="modal" onClick={(event) => event.stopPropagation()}>
        <div className="modal-header">
          <div>
            <h2>Review email</h2>
            <p>Check and edit the message before it is sent.</p>
          </div>
          <button className="icon-button" type="button" onClick={onCancel} aria-label="Close">
            <X size={18} />
          </button>
        </div>

        <div className="modal-body">
          <label>
            To
            <input value={to} onChange={(event) => setTo(event.target.value)} placeholder="name@email.com, ..." />
          </label>
          <label>
            CC
            <input value={cc} onChange={(event) => setCc(event.target.value)} placeholder="name@email.com, ..." />
          </label>
          <label>
            Subject
            <input value={subject} onChange={(event) => setSubject(event.target.value)} />
          </label>
          <label>
            Message
            <textarea value={message} onChange={(event) => setMessage(event.target.value)} rows={8} />
          </label>
          <p className="field-hint">The Stock Release Request table and your Goldsure signature are added automatically below your message.</p>
        </div>

        <div className="modal-footer">
          {attachment ? (
            <button
              className="ghost-button"
              type="button"
              onClick={() => downloadBase64Pdf(attachment.filename, attachment.content)}
              disabled={sending}
            >
              <Download size={17} />
              Download PDF
            </button>
          ) : null}
          <button className="ghost-button" type="button" onClick={onCancel} disabled={sending}>
            Cancel
          </button>
          <button className="primary-button" type="button" onClick={onSend} disabled={sending}>
            <Send size={17} />
            {sending ? "Sending…" : "Send email"}
          </button>
        </div>
      </div>
    </div>
  );
}

// One pickup slip's worth of pending stock: same electrician, release date and
// reference, grouped so it is confirmed or cancelled as a unit.
type PendingPickupBatch = {
  key: string;
  ids: string[];
  holderId: string;
  holderName: string;
  fromName: string;
  date: string;
  reference: string;
  mode: FulfilmentMode;
  notes: string;
  lines: { product: string; sku: string; qty: number }[];
  total: number;
};

type ProductTotalRow = {
  product: Product;
  warehouseTotal: number;
  fieldTotal: number;
  transitTotal: number;
  faultyTotal: number;
  total: number;
};

function shiftDate(value: string, days: number) {
  const date = dateOnlyDate(value);
  date.setUTCDate(date.getUTCDate() + days);
  return dateOnlyValue(date);
}

// Day-by-day installs for every electrician, with their stock on hand now.
function DailyInstallsView({
  movements,
  electricians,
  products,
  balanceMap,
  live,
  lastSynced,
  refreshing,
  onRefresh,
}: {
  movements: Movement[];
  electricians: Holder[];
  products: Product[];
  balanceMap: Map<string, number>;
  live: boolean;
  lastSynced: Date | null;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const todayValue = today();
  const [day, setDay] = useState(todayValue);

  const installs = useMemo(() => movements.filter((m) => m.movement_type === "install" && m.from_holder_id), [movements]);

  // holder -> date -> product -> qty
  const byHolderDay = useMemo(() => {
    const map = new Map<string, Map<string, Map<string, number>>>();
    installs.forEach((m) => {
      const holder = map.get(m.from_holder_id as string) ?? new Map<string, Map<string, number>>();
      const products = holder.get(m.movement_date) ?? new Map<string, number>();
      products.set(m.product_id, (products.get(m.product_id) ?? 0) + m.quantity);
      holder.set(m.movement_date, products);
      map.set(m.from_holder_id as string, holder);
    });
    return map;
  }, [installs]);

  const dayQty = (holderId: string, date: string, productId?: string) => {
    const products = byHolderDay.get(holderId)?.get(date);
    if (!products) return 0;
    if (productId) return products.get(productId) ?? 0;
    return Array.from(products.values()).reduce((sum, qty) => sum + qty, 0);
  };

  const onHandNow = (holderId: string) =>
    products.reduce((sum, product) => sum + getBalance(balanceMap, holderId, product.id), 0);

  // Everyone with stock or installs, busiest on the chosen day first.
  const rows = electricians
    .filter((holder) => onHandNow(holder.id) !== 0 || byHolderDay.has(holder.id))
    .map((holder) => ({ holder, installed: dayQty(holder.id, day), onHand: onHandNow(holder.id) }))
    .sort((a, b) => b.installed - a.installed || a.holder.name.localeCompare(b.holder.name));

  // Only electricians who actually installed on the chosen day are listed.
  const dayRows = rows.filter((row) => row.installed > 0);
  const dayTotal = dayRows.reduce((sum, row) => sum + row.installed, 0);
  const activeCount = dayRows.length;
  const productTotal = (productId: string) =>
    dayRows.reduce((sum, row) => sum + dayQty(row.holder.id, day, productId), 0);
  const onHandTotal = dayRows.reduce((sum, row) => sum + row.onHand, 0);

  const days = Array.from({ length: 14 }, (_, index) => shiftDate(todayValue, -index)).reverse();
  const rangeTotal = (holderId: string) => days.reduce((sum, date) => sum + dayQty(holderId, date), 0);
  // The 14-day grid likewise lists only electricians with installs in that window.
  const rangeRows = rows
    .map((row) => ({ ...row, range: rangeTotal(row.holder.id) }))
    .filter((row) => row.range > 0)
    .sort((a, b) => b.range - a.range || a.holder.name.localeCompare(b.holder.name));
  const weekDays = days.slice(-7);
  const weekTotal = rows.reduce((sum, row) => sum + weekDays.reduce((s, date) => s + dayQty(row.holder.id, date), 0), 0);
  const monthPrefix = todayValue.slice(0, 7);
  const monthTotal = installs
    .filter((m) => m.movement_date.startsWith(monthPrefix))
    .reduce((sum, m) => sum + m.quantity, 0);

  const shortDay = (date: string) => {
    const parsed = dateOnlyDate(date);
    return {
      weekday: parsed.toLocaleDateString("en-AU", { timeZone: "UTC", weekday: "short" }),
      date: parsed.toLocaleDateString("en-AU", { timeZone: "UTC", day: "2-digit", month: "short" }),
    };
  };

  const syncedLabel = lastSynced
    ? lastSynced.toLocaleTimeString("en-AU", { hour: "2-digit", minute: "2-digit", second: "2-digit" })
    : "…";

  return (
    <section className="dashboard-stack daily-view">
      <div className="daily-toolbar">
        <div className="daily-picker">
          <button className="ghost-button sm" type="button" aria-label="Previous day" onClick={() => setDay(shiftDate(day, -1))}>
            <ArrowLeft size={16} />
          </button>
          <input
            type="date"
            value={day}
            max={todayValue}
            onChange={(event) => event.target.value && setDay(event.target.value)}
            aria-label="Day"
          />
          <button
            className="ghost-button sm"
            type="button"
            aria-label="Next day"
            disabled={day >= todayValue}
            onClick={() => setDay(shiftDate(day, 1))}
          >
            <ArrowRight size={16} />
          </button>
          {day !== todayValue ? (
            <button className="secondary-button sm" type="button" onClick={() => setDay(todayValue)}>
              Today
            </button>
          ) : null}
        </div>
        <div className="daily-live">
          <span className={`live-dot ${live ? "on" : ""}`} aria-hidden="true" />
          <span>
            {live ? "Live" : "This device only"} · updated {syncedLabel}
          </span>
          <button className="ghost-button sm" type="button" onClick={onRefresh} disabled={refreshing}>
            <RefreshCw size={15} className={refreshing ? "spin" : ""} />
            Refresh
          </button>
        </div>
      </div>

      <div className="metric-grid">
        <div className="metric-card">
          <CheckCircle2 size={22} />
          <span className="metric-label">
            Installed {day === todayValue ? "today" : formatDate(day)}
            <small>
              {activeCount} electrician{activeCount === 1 ? "" : "s"}
            </small>
          </span>
          <strong>{dayTotal.toLocaleString()}</strong>
        </div>
        <div className="metric-card">
          <CalendarDays size={22} />
          <span className="metric-label">
            Last 7 days
            <small>Up to today</small>
          </span>
          <strong>{weekTotal.toLocaleString()}</strong>
        </div>
        <div className="metric-card">
          <ListChecks size={22} />
          <span className="metric-label">
            This month
            <small>All electricians</small>
          </span>
          <strong>{monthTotal.toLocaleString()}</strong>
        </div>
      </div>

      <section className="panel">
        <div className="panel-header">
          <span className="head-ic">
            <HardHat size={20} />
          </span>
          <div>
            <h2>Installed on {formatDateOnly(day, true)}</h2>
            <p>What each electrician installed that day, and what they still have on hand right now.</p>
          </div>
        </div>
        <div className="table-wrap">
          <table className="daily-table">
            <thead>
              <tr>
                <th>Electrician</th>
                {products.map((product) => (
                  <th key={product.id}>{product.sku ?? product.name}</th>
                ))}
                <th>Installed</th>
                <th>On hand now</th>
              </tr>
            </thead>
            <tbody>
              {dayRows.length ? (
                dayRows.map((row) => (
                  <tr key={row.holder.id}>
                    <td>
                      <strong>{row.holder.name}</strong>
                    </td>
                    {products.map((product) => {
                      const qty = dayQty(row.holder.id, day, product.id);
                      return (
                        <td key={product.id} className={qty ? "" : "zero"}>
                          {qty || "–"}
                        </td>
                      );
                    })}
                    <td className="total-cell">{row.installed || "–"}</td>
                    <td className="onhand-cell">{row.onHand.toLocaleString()}</td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={products.length + 3} className="empty-cell">
                    No installs recorded for this day.
                  </td>
                </tr>
              )}
            </tbody>
            {dayRows.length ? (
              <tfoot>
                <tr>
                  <td>Total</td>
                  {products.map((product) => (
                    <td key={product.id}>{productTotal(product.id) || "–"}</td>
                  ))}
                  <td className="total-cell">{dayTotal}</td>
                  <td className="onhand-cell">{onHandTotal.toLocaleString()}</td>
                </tr>
              </tfoot>
            ) : null}
          </table>
        </div>
      </section>

      <section className="panel">
        <div className="panel-header">
          <span className="head-ic">
            <CalendarDays size={20} />
          </span>
          <div>
            <h2>Last 14 days</h2>
            <p>Units installed per day. Weekly totals entered before daily entry sit on that week's Sunday.</p>
          </div>
        </div>
        <div className="table-wrap days-scroll">
          <table className="daily-table days-table">
            <thead>
              <tr>
                <th>Electrician</th>
                {days.map((date) => {
                  const label = shortDay(date);
                  return (
                    <th
                      key={date}
                      className={`${date === todayValue ? "is-today" : ""} ${date === day ? "is-picked" : ""}`}
                    >
                      <button type="button" className="day-head" onClick={() => setDay(date)}>
                        <span>{label.weekday}</span>
                        <small>{label.date}</small>
                      </button>
                    </th>
                  );
                })}
                <th>14 days</th>
              </tr>
            </thead>
            <tbody>
              {rangeRows.length ? null : (
                <tr>
                  <td colSpan={days.length + 2} className="empty-cell">
                    No installs in the last 14 days.
                  </td>
                </tr>
              )}
              {rangeRows.map((row) => (
                <tr key={row.holder.id}>
                  <td>
                    <strong>{row.holder.name}</strong>
                  </td>
                  {days.map((date) => {
                    const qty = dayQty(row.holder.id, date);
                    return (
                      <td
                        key={date}
                        className={`${qty ? "has-installs" : "zero"} ${date === todayValue ? "is-today" : ""}`}
                      >
                        {qty || "·"}
                      </td>
                    );
                  })}
                  <td className="total-cell">{rangeTotal(row.holder.id) || "–"}</td>
                </tr>
              ))}
            </tbody>
            {rangeRows.length ? (
              <tfoot>
                <tr>
                  <td>Total</td>
                  {days.map((date) => {
                    const total = rangeRows.reduce((sum, row) => sum + dayQty(row.holder.id, date), 0);
                    return <td key={date}>{total || "·"}</td>;
                  })}
                  <td className="total-cell">{rangeRows.reduce((sum, row) => sum + row.range, 0)}</td>
                </tr>
              </tfoot>
            ) : null}
          </table>
        </div>
      </section>
    </section>
  );
}

function DashboardView({
  activeHolders,
  activeProducts,
  balanceMap,
  faultyBalanceMap,
  supplierOwed,
  pendingBalanceMap,
  latestMovement,
  negativeBalances,
  productTotals,
  specificFreightTotals,
  totalStock,
  lossSummary,
  seedWorkbookSnapshot,
  canSeed,
  submitting,
  pendingPickups,
  pendingTotal,
  onConfirmPickup,
  onCancelPickup,
}: {
  activeHolders: Holder[];
  activeProducts: Product[];
  balanceMap: Map<string, number>;
  faultyBalanceMap: Map<string, number>;
  supplierOwed: { product: Product; sent: number; received: number; owed: number }[];
  pendingBalanceMap: Map<string, number>;
  latestMovement: Movement | undefined;
  negativeBalances: BalanceRow[];
  productTotals: ProductTotalRow[];
  specificFreightTotals: { sku: string; quantity: number }[];
  totalStock: number;
  lossSummary: { holder: Holder; lost: number; charged: number; unchargedUnits: number }[];
  seedWorkbookSnapshot: () => void;
  canSeed: boolean;
  submitting: boolean;
  pendingPickups: PendingPickupBatch[];
  pendingTotal: number;
  onConfirmPickup: (batch: PendingPickupBatch) => void;
  onCancelPickup: (batch: PendingPickupBatch) => void;
}) {
  const totalLost = lossSummary.reduce((total, row) => total + row.lost, 0);
  const totalCharged = lossSummary.reduce((total, row) => total + row.charged, 0);
  const totalFaulty = productTotals.reduce((total, row) => total + row.faultyTotal, 0);
  const totalUnchargedUnits = lossSummary.reduce((total, row) => total + row.unchargedUnits, 0);
  return (
    <section className="dashboard-stack">
      {pendingPickups.length ? (
        <section className="panel pending-panel">
          <div className="panel-header">
            <span className="head-ic">
              <Truck size={20} />
            </span>
            <div>
              <h2>In Transit</h2>
              <p>
                {pendingTotal.toLocaleString()} unit{pendingTotal === 1 ? "" : "s"} released from the warehouse.
                Confirm each one once the electrician has it.
              </p>
            </div>
          </div>
          <div className="pending-list">
            {pendingPickups.map((batch) => (
              <div className="pending-row" key={batch.key}>
                <div className="pending-main">
                  <div className="pending-top">
                    <strong>{batch.holderName}</strong>
                    <span className={`status-chip ${batch.mode === "Delivery" ? "delivery-chip" : "pending-chip"}`}>
                      {modeWords[batch.mode].waiting}
                    </span>
                  </div>
                  <span className="pending-sub">
                    {batch.lines.map((line) => `${line.qty} × ${line.product}`).join(" · ")}
                  </span>
                  <span className="pending-meta">
                    {batch.fromName ? `${batch.fromName} → ${batch.holderName}` : batch.holderName} ·{" "}
                    {formatDate(batch.date)}
                    {batch.reference ? <> · <LinkifiedCompact value={batch.reference} /></> : null}
                  </span>
                </div>
                <div className="pending-actions">
                  <button
                    className="primary-button sm"
                    type="button"
                    disabled={submitting}
                    onClick={() => onConfirmPickup(batch)}
                  >
                    <CheckCircle2 size={16} />
                    {modeWords[batch.mode].action}
                  </button>
                  <button
                    className="danger-button ghost sm"
                    type="button"
                    disabled={submitting}
                    onClick={() => onCancelPickup(batch)}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Product Totals</h2>
            <p>
              {latestMovement ? `Last movement: ${formatDate(latestMovement.movement_date)}` : "No movements recorded"}
              {` · ${totalFaulty.toLocaleString()} faulty held`}
            </p>
          </div>
          {canSeed ? (
            <button className="secondary-button" type="button" onClick={seedWorkbookSnapshot} disabled={submitting}>
              <DownloadCloud size={18} />
              Load workbook snapshot
            </button>
          ) : null}
        </div>

        <div className="responsive-table">
          <table className="dashboard-data-table product-totals-table">
            <colgroup>
              <col className="label-column" />
              <col className="data-column" />
              <col className="data-column" />
              <col className="data-column" />
              <col className="data-column" />
              <col className="data-column" />
              {pendingTotal ? <col className="data-column" /> : null}
            </colgroup>
            <thead>
              <tr>
                <th>Product</th>
                <th>Warehouses</th>
                <th>Field</th>
                {pendingTotal ? <th>In transit</th> : null}
                <th>Faulty</th>
                <th>Total (good)</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {productTotals.map((row) => (
                <tr key={row.product.id}>
                  <td>
                    <strong>{row.product.name}</strong>
                    <span>{row.product.sku}</span>
                  </td>
                  <td className="numeric-cell">{row.warehouseTotal.toLocaleString()}</td>
                  <td className="numeric-cell">{row.fieldTotal.toLocaleString()}</td>
                  {pendingTotal ? (
                    <td className={`numeric-cell transit-cell${row.transitTotal > 0 ? " has-transit" : ""}`}>
                      {row.transitTotal.toLocaleString()}
                    </td>
                  ) : null}
                  <td className={`numeric-cell faulty-cell${row.faultyTotal > 0 ? " has-faulty" : ""}`}>
                    {row.faultyTotal.toLocaleString()}
                  </td>
                  <td className="numeric-cell total-cell">{row.total.toLocaleString()}</td>
                  <td>
                    <span className={row.total > 0 ? "status-chip ok" : "status-chip attention"}>
                      {row.total > 0 ? <CheckCircle2 size={15} /> : <AlertTriangle size={15} />}
                      {row.total > 0 ? "In stock" : "Empty"}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {supplierOwed.some((row) => row.owed !== 0) ? (
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Awaiting Replacement From Supplier</h2>
              <p>Faulty units sent back, less replacements received. Record arrivals with Move Stock → Receive replacement.</p>
            </div>
          </div>
          <div className="responsive-table">
            <table className="dashboard-data-table">
              <thead>
                <tr>
                  <th>Product</th>
                  <th>Sent back</th>
                  <th>Replaced</th>
                  <th>Still owed</th>
                </tr>
              </thead>
              <tbody>
                {supplierOwed
                  .filter((row) => row.owed !== 0)
                  .map((row) => (
                    <tr key={row.product.id}>
                      <td>
                        <strong>{row.product.name}</strong>
                        <span>{row.product.sku}</span>
                      </td>
                      <td className="numeric-cell">{row.sent.toLocaleString()}</td>
                      <td className="numeric-cell">{row.received.toLocaleString()}</td>
                      <td className="numeric-cell faulty-cell has-faulty">{row.owed.toLocaleString()}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Stock On Hand</h2>
            <p>
              {negativeBalances.length
                ? `${negativeBalances.length} balance checks need review`
                : "Zero-stock electricians are hidden from this dashboard"}
            </p>
          </div>
        </div>

        <div className="responsive-table matrix-table">
          <table className="dashboard-data-table stock-on-hand-table">
            <colgroup>
              <col className="label-column" />
              {activeProducts.map((product) => (
                <col className="data-column" key={product.id} />
              ))}
              {pendingTotal ? <col className="data-column" /> : null}
              <col className="data-column" />
            </colgroup>
            <thead>
              <tr>
                <th>Holder</th>
                {activeProducts.map((product) => (
                  <th key={product.id}>{product.sku ?? product.name}</th>
                ))}
                {pendingTotal ? <th>In transit</th> : null}
                <th>Total</th>
              </tr>
            </thead>
            <tbody>
              {activeHolders.map((holder) => {
                const rowTotal = activeProducts.reduce(
                  (total, product) => total + getBalance(balanceMap, holder.id, product.id),
                  0,
                );
                const rowFaulty = activeProducts.reduce(
                  (total, product) => total + getBalance(faultyBalanceMap, holder.id, product.id),
                  0,
                );
                const rowTransit = activeProducts.reduce(
                  (total, product) => total + getBalance(pendingBalanceMap, holder.id, product.id),
                  0,
                );

                return (
                  <tr key={holder.id}>
                    <td>
                      <strong>{holder.name}</strong>
                      <span>{titleCase(holder.holder_type)}</span>
                    </td>
                    {activeProducts.map((product) => {
                      const value = getBalance(balanceMap, holder.id, product.id);
                      const transit = getBalance(pendingBalanceMap, holder.id, product.id);
                      const faulty = getBalance(faultyBalanceMap, holder.id, product.id);
                      return (
                        <td className={value < 0 ? "numeric-cell negative-cell" : "numeric-cell"} key={product.id}>
                          {value.toLocaleString()}
                          {faulty > 0 ? <b className="cell-faulty" title={`${faulty.toLocaleString()} faulty`}>{" "}({faulty.toLocaleString()}F)</b> : null}
                          {transit > 0 ? <em className="cell-transit">+{transit.toLocaleString()}</em> : null}
                        </td>
                      );
                    })}
                    {pendingTotal ? (
                      <td className={`numeric-cell${rowTransit > 0 ? " transit-figure" : ""}`}>
                        {rowTransit.toLocaleString()}
                      </td>
                    ) : null}
                    <td className="numeric-cell total-cell">
                      {rowTotal.toLocaleString()}
                      {rowFaulty > 0 ? <b className="cell-faulty" title={`${rowFaulty.toLocaleString()} faulty`}>{" "}({rowFaulty.toLocaleString()}F)</b> : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {lossSummary.length ? (
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Stock Losses</h2>
              <p>
                {totalLost.toLocaleString()} units lost &middot; ${totalCharged.toLocaleString()} charged &middot;{" "}
                {totalUnchargedUnits.toLocaleString()} units not charged
              </p>
            </div>
          </div>
          <div className="responsive-table">
            <table className="dashboard-losses-table">
              <thead>
                <tr>
                  <th>Electrician</th>
                  <th>Units lost</th>
                  <th>Charged</th>
                  <th>Not charged (units)</th>
                </tr>
              </thead>
              <tbody>
                {lossSummary.map((row) => (
                  <tr key={row.holder.id}>
                    <td>
                      <strong>{row.holder.name}</strong>
                      <span>{titleCase(row.holder.holder_type)}</span>
                    </td>
                    <td>{row.lost.toLocaleString()}</td>
                    <td>{row.charged ? `$${row.charged.toLocaleString()}` : "—"}</td>
                    <td>
                      {row.unchargedUnits ? (
                        <span className="status-chip attention">{row.unchargedUnits.toLocaleString()}</span>
                      ) : (
                        "—"
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
    </section>
  );
}

function WarehouseReportView({
  warehouses,
  warehouseReportHolderId,
  setWarehouseReportHolderId,
  warehouseReportSince,
  setWarehouseReportSince,
  onEmailWarehouseReport,
  onDownloadWarehouseReport,
  sendingSlip,
}: {
  warehouses: Holder[];
  warehouseReportHolderId: string;
  setWarehouseReportHolderId: (value: string) => void;
  warehouseReportSince: string;
  setWarehouseReportSince: (value: string) => void;
  onEmailWarehouseReport: () => void;
  onDownloadWarehouseReport: () => void;
  sendingSlip: boolean;
}) {
  const selectedWarehouse = warehouses.find((holder) => holder.id === warehouseReportHolderId);
  return (
    <section className="dashboard-stack">
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Warehouse Stock Report</h2>
            <p>Send a warehouse a reconciled report of what our records show they are holding, for their information.</p>
          </div>
        </div>
        <div className="stack-form">
          <div className="form-row">
            <label>
              Warehouse
              <select value={warehouseReportHolderId} onChange={(event) => setWarehouseReportHolderId(event.target.value)}>
                {warehouses.map((holder) => (
                  <option value={holder.id} key={holder.id}>
                    {holder.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Movements since
              <input
                type="date"
                value={warehouseReportSince}
                onChange={(event) => setWarehouseReportSince(event.target.value)}
              />
            </label>
          </div>
          <p className="field-hint">
            {warehouseReportSince
              ? `Includes current holding plus every movement since ${formatDate(warehouseReportSince)}.`
              : "Includes current holding plus the full movement history. Pick a date to limit it to recent activity."}
          </p>
          <div className="form-actions">
            <button className="secondary-button" type="button" onClick={onDownloadWarehouseReport} disabled={sendingSlip}>
              <Download size={18} />
              Download PDF
            </button>
            <button className="primary-button" type="button" onClick={onEmailWarehouseReport} disabled={sendingSlip}>
              <Send size={18} />
              {sendingSlip ? "Sending…" : "Email report"}
            </button>
          </div>
        </div>
      </section>

      {!warehouses.length ? (
        <section className="empty-state">
          <Factory size={36} />
          <h2>No warehouses yet</h2>
          <p className="muted">Add a warehouse on the Setup tab first.</p>
        </section>
      ) : !selectedWarehouse ? (
        <section className="empty-state">
          <Factory size={36} />
          <h2>Select a warehouse</h2>
        </section>
      ) : null}
    </section>
  );
}

function MovementForm({
  activeHolders,
  activeProducts,
  adjustmentDirection,
  balanceMap,
  faultyBalanceMap,
  moveCondition,
  setMoveCondition,
  countedTotal,
  setCountedTotal,
  fromHolderId,
  movementDate,
  movementType,
  notes,
  productId,
  quantity,
  reference,
  submitting,
  technicians,
  toHolderId,
  tracking,
  warehouses,
  setAdjustmentDirection,
  setFromHolderId,
  setMovementDate,
  setMovementType,
  setNotes,
  setProductId,
  setQuantity,
  setReference,
  setToHolderId,
  setTracking,
  onSubmit,
  onDownloadDocket,
}: {
  onDownloadDocket: () => void;
  activeHolders: Holder[];
  activeProducts: Product[];
  adjustmentDirection: AdjustmentDirection;
  balanceMap: Map<string, number>;
  faultyBalanceMap: Map<string, number>;
  moveCondition: ProductCondition;
  setMoveCondition: (value: ProductCondition) => void;
  countedTotal: string;
  setCountedTotal: (value: string) => void;
  fromHolderId: string;
  movementDate: string;
  movementType: MovementType;
  notes: string;
  productId: string;
  quantity: string;
  reference: string;
  submitting: boolean;
  technicians: Holder[];
  toHolderId: string;
  tracking: string;
  warehouses: Holder[];
  setAdjustmentDirection: (value: AdjustmentDirection) => void;
  setFromHolderId: (value: string) => void;
  setMovementDate: (value: string) => void;
  setMovementType: (value: MovementType) => void;
  setNotes: (value: string) => void;
  setProductId: (value: string) => void;
  setQuantity: (value: string) => void;
  setReference: (value: string) => void;
  setToHolderId: (value: string) => void;
  setTracking: (value: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}) {
  const showFrom =
    movementType === "issue" ||
    movementType === "return" ||
    movementType === "install" ||
    movementType === "mark_faulty" ||
    movementType === "warehouse_transfer" ||
    movementType === "tested_good" ||
    movementType === "supplier_return" ||
    movementType === "adjustment";
  const showTo =
    movementType === "opening" ||
    movementType === "receive" ||
    movementType === "issue" ||
    movementType === "warehouse_transfer" ||
    movementType === "supplier_replacement" ||
    movementType === "return";
  const fromOptions =
    movementType === "issue" ||
    movementType === "warehouse_transfer" ||
    movementType === "tested_good" ||
    movementType === "supplier_return"
      ? warehouses
      : movementType === "return" || movementType === "install" ? technicians : activeHolders;
  const toOptions =
    movementType === "issue"
      ? technicians
      : movementType === "return" ||
      movementType === "receive" ||
      movementType === "warehouse_transfer" ||
      movementType === "supplier_replacement"
        ? warehouses
        : activeHolders;
  // Returns can move faulty stock; use the faulty balances so the picker,
  // the available hint and the over-return guard all reflect faulty counts.
  const isFaultyReturn =
    ((movementType === "return" || movementType === "warehouse_transfer") && moveCondition === "faulty") ||
    movementType === "tested_good" ||
    movementType === "supplier_return";
  const activeBalanceMap = isFaultyReturn ? faultyBalanceMap : balanceMap;
  const available = showFrom ? getBalance(activeBalanceMap, fromHolderId, productId) : null;
  // Reconcile ("physical stocktake count") derivations.
  const isReconcile = movementType === "adjustment" && adjustmentDirection === "set";
  const reconcileFaulty = isReconcile && moveCondition === "faulty";
  const systemCount = getBalance(reconcileFaulty ? faultyBalanceMap : balanceMap, fromHolderId, productId);
  const countedNumber = Number(countedTotal);
  const countedValid = countedTotal.trim() !== "" && Number.isInteger(countedNumber) && countedNumber >= 0;
  const reconcileDelta = countedValid ? countedNumber - systemCount : 0;

  // When the movement type changes, the From/To option lists change too. Reset a
  // selection that is no longer valid so the stored holder always matches the
  // dropdown (otherwise the summary — and the saved movement — point at the
  // wrong holder).
  useEffect(() => {
    if (showTo && toOptions.length > 0 && !toOptions.some((holder) => holder.id === toHolderId)) {
      setToHolderId(toOptions[0].id);
    }
  }, [showTo, toOptions, toHolderId, setToHolderId]);

  useEffect(() => {
    if (showFrom && fromOptions.length > 0 && !fromOptions.some((holder) => holder.id === fromHolderId)) {
      setFromHolderId(fromOptions[0].id);
    }
  }, [showFrom, fromOptions, fromHolderId, setFromHolderId]);

  const holderName = (id: string) => activeHolders.find((holder) => holder.id === id)?.name ?? "";
  const productLabel = activeProducts.find((product) => product.id === productId)?.name ?? "stock";
  const parsedQuantity = Number(quantity);
  const quantityLabel = Number.isInteger(parsedQuantity) && parsedQuantity > 0 ? parsedQuantity.toLocaleString() : "—";
  const fromLabel = showFrom ? holderName(fromHolderId) : "";
  const toLabel = showTo ? holderName(toHolderId) : "";
  // How much stock is available where it is being taken from, so an
  // over-issue is obvious before the form is submitted.
  const notEnoughStock =
    showFrom && available !== null && Number.isInteger(parsedQuantity) && parsedQuantity > 0 && available < parsedQuantity;

  // Render an option with its current stock for the chosen product, e.g.
  // "Melbourne Office — 263 in stock", so the counts are visible in the picker.
  const holderOption = (holder: Holder) => (
    <option value={holder.id} key={holder.id}>
      {holder.name} — {getBalance(activeBalanceMap, holder.id, productId).toLocaleString()}
      {isFaultyReturn ? " faulty" : " in stock"}
    </option>
  );

  return (
    <section className="panel movement-panel">
      <div className="panel-header">
        <div>
          <h2>Move Stock</h2>
          <p>Pick what happened, then check the summary before you save.</p>
        </div>
      </div>

      <form className="movement-form" onSubmit={onSubmit}>
        <label>
          What happened?
          <select value={movementType} onChange={(event) => setMovementType(event.target.value as MovementType)}>
            {generalMovementTypes.map((type) => (
              <option value={type} key={type}>
                {movementActionLabels[type]}
              </option>
            ))}
          </select>
        </label>

        <label>
          Date
          <input type="date" value={movementDate} onChange={(event) => setMovementDate(event.target.value)} required />
        </label>

        <p className="field-hint full-width">{movementDescriptions[movementType]}</p>

        {movementType === "adjustment" ? (
          <div className="segmented-control adjust-modes full-width" role="group" aria-label="Adjustment type">
            <button
              className={adjustmentDirection === "set" ? "active" : ""}
              type="button"
              onClick={() => setAdjustmentDirection("set")}
            >
              Physical stocktake count
            </button>
            <button
              className={adjustmentDirection === "in" ? "active" : ""}
              type="button"
              onClick={() => setAdjustmentDirection("in")}
            >
              Add (in)
            </button>
            <button
              className={adjustmentDirection === "out" ? "active" : ""}
              type="button"
              onClick={() => setAdjustmentDirection("out")}
            >
              Remove (out)
            </button>
          </div>
        ) : null}

        {movementType === "return" || movementType === "warehouse_transfer" ? (
          <label className="full-width">
            Stock condition
            <div className="segmented-control" role="group" aria-label="Stock condition">
              <button
                className={moveCondition === "good" ? "active" : ""}
                type="button"
                onClick={() => setMoveCondition("good")}
              >
                Good stock
              </button>
              <button
                className={moveCondition === "faulty" ? "active" : ""}
                type="button"
                onClick={() => setMoveCondition("faulty")}
              >
                Faulty stock
              </button>
            </div>
          </label>
        ) : null}

        <label className="full-width">
          Product
          <select value={productId} onChange={(event) => setProductId(event.target.value)} required>
            {activeProducts.map((product) => (
              <option value={product.id} key={product.id}>
                {product.name}
              </option>
            ))}
          </select>
        </label>

        {showFrom ? (
          <label className="full-width">
            {movementType === "mark_faulty"
              ? "Holder (whose good stock is faulty)"
              : movementType === "tested_good"
                ? "Warehouse (holding the tested stock)"
                : movementType === "supplier_return"
                  ? "Warehouse (faulty stock leaves here)"
              : movementType === "adjustment"
                ? "Holder (to adjust)"
                : "From (stock leaves here)"}
            <select value={fromHolderId} onChange={(event) => setFromHolderId(event.target.value)} required>
              {fromOptions.map(holderOption)}
            </select>
          </label>
        ) : null}

        {showTo ? (
          <label className="full-width">
            To (stock arrives here)
            <select value={toHolderId} onChange={(event) => setToHolderId(event.target.value)} required>
              {toOptions.map(holderOption)}
            </select>
          </label>
        ) : null}

        {isReconcile ? (
          <label className="full-width">
            Counting which stock?
            <div className="segmented-control" role="group" aria-label="Stock condition to reconcile">
              <button
                className={moveCondition === "good" ? "active" : ""}
                type="button"
                onClick={() => setMoveCondition("good")}
              >
                Good stock
              </button>
              <button
                className={moveCondition === "faulty" ? "active" : ""}
                type="button"
                onClick={() => setMoveCondition("faulty")}
              >
                Faulty stock
              </button>
            </div>
          </label>
        ) : null}

        {isReconcile ? (
          <label className="full-width">
            Counted total (what was physically counted)
            <input
              type="number"
              min="0"
              step="1"
              value={countedTotal}
              onChange={(event) => setCountedTotal(event.target.value)}
              placeholder={String(systemCount)}
              required
            />
          </label>
        ) : (
          <label className="full-width">
            Quantity
            <input
              type="number"
              min="1"
              step="1"
              value={quantity}
              onChange={(event) => setQuantity(event.target.value)}
              required
            />
          </label>
        )}

        {isReconcile ? (
          <p className={`field-hint full-width ${countedValid && reconcileDelta !== 0 ? "warn" : ""}`}>
            System shows {systemCount.toLocaleString()} {reconcileFaulty ? "faulty" : "good"} of {productLabel} for{" "}
            {fromLabel || "this holder"}.
            {countedValid
              ? reconcileDelta === 0
                ? " Counted total matches — no adjustment needed."
                : ` This will ${reconcileDelta > 0 ? "add" : "remove"} ${Math.abs(reconcileDelta).toLocaleString()} ${
                    reconcileFaulty ? "faulty" : "good"
                  } to reconcile.`
              : " Enter the counted total to see the difference."}
          </p>
        ) : showFrom && available !== null ? (
          <p className={`field-hint full-width ${notEnoughStock ? "warn" : ""}`}>
            {fromLabel || "Selected holder"} currently has {available.toLocaleString()}
            {isFaultyReturn ? " faulty" : ""} of {productLabel}.
            {notEnoughStock ? " That is not enough for this movement." : ""}
          </p>
        ) : null}

        <div className="movement-preview full-width" role="status">
          <span className="preview-label">Summary</span>
          <span className="preview-body">
            {isReconcile ? (
              <>
                Set {fromLabel || "holder"} {reconcileFaulty ? "faulty" : "good"} to{" "}
                {countedValid ? countedNumber.toLocaleString() : "—"} × {productLabel}
                {countedValid && reconcileDelta !== 0 ? (
                  <>
                    {" "}
                    <span className="preview-flow">
                      {reconcileDelta > 0 ? "+" : "−"}
                      {Math.abs(reconcileDelta).toLocaleString()} adjustment
                    </span>
                  </>
                ) : null}
              </>
            ) : (
              <>
            {quantityLabel} × {productLabel}
            {movementType === "mark_faulty" ? (
              <>
                {" "}
                <span className="preview-flow">
                  {fromLabel || "holder"}: good <ArrowRight size={14} /> faulty
                </span>
              </>
            ) : movementType === "supplier_return" ? (
              <>
                {" "}
                <span className="preview-flow">
                  {fromLabel || "warehouse"} <ArrowRight size={14} /> supplier (faulty)
                </span>
              </>
            ) : movementType === "tested_good" ? (
              <>
                {" "}
                <span className="preview-flow">
                  {fromLabel || "warehouse"}: faulty <ArrowRight size={14} /> good
                </span>
              </>
            ) : fromLabel ? (
              <>
                {" "}
                <span className="preview-flow">
                  {fromLabel} <ArrowRight size={14} /> {toLabel || "installed / used"}
                </span>
              </>
            ) : toLabel ? (
              <>
                {" "}
                <span className="preview-flow">
                  added to {toLabel}
                </span>
              </>
            ) : null}
              </>
            )}
          </span>
        </div>

        <label>
          Reference
          <input value={reference} onChange={(event) => setReference(event.target.value)} placeholder="Pickup slip" />
        </label>

        <label>
          Tracking
          <input value={tracking} onChange={(event) => setTracking(event.target.value)} placeholder="Tracking" />
        </label>

        <label className="full-width">
          Notes
          <textarea value={notes} onChange={(event) => setNotes(event.target.value)} rows={3} />
        </label>

        <div className="form-actions full-width">
          <button className="secondary-button" type="button" onClick={onDownloadDocket} disabled={submitting}>
            <Download size={18} />
            Download PDF
          </button>
          <button className="primary-button" type="submit" disabled={submitting || !activeProducts.length || !activeHolders.length}>
            <Plus size={18} />
            Save movement
          </button>
        </div>
      </form>
    </section>
  );
}

function WarrantyView({
  activeProducts,
  changeProductId,
  changeQuantity,
  changeTechnicianId,
  changeNotes,
  customerAddress,
  customerName,
  customerPhone,
  data,
  faultyBalanceMap,
  goodBalanceMap,
  jobNotes,
  jobNumber,
  jobType,
  jobs,
  postProductId,
  postQuantity,
  postReference,
  postTracking,
  postWarehouseId,
  selectedJob,
  selectedJobId,
  searchTerm,
  submitting,
  technicians,
  warrantyDate,
  warehouses,
  onCreateJob,
  onChangeJobStatus,
  selectedJobIds,
  onToggleJobSelect,
  onSelectAllJobs,
  onDeleteJobs,
  onSaveJobNotes,
  onOpenTracker,
  onPostStock,
  onRecordChangeover,
  setChangeNotes,
  setChangeProductId,
  setChangeQuantity,
  setChangeTechnicianId,
  setCustomerAddress,
  setCustomerName,
  setCustomerPhone,
  setJobNotes,
  setJobNumber,
  setJobType,
  setPostProductId,
  setPostQuantity,
  setPostReference,
  setPostTracking,
  setPostWarehouseId,
  setSearchTerm,
  setSelectedJobId,
  setWarrantyDate,
  packQty,
  setPackQty,
  packType,
  setPackType,
  packReference,
  setPackReference,
  onRequestPack,
}: {
  activeProducts: Product[];
  changeProductId: string;
  changeQuantity: string;
  changeTechnicianId: string;
  changeNotes: string;
  customerAddress: string;
  customerName: string;
  customerPhone: string;
  data: StockData;
  faultyBalanceMap: Map<string, number>;
  goodBalanceMap: Map<string, number>;
  jobNotes: string;
  jobNumber: string;
  jobType: WarrantyJobType;
  jobs: WarrantyJob[];
  postProductId: string;
  postQuantity: string;
  postReference: string;
  postTracking: string;
  postWarehouseId: string;
  selectedJob: WarrantyJob | null;
  selectedJobId: string;
  searchTerm: string;
  submitting: boolean;
  technicians: Holder[];
  warrantyDate: string;
  warehouses: Holder[];
  onCreateJob: (event: FormEvent<HTMLFormElement>) => void;
  onChangeJobStatus: (jobId: string, status: WarrantyJobStatus) => void;
  selectedJobIds: string[];
  onToggleJobSelect: (id: string) => void;
  onSelectAllJobs: (ids: string[], checked: boolean) => void;
  onDeleteJobs: (ids: string[]) => void;
  onSaveJobNotes: (id: string, notes: string) => void;
  onOpenTracker: () => void;
  onPostStock: (event: FormEvent<HTMLFormElement>) => void;
  onRecordChangeover: (event: FormEvent<HTMLFormElement>) => void;
  setChangeNotes: (value: string) => void;
  setChangeProductId: (value: string) => void;
  setChangeQuantity: (value: string) => void;
  setChangeTechnicianId: (value: string) => void;
  setCustomerAddress: (value: string) => void;
  setCustomerName: (value: string) => void;
  setCustomerPhone: (value: string) => void;
  setJobNotes: (value: string) => void;
  setJobNumber: (value: string) => void;
  setJobType: (value: WarrantyJobType) => void;
  setPostProductId: (value: string) => void;
  setPostQuantity: (value: string) => void;
  setPostReference: (value: string) => void;
  setPostTracking: (value: string) => void;
  setPostWarehouseId: (value: string) => void;
  setSearchTerm: (value: string) => void;
  setSelectedJobId: (value: string) => void;
  setWarrantyDate: (value: string) => void;
  packQty: Record<string, string>;
  setPackQty: (value: Record<string, string>) => void;
  packType: "warranty" | "oneoff";
  setPackType: (value: "warranty" | "oneoff") => void;
  packReference: string;
  setPackReference: (value: string) => void;
  onRequestPack: () => void;
}) {
  const [editingNotesId, setEditingNotesId] = useState<string | null>(null);
  const [draftNotes, setDraftNotes] = useState("");
  const [warrantyTab, setWarrantyTab] = useState<"overview" | "post" | "change" | "pack" | "notes" | "new">("overview");
  const [jobsPage, setJobsPage] = useState(1);
  const JOBS_PER_PAGE = 5;
  const term = searchTerm.trim().toLowerCase();
  const filteredJobs = jobs.filter((job) =>
    [job.job_number, job.customer_name, job.customer_phone, job.customer_address, job.status]
      .filter(Boolean)
      .join(" ")
      .toLowerCase()
      .includes(term),
  );
  const filteredJobIds = filteredJobs.map((job) => job.id);
  const allJobsSelected = filteredJobIds.length > 0 && filteredJobIds.every((id) => selectedJobIds.includes(id));

  const pageCount = Math.max(1, Math.ceil(filteredJobs.length / JOBS_PER_PAGE));
  const currentPage = Math.min(jobsPage, pageCount);
  const pageJobs = filteredJobs.slice((currentPage - 1) * JOBS_PER_PAGE, currentPage * JOBS_PER_PAGE);
  const firstShown = filteredJobs.length ? (currentPage - 1) * JOBS_PER_PAGE + 1 : 0;
  const lastShown = Math.min(currentPage * JOBS_PER_PAGE, filteredJobs.length);

  const postedTotal = jobs.reduce((total, job) => total + sumJobMovement(job, data.movements, "customer_post", "good"), 0);
  const installedTotal = jobs.reduce((total, job) => total + sumJobMovement(job, data.movements, "install", "good"), 0);
  const faultyTotal = jobs.reduce((total, job) => total + sumJobMovement(job, data.movements, "faulty_collect", "faulty"), 0);

  const jobPosted = selectedJob ? sumJobMovement(selectedJob, data.movements, "customer_post", "good") : 0;
  const jobInstalled = selectedJob ? sumJobMovement(selectedJob, data.movements, "install", "good") : 0;
  const jobFaulty = selectedJob ? sumJobMovement(selectedJob, data.movements, "faulty_collect", "faulty") : 0;
  const selectedType: WarrantyJobType = selectedJob?.job_type ?? "warranty";
  const openJob = (id: string) => {
    setSelectedJobId(id);
    setWarrantyTab("overview");
  };
  const jobTabList: readonly (readonly [string, string])[] = selectedJob
    ? ([
        ["overview", "Overview"],
        ["post", "Post stock"],
        ["change", "Changeover"],
        ["pack", "Request pack"],
        ["notes", "Notes"],
      ] as const)
    : ([
        ["new", "Create job"],
        ["pack", "Request pack"],
      ] as const);
  const validTabKeys = jobTabList.map(([key]) => key);
  const activeWTab = validTabKeys.includes(warrantyTab) ? warrantyTab : validTabKeys[0];

  return (
    <section className="warranty-stack">
      <div className="metric-grid warranty-metrics">
        <div className="metric-card">
          <span className="metric-ic">
            <ClipboardList size={20} />
          </span>
          <span className="metric-body">
            <small>Warranty Jobs</small>
            <strong>{jobs.length.toLocaleString()}</strong>
          </span>
        </div>
        <div className="metric-card">
          <span className="metric-ic">
            <Truck size={20} />
          </span>
          <span className="metric-body">
            <small>Posted</small>
            <strong>{postedTotal.toLocaleString()}</strong>
          </span>
        </div>
        <div className="metric-card">
          <span className="metric-ic">
            <PackageCheck size={20} />
          </span>
          <span className="metric-body">
            <small>Installed</small>
            <strong>{installedTotal.toLocaleString()}</strong>
          </span>
        </div>
        <div className="metric-card">
          <span className="metric-ic">
            <AlertTriangle size={20} />
          </span>
          <span className="metric-body">
            <small>Faulty Held</small>
            <strong>{faultyTotal.toLocaleString()}</strong>
          </span>
        </div>
      </div>

      <div className="elec2-grid">
        <aside className="panel el-roster">
          <div className="el-roster-head">
            <div className="el-roster-top">
              <div>
                <h2>Jobs</h2>
                <p>{filteredJobs.length} visible job{filteredJobs.length === 1 ? "" : "s"}</p>
              </div>
              <button
                className="primary-button sm"
                type="button"
                onClick={() => {
                  setSelectedJobId("");
                  setWarrantyTab("new");
                }}
              >
                <Plus size={15} />
                New job
              </button>
            </div>
            <label className="el-search">
              <Search size={16} />
              <input value={searchTerm} onChange={(event) => setSearchTerm(event.target.value)} placeholder="Search jobs" />
            </label>
            <div className="wj-selectbar">
              <label className="select-all">
                <input
                  type="checkbox"
                  checked={allJobsSelected}
                  onChange={(event) => onSelectAllJobs(filteredJobIds, event.target.checked)}
                />
                Select all
              </label>
              {selectedJobIds.length > 0 ? (
                <button className="danger-button sm" type="button" onClick={() => onDeleteJobs(selectedJobIds)}>
                  <Trash2 size={14} />
                  Delete {selectedJobIds.length}
                </button>
              ) : (
                <button className="linklike" type="button" onClick={onOpenTracker}>
                  Full tracker
                </button>
              )}
            </div>
          </div>

          <div className="el-roster-list wj-list">
            {pageJobs.map((job) => {
              const rowType: WarrantyJobType = job.job_type ?? "warranty";
              const isActive = selectedJobId === job.id;
              const isPicked = selectedJobIds.includes(job.id);
              return (
                <div
                  className={`wj-row ${statusCardClass[job.status]}${isActive ? " active" : ""}${isPicked ? " picked" : ""}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => openJob(isActive ? "" : job.id)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      openJob(isActive ? "" : job.id);
                    }
                  }}
                  key={job.id}
                >
                  <label className="pick" onClick={(event) => event.stopPropagation()}>
                    <input
                      type="checkbox"
                      checked={isPicked}
                      onChange={() => onToggleJobSelect(job.id)}
                      aria-label={`Select job ${job.job_number}`}
                    />
                  </label>
                  <div className="wj-main">
                    <div className="wj-top">
                      <strong>{job.job_number}</strong>
                      <em className={`type-badge ${rowType === "oneoff" ? "oneoff" : "warranty"}`}>
                        {rowType === "oneoff" ? "One-Off" : "Warranty"}
                      </em>
                    </div>
                    <span className="wj-cust">{job.customer_name}</span>
                  </div>
                  <span className={`status-chip ${statusChipClass[job.status]} wj-chip`}>{statusLabels[job.status]}</span>
                </div>
              );
            })}
            {pageJobs.length === 0 ? <p className="muted" style={{ padding: "8px 4px" }}>No jobs match your search.</p> : null}
          </div>

          <div className="pager wj-pager">
            <span className="pager-info">
              {filteredJobs.length ? `${firstShown}–${lastShown} of ${filteredJobs.length}` : "No jobs"}
            </span>
            <div className="pager-controls">
              <button
                className="ghost-button sm"
                type="button"
                disabled={currentPage <= 1}
                onClick={() => setJobsPage(currentPage - 1)}
              >
                Prev
              </button>
              {Array.from({ length: pageCount }, (_, index) => index + 1).map((n) => (
                <button
                  key={n}
                  type="button"
                  className={`pager-num${n === currentPage ? " active" : ""}`}
                  aria-current={n === currentPage ? "page" : undefined}
                  onClick={() => setJobsPage(n)}
                >
                  {n}
                </button>
              ))}
              <button
                className="ghost-button sm"
                type="button"
                disabled={currentPage >= pageCount}
                onClick={() => setJobsPage(currentPage + 1)}
              >
                Next
              </button>
            </div>
          </div>
        </aside>

        <div className="el-detail">
          <section className="panel el-card">
            <div className="el-dhead">
              <span className="el-bigav">
                {selectedJob ? <ClipboardList size={22} /> : <ClipboardPlus size={22} />}
              </span>
              <div className="el-dwho">
                <h2>{selectedJob ? selectedJob.job_number : activeWTab === "pack" ? "Request a pack" : "Create a job"}</h2>
                <div className="el-tags">
                  {selectedJob ? (
                    <>
                      <span className={`type-badge ${selectedType === "oneoff" ? "oneoff" : "warranty"}`}>
                        {selectedType === "oneoff" ? "One-Off" : "Warranty"}
                      </span>
                      <span className="el-tagchip">{selectedJob.customer_name}</span>
                      {selectedJob.customer_phone ? (
                        <span className="el-tagchip">
                          <Phone size={13} />
                          {selectedJob.customer_phone}
                        </span>
                      ) : null}
                      <span className="el-tagchip">Created {formatJobDateTime(selectedJob.created_at)}</span>
                    </>
                  ) : (
                    <span className="el-tagchip">No job selected</span>
                  )}
                </div>
              </div>
              {selectedJob ? (
                <div className="el-dactions">
                  <select
                    className={`job-status-select status-chip ${statusChipClass[selectedJob.status]}`}
                    value={selectedJob.status}
                    aria-label={`Status for job ${selectedJob.job_number}`}
                    onChange={(event) => onChangeJobStatus(selectedJob.id, event.target.value as WarrantyJobStatus)}
                  >
                    <option value="open">Open</option>
                    <option value="posted">Posted</option>
                    <option value="completed">Replaced</option>
                    <option value="cancelled">Closed</option>
                  </select>
                  <button className="danger-button ghost sm" type="button" onClick={() => onDeleteJobs([selectedJob.id])}>
                    <Trash2 size={15} />
                    Delete
                  </button>
                </div>
              ) : null}
            </div>

            {selectedJob ? (
              <div className="el-statstrip">
                <div className="el-stat hero">
                  <span>Posted</span>
                  <strong>{jobPosted.toLocaleString()}</strong>
                </div>
                <div className="el-stat">
                  <span>Installed</span>
                  <strong>{jobInstalled.toLocaleString()}</strong>
                </div>
                <div className="el-stat">
                  <span>Faulty held</span>
                  <strong className="soft">{jobFaulty.toLocaleString()}</strong>
                </div>
              </div>
            ) : null}

            <div className="el-tabbar" role="tablist">
              {jobTabList.map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={activeWTab === key}
                  className={`el-tab${activeWTab === key ? " active" : ""}`}
                  onClick={() => setWarrantyTab(key as typeof warrantyTab)}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="el-tabbody">
              {selectedJob && activeWTab === "overview" ? (
                <>
                  <p className="el-intro">Snapshot of {selectedJob.job_number} — {selectedJob.customer_name}.</p>
                  <div className="wj-facts">
                    <div>
                      <span>Created</span>
                      <strong>{formatJobDateTime(selectedJob.created_at)}</strong>
                    </div>
                    <div>
                      <span>Last action</span>
                      <strong>{formatJobDateTime(selectedJob.updated_at ?? selectedJob.created_at)}</strong>
                    </div>
                    <div>
                      <span>Address</span>
                      <strong>{selectedJob.customer_address || "Not entered"}</strong>
                    </div>
                    <div>
                      <span>Phone</span>
                      <strong>{selectedJob.customer_phone || "Not entered"}</strong>
                    </div>
                    <div>
                      <span>Posted to customer</span>
                      <strong>{describeMovementProducts(selectedJob, data.movements, data.products, "customer_post") || "None"}</strong>
                    </div>
                    <div>
                      <span>Installed</span>
                      <strong>{describeMovementProducts(selectedJob, data.movements, data.products, "install") || "None"}</strong>
                    </div>
                    <div>
                      <span>Replaced (faulty returned)</span>
                      <strong>{describeMovementProducts(selectedJob, data.movements, data.products, "faulty_collect") || "None"}</strong>
                    </div>
                  </div>
                </>
              ) : null}

              {selectedJob && activeWTab === "post" ? (
                <>
                  <p className="el-intro">
                    Moves good stock out of a warehouse and links it to {selectedJob.job_number} — {selectedJob.customer_name}.
                  </p>
                  <form className="warranty-form" onSubmit={onPostStock}>
                    <label>
                      Date
                      <input type="date" value={warrantyDate} onChange={(event) => setWarrantyDate(event.target.value)} required />
                    </label>
                    <label>
                      Warehouse
                      <select value={postWarehouseId} onChange={(event) => setPostWarehouseId(event.target.value)} required>
                        {warehouses.map((holder) => (
                          <option value={holder.id} key={holder.id}>
                            {holder.name} ({getBalance(goodBalanceMap, holder.id, postProductId)} good)
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Product
                      <select value={postProductId} onChange={(event) => setPostProductId(event.target.value)} required>
                        {activeProducts.map((product) => (
                          <option value={product.id} key={product.id}>
                            {product.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Quantity
                      <input
                        type="number"
                        min="1"
                        step="1"
                        value={postQuantity}
                        onChange={(event) => setPostQuantity(event.target.value)}
                        required
                      />
                    </label>
                    <label>
                      Reference
                      <input value={postReference} onChange={(event) => setPostReference(event.target.value)} placeholder="AusPost / slip" />
                    </label>
                    <label>
                      Tracking
                      <input value={postTracking} onChange={(event) => setPostTracking(event.target.value)} />
                    </label>
                    <button className="primary-button full-width" type="submit" disabled={submitting || !warehouses.length}>
                      <Truck size={18} />
                      Save customer posting
                    </button>
                  </form>
                </>
              ) : null}

              {selectedJob && activeWTab === "change" ? (
                <>
                  <p className="el-intro">
                    Good stock is installed; faulty stock is added to the electrician. For {selectedJob.job_number} — {selectedJob.customer_name}.
                  </p>
                  <form className="warranty-form" onSubmit={onRecordChangeover}>
                    <label>
                      Electrician
                      <select value={changeTechnicianId} onChange={(event) => setChangeTechnicianId(event.target.value)} required>
                        {technicians.map((holder) => (
                          <option value={holder.id} key={holder.id}>
                            {holder.name} ({getBalance(goodBalanceMap, holder.id, changeProductId)} good)
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Product
                      <select value={changeProductId} onChange={(event) => setChangeProductId(event.target.value)} required>
                        {activeProducts.map((product) => (
                          <option value={product.id} key={product.id}>
                            {product.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Faulty count
                      <input
                        type="number"
                        min="1"
                        step="1"
                        value={changeQuantity}
                        onChange={(event) => setChangeQuantity(event.target.value)}
                        required
                      />
                    </label>
                    <div className="availability-note">
                      Good stock available: {getBalance(goodBalanceMap, changeTechnicianId, changeProductId).toLocaleString()}
                      <br />
                      Faulty held now: {getBalance(faultyBalanceMap, changeTechnicianId, changeProductId).toLocaleString()}
                    </div>
                    <label className="full-width">
                      Notes
                      <textarea value={changeNotes} onChange={(event) => setChangeNotes(event.target.value)} rows={3} />
                    </label>
                    <button className="primary-button full-width" type="submit" disabled={submitting || !technicians.length}>
                      <PackageCheck size={18} />
                      Save changeover
                    </button>
                  </form>
                </>
              ) : null}

              {activeWTab === "pack" ? (
                <>
                  <p className="el-intro">
                    Emails Specific Freight (Damien Doyle, CC {pickupConfig.freight.cc.join(", ")}) to pack stock for posting to a
                    customer and send dimensions. Opens a preview you can edit, with a PDF download. Does not move stock.
                  </p>
                  <div className="stack-form">
                    <div className="warranty-form">
                      <label>
                        Request type
                        <select value={packType} onChange={(event) => setPackType(event.target.value as "warranty" | "oneoff")}>
                          <option value="warranty">Warranty</option>
                          <option value="oneoff">One-Off Post</option>
                        </select>
                      </label>
                      <label>
                        Reference
                        <input
                          value={packReference}
                          onChange={(event) => setPackReference(event.target.value)}
                          placeholder={selectedJob ? `${selectedJob.job_number} (job)` : "Customer reference number"}
                        />
                      </label>
                    </div>
                    <div className="qty-list">
                      {activeProducts.map((product) => {
                        const freight = warehouses.find((holder) => holder.name.toLowerCase().includes("specific freight")) ?? warehouses[0];
                        return (
                          <div className="qty-row" key={product.id}>
                            <div className="qty-name">
                              <strong>{product.name}</strong>
                              <span>
                                {freight ? `${getBalance(goodBalanceMap, freight.id, product.id).toLocaleString()} at Specific Freight` : " "}
                              </span>
                            </div>
                            <input
                              type="number"
                              min="0"
                              step="1"
                              placeholder="0"
                              value={packQty[product.id] ?? ""}
                              onChange={(event) => setPackQty({ ...packQty, [product.id]: event.target.value })}
                            />
                          </div>
                        );
                      })}
                    </div>
                    <div className="form-actions">
                      <button className="primary-button" type="button" onClick={onRequestPack}>
                        <Truck size={18} />
                        Review pack request
                      </button>
                    </div>
                  </div>
                </>
              ) : null}

              {selectedJob && activeWTab === "notes" ? (
                <div className="job-notes wj-notes">
                  <div className="job-notes-head">
                    <span>Notes</span>
                    {editingNotesId === selectedJob.id ? (
                      <span className="job-notes-tools">
                        <button
                          className="icon-text-button"
                          type="button"
                          onClick={() => {
                            onSaveJobNotes(selectedJob.id, draftNotes);
                            setEditingNotesId(null);
                          }}
                        >
                          <Check size={15} /> Save
                        </button>
                        <button className="icon-text-button" type="button" onClick={() => setEditingNotesId(null)}>
                          <X size={15} /> Cancel
                        </button>
                      </span>
                    ) : (
                      <button
                        className="icon-text-button"
                        type="button"
                        onClick={() => {
                          setEditingNotesId(selectedJob.id);
                          setDraftNotes(selectedJob.notes ?? "");
                        }}
                      >
                        <Pencil size={15} /> Edit
                      </button>
                    )}
                  </div>
                  {editingNotesId === selectedJob.id ? (
                    <textarea rows={5} value={draftNotes} onChange={(event) => setDraftNotes(event.target.value)} autoFocus />
                  ) : (
                    <p className={selectedJob.notes ? "wj-notes-body" : "wj-notes-body muted"}>{selectedJob.notes ? <LinkifiedText value={selectedJob.notes} /> : "No notes yet."}</p>
                  )}
                </div>
              ) : null}

              {!selectedJob && activeWTab === "new" ? (
                <>
                  <p className="el-intro">Add a new warranty or one-off post job.</p>
                  <form className="warranty-form" onSubmit={onCreateJob}>
                    <label>
                      Type
                      <select value={jobType} onChange={(event) => setJobType(event.target.value as WarrantyJobType)}>
                        <option value="warranty">Warranty</option>
                        <option value="oneoff">One-Off Post</option>
                      </select>
                    </label>
                    <label>
                      Job number
                      <input
                        value={jobNumber}
                        onChange={(event) => setJobNumber(event.target.value)}
                        placeholder="Enter job number"
                        required
                      />
                    </label>
                    <label>
                      Customer
                      <input
                        value={customerName}
                        onChange={(event) => setCustomerName(event.target.value)}
                        placeholder="Enter customer name"
                        required
                      />
                    </label>
                    <label>
                      Phone
                      <input
                        value={customerPhone}
                        onChange={(event) => setCustomerPhone(event.target.value)}
                        placeholder="Enter phone number"
                      />
                    </label>
                    <label className="full-width">
                      Address
                      <input
                        value={customerAddress}
                        onChange={(event) => setCustomerAddress(event.target.value)}
                        placeholder="Enter full address"
                      />
                    </label>
                    <label className="full-width">
                      Notes
                      <textarea
                        value={jobNotes}
                        onChange={(event) => setJobNotes(event.target.value)}
                        rows={2}
                        placeholder="Add notes (optional)"
                      />
                    </label>
                    <button className="primary-button full-width" type="submit" disabled={submitting}>
                      <Plus size={18} />
                      Create job
                    </button>
                  </form>
                </>
              ) : null}
            </div>
          </section>
        </div>
      </div>
    </section>
  );
}

function TrackingLink({ tracking }: { tracking: string | null | undefined }) {
  if (!tracking) return null;
  const value = tracking.trim();
  const looksUrl = /^(https?:\/\/|www\.)/i.test(value) || /^[^\s]+\.[a-z]{2,}(\/|$)/i.test(value);
  if (!looksUrl) return <span className="tracking-text">Tracking: {value}</span>;
  const href = /^https?:\/\//i.test(value) ? value : `https://${value}`;
  return (
    <a className="link-button" href={href} target="_blank" rel="noopener noreferrer">
      Tracking
    </a>
  );
}

function LinkifiedText({ value }: { value: string }) {
  const parts = value.split(/(https?:\/\/[^\s]+)/gi);
  return (
    <>
      {parts.map((part, index) =>
        /^https?:\/\//i.test(part) ? (
          <a className="link-button" href={part} target="_blank" rel="noopener noreferrer" key={`${part}-${index}`}>
            Tracking
          </a>
        ) : (
          part
        ),
      )}
    </>
  );
}

// Like LinkifiedText, but long URLs are collapsed to a short "Link" chip that
// opens the address in a new tab, so a big workdrive URL does not fill the row.
function LinkifiedCompact({ value, label = "Tracking" }: { value: string; label?: string }) {
  const parts = value.split(/(https?:\/\/[^\s]+)/gi);
  return (
    <>
      {parts.map((part, index) =>
        /^https?:\/\//i.test(part) ? (
          <a className="link-button" href={part} target="_blank" rel="noopener noreferrer" key={`${part}-${index}`}>
            {label}
          </a>
        ) : (
          part
        ),
      )}
    </>
  );
}

function LedgerView({
  data,
  filteredMovements,
  movementFilter,
  searchTerm,
  submitting,
  deleteMovement,
  deleteMovements,
  setMovementFilter,
  setSearchTerm,
  full = false,
  holders = [],
  holderId = "",
  setHolderId,
  onBack,
  onOpenFull,
}: {
  data: StockData;
  filteredMovements: Movement[];
  movementFilter: MovementType | "all";
  searchTerm: string;
  submitting: boolean;
  deleteMovement: (movementId: string) => void;
  deleteMovements: (movementIds: string[]) => void;
  setMovementFilter: (value: MovementType | "all") => void;
  setSearchTerm: (value: string) => void;
  full?: boolean;
  holders?: Holder[];
  holderId?: string;
  setHolderId?: (value: string) => void;
  onBack?: () => void;
  onOpenFull?: () => void;
}) {
  const holderName = (id: string | null) => data.holders.find((holder) => holder.id === id)?.name ?? "";
  const productName = (id: string) => data.products.find((product) => product.id === id)?.name ?? "Unknown product";
  const routeText = (movement: Movement) => {
    const from = holderName(movement.from_holder_id);
    const to = holderName(movement.to_holder_id);
    if (from && to) return `${from} → ${to}`;
    return to || from || "Stock count";
  };

  const isFiltered = searchTerm.trim() !== "" || movementFilter !== "all";
  const LEDGER_LIMIT = 12;
  const visible = full || isFiltered ? filteredMovements : filteredMovements.slice(0, LEDGER_LIMIT);
  const hiddenCount = full ? 0 : filteredMovements.length - visible.length;
  const holderLabel = holders.find((holder) => holder.id === holderId)?.name ?? "";

  // Delete mode: tick rows, then delete the selection in one go.
  const [selecting, setSelecting] = useState(false);
  // Selected movement ids, so one entry inside a combined row can be picked on its own.
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [expandedRows, setExpandedRows] = useState<Set<string>>(new Set());
  const ledgerProducts = sortProducts(data.products.filter((product) => product.active));

  // Group the visible movements into one card per date. Installs are dated to
  // the week-ending Sunday, so they get their own card headed "Week ending …"
  // even when a normal movement shares that calendar date.
  const groupMap = new Map<string, { date: string; install: boolean; items: Movement[] }>();
  visible.forEach((movement) => {
    const install = movement.movement_type === "install";
    const key = `${movement.movement_date}|${install ? "week" : "day"}`;
    const group = groupMap.get(key) ?? { date: movement.movement_date, install, items: [] };
    group.items.push(movement);
    groupMap.set(key, group);
  });
  const movementGroups = Array.from(groupMap.values()).sort(
    (a, b) => b.date.localeCompare(a.date) || (a.install === b.install ? 0 : a.install ? -1 : 1),
  );

  // Inside a day, movements of the same type, route and reference share one row
  // with a column per product.
  type LedgerRow = { key: string; sample: Movement; ids: string[]; items: Movement[]; byProduct: Map<string, number> };
  const rowsFor = (group: { date: string; install: boolean; items: Movement[] }) => {
    const rows = new Map<string, LedgerRow>();
    group.items.forEach((movement) => {
      const key = [
        group.date,
        movement.movement_type,
        getMovementCondition(movement),
        movement.from_holder_id ?? "",
        movement.to_holder_id ?? "",
        movement.job_number ?? "",
        movement.customer_name ?? "",
        movement.reference ?? "",
        movement.tracking ?? "",
        movement.movement_status ?? "",
      ].join("|");
      const row = rows.get(key) ?? { key, sample: movement, ids: [], items: [], byProduct: new Map<string, number>() };
      row.ids.push(movement.id);
      row.items.push(movement);
      row.byProduct.set(movement.product_id, (row.byProduct.get(movement.product_id) ?? 0) + movement.quantity);
      rows.set(key, row);
    });
    return Array.from(rows.values());
  };
  // Club the day groups into week-ending-Sunday boxes, newest first.
  const ledgerWeeks = (() => {
    const map = new Map<string, { key: string; groups: typeof movementGroups; ids: string[] }>();
    movementGroups.forEach((group) => {
      const key = weekEndingSunday(group.date);
      const week = map.get(key) ?? { key, groups: [], ids: [] };
      week.groups.push(group);
      week.ids.push(...group.items.map((item) => item.id));
      map.set(key, week);
    });
    return Array.from(map.values()).sort((a, b) => b.key.localeCompare(a.key));
  })();
  const allRows = movementGroups.flatMap((group) => rowsFor(group));
  const allIds = allRows.flatMap((row) => row.ids);
  const selectedIds = allIds.filter((id) => selectedKeys.has(id));
  const allSelected = allIds.length > 0 && allIds.every((id) => selectedKeys.has(id));
  const stopSelecting = () => {
    setSelecting(false);
    setSelectedKeys(new Set());
  };
  // Tick or untick a whole row (every entry in it) or a single entry.
  const toggleIds = (ids: string[]) =>
    setSelectedKeys((current) => {
      const next = new Set(current);
      const everySelected = ids.every((id) => next.has(id));
      ids.forEach((id) => (everySelected ? next.delete(id) : next.add(id)));
      return next;
    });
  const toggleExpandedRow = (key: string) =>
    setExpandedRows((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  return (
    <section className={`panel ledger-panel${full ? " ledger-full" : ""}`}>
      <div className="panel-header ledger-header">
        <div className="ledger-head-left">
          {full && onBack ? (
            <button className="ghost-button sm" type="button" onClick={onBack}>
              <ArrowLeft size={17} />
              Back
            </button>
          ) : null}
          {selecting ? (
            <div className="mh-tools">
              <button
                className="secondary-button sm"
                type="button"
                onClick={() => setSelectedKeys(allSelected ? new Set() : new Set(allIds))}
              >
                {allSelected ? "Clear all" : "Select all"}
              </button>
              <button className="secondary-button sm" type="button" onClick={stopSelecting}>
                Cancel
              </button>
              <button
                className="danger-button sm"
                type="button"
                disabled={!selectedIds.length || submitting}
                onClick={async () => {
                  await deleteMovements(selectedIds);
                  stopSelecting();
                }}
              >
                <Trash2 size={15} />
                Delete selected ({selectedIds.length})
              </button>
            </div>
          ) : (
            <button
              className="secondary-button sm"
              type="button"
              disabled={!allRows.length}
              onClick={() => setSelecting(true)}
            >
              <Trash2 size={15} />
              Delete
            </button>
          )}
          <div>
            <h2>Movement Ledger{full && holderLabel ? ` — ${holderLabel}` : ""}</h2>
            <p>
              {full
                ? `${filteredMovements.length.toLocaleString()} movement${filteredMovements.length === 1 ? "" : "s"}`
                : isFiltered
                  ? `${filteredMovements.length.toLocaleString()} matching movements`
                  : `Showing ${visible.length} of ${filteredMovements.length.toLocaleString()} movements`}
            </p>
          </div>
        </div>
        <div className="ledger-tools">
          <label className="search-box">
            <Search size={17} />
            <input value={searchTerm} onChange={(event) => setSearchTerm(event.target.value)} placeholder="Search" />
          </label>
          {full && setHolderId ? (
            <select value={holderId} onChange={(event) => setHolderId(event.target.value)} aria-label="Filter by holder">
              <option value="">All holders</option>
              {holders.map((holder) => (
                <option value={holder.id} key={holder.id}>
                  {holder.name}
                </option>
              ))}
            </select>
          ) : null}
          <select value={movementFilter} onChange={(event) => setMovementFilter(event.target.value as MovementType | "all")}>
            <option value="all">All</option>
            {(Object.keys(movementLabels) as MovementType[]).map((type) => (
              <option value={type} key={type}>
                {movementLabels[type]}
              </option>
            ))}
          </select>
          {!full && onOpenFull ? (
            <button className="secondary-button" type="button" onClick={onOpenFull}>
              <ClipboardList size={17} />
              Open full ledger
            </button>
          ) : null}
        </div>
      </div>

      <div className="ledger-list">
        <div className="mh-weeks">
        {ledgerWeeks.map((week) => {
          const weekPicked = week.ids.filter((id) => selectedKeys.has(id)).length;
          const weekFully = weekPicked === week.ids.length;
          return (
          <div className="mh-week" key={week.key}>
            <div className="mh-week-head">
              {selecting ? (
                <input
                  type="checkbox"
                  checked={weekFully}
                  ref={(element) => {
                    if (element) element.indeterminate = weekPicked > 0 && !weekFully;
                  }}
                  onChange={() => toggleIds(week.ids)}
                  aria-label="Select the whole week"
                />
              ) : null}
              <strong>{formatWeekEnding(week.key)}</strong>
              <span>
                {week.ids.length} movement{week.ids.length === 1 ? "" : "s"}
              </span>
            </div>
            {(() => {
              // One section per day; inside it one compact line per movement row.
              const days: { date: string; rows: LedgerRow[] }[] = [];
              week.groups.forEach((group) => {
                const rows = rowsFor(group);
                const last = days[days.length - 1];
                if (last && last.date === group.date) last.rows.push(...rows);
                else days.push({ date: group.date, rows });
              });
              const spanCols = ledgerProducts.length + 1;
              const checkCell = (ids: string[], label: string) => {
                const picked = ids.filter((id) => selectedKeys.has(id)).length;
                const fully = picked === ids.length;
                return (
                  <td className="lg-check">
                    <input
                      type="checkbox"
                      checked={fully}
                      ref={(element) => {
                        if (element) element.indeterminate = picked > 0 && !fully;
                      }}
                      onChange={() => toggleIds(ids)}
                      onClick={(event) => event.stopPropagation()}
                      aria-label={label}
                    />
                  </td>
                );
              };
              return (
                <div className="lg-scroll">
                  <table className="lg-table">
                    <colgroup>
                      {selecting ? <col className="lg-col-check" /> : null}
                      <col />
                      {ledgerProducts.map((product) => (
                        <col className="lg-col-num" key={product.id} />
                      ))}
                    </colgroup>
                    <thead>
                      <tr>
                        {selecting ? <th className="lg-check" /> : null}
                        <th>Movement</th>
                        {ledgerProducts.map((product) => (
                          <th className="lg-num" key={product.id} title={product.name}>
                            {product.sku ?? product.name}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    {days.map((day) => {
                      const dayIds = day.rows.flatMap((row) => row.ids);
                      return (
                        <tbody key={day.date}>
                          <tr className="lg-day">
                            {selecting ? checkCell(dayIds, "Select the whole day") : null}
                            <td colSpan={spanCols}>
                              {formatDateOnly(day.date, true)}
                              <span>
                                {dayIds.length} movement{dayIds.length === 1 ? "" : "s"}
                              </span>
                            </td>
                          </tr>
                          {day.rows.map((row) => {
                            const movement = row.sample;
                            const reference = [movement.job_number, movement.customer_name, movement.reference]
                              .filter(Boolean)
                              .join(" / ");
                            const picked = row.ids.some((id) => selectedKeys.has(id));
                            const multi = row.ids.length > 1;
                            const expanded = expandedRows.has(row.key);
                            return (
                              <Fragment key={row.key}>
                                <tr
                                  className={`lg-row${picked ? " is-picked" : ""}${selecting ? " is-selectable" : ""}`}
                                  onClick={selecting ? () => toggleIds(row.ids) : undefined}
                                >
                                  {selecting ? checkCell(row.ids, "Select all entries in this row") : null}
                                  <td className="lg-mv">
                                    <div className="lg-line">
                                      <span className={`lg-chip ${movementTone[movement.movement_type]}`}>
                                        {movementLabels[movement.movement_type]}
                                      </span>
                                      <span className="lg-who">{routeText(movement)}</span>
                                      {getMovementCondition(movement) === "faulty" ? (
                                        <span className="lg-tag faulty">Faulty</span>
                                      ) : null}
                                      {isPendingMovement(movement) ? (
                                        <span className="lg-tag transit">
                                          In transit · {modeWords[fulfilmentModeOf(movement.reference)].waiting}
                                        </span>
                                      ) : null}
                                      {multi ? (
                                        <button
                                          type="button"
                                          className={`lg-toggle${expanded ? " is-open" : ""}`}
                                          aria-expanded={expanded}
                                          onClick={(event) => {
                                            event.stopPropagation();
                                            toggleExpandedRow(row.key);
                                          }}
                                        >
                                          {row.ids.length} entries
                                          <span aria-hidden="true">▾</span>
                                        </button>
                                      ) : null}
                                    </div>
                                    {reference || movement.tracking ? (
                                      <div className="lg-meta">
                                        {reference ? <LinkifiedCompact value={reference} /> : null}
                                        {reference && movement.tracking ? <span className="lg-dot">·</span> : null}
                                        <TrackingLink tracking={movement.tracking} />
                                      </div>
                                    ) : null}
                                  </td>
                                  {ledgerProducts.map((product) => {
                                    const value = row.byProduct.get(product.id);
                                    return (
                                      <td className={`lg-num${value === undefined ? " is-empty" : ""}`} key={product.id}>
                                        {value === undefined ? "—" : value.toLocaleString()}
                                      </td>
                                    );
                                  })}
                                </tr>
                                {multi && expanded
                                  ? [...row.items]
                                      .sort(
                                        (x, y) =>
                                          ledgerProducts.findIndex((product) => product.id === x.product_id) -
                                          ledgerProducts.findIndex((product) => product.id === y.product_id),
                                      )
                                      .map((entry) => {
                                      const entryPicked = selectedKeys.has(entry.id);
                                      return (
                                        <tr
                                          key={entry.id}
                                          className={`lg-child${entryPicked ? " is-picked" : ""}${selecting ? " is-selectable" : ""}`}
                                          onClick={selecting ? () => toggleIds([entry.id]) : undefined}
                                        >
                                          {selecting ? checkCell([entry.id], "Select this entry") : null}
                                          <td className="lg-mv">{productName(entry.product_id)}</td>
                                          {ledgerProducts.map((product) => (
                                            <td
                                              className={`lg-num${product.id === entry.product_id ? "" : " is-empty"}`}
                                              key={product.id}
                                            >
                                              {product.id === entry.product_id ? entry.quantity.toLocaleString() : "—"}
                                            </td>
                                          ))}
                                        </tr>
                                      );
                                    })
                                  : null}
                              </Fragment>
                            );
                          })}
                        </tbody>
                      );
                    })}
                  </table>
                </div>
              );
            })()}
          </div>
          );
        })}
        </div>

        {visible.length === 0 ? <p className="ledger-empty muted">No movements to show.</p> : null}
        {hiddenCount > 0 ? (
          <p className="ledger-more muted">
            {hiddenCount.toLocaleString()} older movements hidden.{" "}
            {onOpenFull ? (
              <button className="linklike" type="button" onClick={onOpenFull}>
                Open the full ledger
              </button>
            ) : (
              "Search or filter to find them."
            )}
          </p>
        ) : null}
      </div>
    </section>
  );
}

function ElectriciansView({
  technicians,
  warehouses,
  activeProducts,
  goodBalanceMap,
  faultyBalanceMap,
  data,
  selectedElectricianId,
  giveWarehouseId,
  giveDate,
  giveReference,
  giveQty,
  installDate,
  installReference,
  installQty,
  submitting,
  setSelectedElectricianId,
  setGiveWarehouseId,
  setGiveDate,
  setGiveReference,
  setGiveQty,
  setInstallDate,
  setInstallReference,
  setInstallQty,
  pickupReleaseDate,
  pickupQty,
  pickupNotes,
  pickupMode,
  pickupWarehouseId,
  setPickupWarehouseId,
  pickupManual,
  setPickupManual,
  onRecordManualRequest,
  sendingSlip,
  setPickupReleaseDate,
  setPickupQty,
  setPickupNotes,
  setPickupMode,
  lossDate,
  lossQty,
  lossCharged,
  lossAmount,
  lossNotes,
  setLossDate,
  setLossQty,
  setLossCharged,
  setLossAmount,
  setLossNotes,
  onGiveStock,
  onRecordInstall,
  onRecordLoss,
  onSwapProduct,
  transferToId,
  transferDate,
  transferReference,
  transferTracking,
  transferQty,
  setTransferToId,
  setTransferDate,
  setTransferReference,
  setTransferTracking,
  setTransferQty,
  onTransferStock,
  onDownloadTransferDocket,
  onToggleLossCharged,
  onDeleteMovement,
  onDeleteMovements,
  onDownloadPickupSlip,
  onSendPickupSlip,
  pendingPickups,
  onConfirmPickup,
  onCancelPickup,
  onEmailReport,
  onDownloadReport,
  onViewHistory,
}: {
  technicians: Holder[];
  warehouses: Holder[];
  activeProducts: Product[];
  goodBalanceMap: Map<string, number>;
  faultyBalanceMap: Map<string, number>;
  data: StockData;
  selectedElectricianId: string;
  giveWarehouseId: string;
  giveDate: string;
  giveReference: string;
  giveQty: Record<string, string>;
  installDate: string;
  installReference: string;
  installQty: Record<string, string>;
  submitting: boolean;
  setSelectedElectricianId: (value: string) => void;
  setGiveWarehouseId: (value: string) => void;
  setGiveDate: (value: string) => void;
  setGiveReference: (value: string) => void;
  setGiveQty: (value: Record<string, string>) => void;
  setInstallDate: (value: string) => void;
  setInstallReference: (value: string) => void;
  setInstallQty: (value: Record<string, string>) => void;
  pickupReleaseDate: string;
  pickupQty: Record<string, string>;
  pickupNotes: string;
  pickupMode: "Pickup" | "Delivery";
  pickupWarehouseId: string;
  setPickupWarehouseId: (value: string) => void;
  pickupManual: boolean;
  setPickupManual: (value: boolean) => void;
  onRecordManualRequest: () => void;
  sendingSlip: boolean;
  setPickupReleaseDate: (value: string) => void;
  setPickupQty: (value: Record<string, string>) => void;
  setPickupNotes: (value: string) => void;
  setPickupMode: (value: "Pickup" | "Delivery") => void;
  lossDate: string;
  lossQty: Record<string, string>;
  lossCharged: boolean;
  lossAmount: string;
  lossNotes: string;
  setLossDate: (value: string) => void;
  setLossQty: (value: Record<string, string>) => void;
  setLossCharged: (value: boolean) => void;
  setLossAmount: (value: string) => void;
  setLossNotes: (value: string) => void;
  onGiveStock: (event: FormEvent<HTMLFormElement>) => void;
  onRecordInstall: (event: FormEvent<HTMLFormElement>) => void;
  onRecordLoss: (event: FormEvent<HTMLFormElement>) => void;
  onSwapProduct: (holderId: string, fromProductId: string, toProductId: string, quantity: number) => void;
  transferToId: string;
  transferDate: string;
  transferReference: string;
  transferTracking: string;
  transferQty: Record<string, string>;
  setTransferToId: (value: string) => void;
  setTransferDate: (value: string) => void;
  setTransferReference: (value: string) => void;
  setTransferTracking: (value: string) => void;
  setTransferQty: (value: Record<string, string>) => void;
  onTransferStock: (event: FormEvent<HTMLFormElement>) => void;
  onDownloadTransferDocket: () => void;
  onToggleLossCharged: (movement: Movement) => void;
  onDeleteMovement: (movementId: string) => void;
  onDeleteMovements: (movementIds: string[]) => void;
  onDownloadPickupSlip: () => void;
  onSendPickupSlip: () => void;
  pendingPickups: PendingPickupBatch[];
  onConfirmPickup: (batch: PendingPickupBatch) => void;
  onCancelPickup: (batch: PendingPickupBatch) => void;
  onEmailReport: () => void;
  onDownloadReport: () => void;
  onViewHistory: (electricianId: string) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const [tab, setTab] = useState<
    "overview" | "give" | "install" | "installed" | "request" | "transfer" | "loss" | "history"
  >("overview");
  const [installWeek, setInstallWeek] = useState<string>("all");
  const [installMode, setInstallMode] = useState<"day" | "week">("day");
  // The product swap form: which product gives up units, which receives them.
  const [swapOpen, setSwapOpen] = useState(false);
  const [swapFromId, setSwapFromId] = useState("");
  const [swapToId, setSwapToId] = useState("");
  const [swapQty, setSwapQty] = useState("1");
  const [rosterTerm, setRosterTerm] = useState("");
  // History tab: pick rows with checkboxes, then delete the selection.
  const [historySelecting, setHistorySelecting] = useState(false);
  // Selected movement ids (so a single entry inside a clubbed row can be picked).
  const [historySelected, setHistorySelected] = useState<Set<string>>(new Set());
  const [historyExpanded, setHistoryExpanded] = useState<Set<string>>(new Set());
  const electrician = technicians.find((holder) => holder.id === selectedElectricianId) ?? null;
  const initialsOf = (name: string) =>
    name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase() ?? "")
      .join("") || "?";
  const productName = (id: string) => activeProducts.find((product) => product.id === id)?.name ?? "Unknown product";
  const warehouseName = (id: string | null) => warehouses.find((holder) => holder.id === id)?.name ?? "";
  const holderHasStock = (holder: Holder) =>
    activeProducts.some(
      (product) =>
        getBalance(goodBalanceMap, holder.id, product.id) !== 0 || getBalance(faultyBalanceMap, holder.id, product.id) !== 0,
    );
  const withStock = technicians.filter(holderHasStock);
  const visibleTechnicians = showAll
    ? technicians
    : technicians.filter((holder) => holderHasStock(holder) || holder.id === selectedElectricianId);

  if (!technicians.length) {
    return (
      <section className="empty-state">
        <HardHat size={36} />
        <h2>No electricians yet</h2>
        <p className="muted">Add electricians on the Setup tab first.</p>
      </section>
    );
  }

  const history = electrician
    ? [...data.movements]
        .filter((movement) => movement.from_holder_id === electrician.id || movement.to_holder_id === electrician.id)
        .sort(
          (a, b) =>
            b.movement_date.localeCompare(a.movement_date) || (b.created_at ?? "").localeCompare(a.created_at ?? ""),
        )
    : [];

  const sumByType = (type: MovementType, condition: ProductCondition, direction: "in" | "out") =>
    history
      .filter((movement) => movement.movement_type === type && getMovementCondition(movement) === condition)
      .filter((movement) => (direction === "in" ? movement.to_holder_id === electrician?.id : movement.from_holder_id === electrician?.id))
      .reduce((total, movement) => total + movement.quantity, 0);

  const totalReturned = sumByType("return", "good", "out");
  const totalOnHand = electrician
    ? activeProducts.reduce((total, product) => total + getBalance(goodBalanceMap, electrician.id, product.id), 0)
    : 0;
  const totalFaulty = electrician
    ? activeProducts.reduce((total, product) => total + getBalance(faultyBalanceMap, electrician.id, product.id), 0)
    : 0;
  const electricianPending = electrician
    ? pendingPickups.filter((batch) => batch.holderId === electrician.id)
    : [];
  // Products this electrician has installed more of than they were issued.
  // Nearly always a substitution: a different product was physically fitted.
  const shortfalls = electrician
    ? activeProducts
        .map((product) => ({ product, balance: getBalance(goodBalanceMap, electrician.id, product.id) }))
        .filter((row) => row.balance < 0)
    : [];
  // In-transit units for this electrician, split by product, so each product
  // tile can show what is still on its way.
  const pendingByProduct = new Map<string, number>();
  if (electrician) {
    data.movements
      .filter((movement) => movement.to_holder_id === electrician.id && isPendingMovement(movement))
      .forEach((movement) => {
        pendingByProduct.set(movement.product_id, (pendingByProduct.get(movement.product_id) ?? 0) + movement.quantity);
      });
  }
  // Stock released to this electrician that has not been collected yet.
  const totalPending = electrician
    ? data.movements
        .filter((movement) => movement.to_holder_id === electrician.id && isPendingMovement(movement))
        .reduce((total, movement) => total + movement.quantity, 0)
    : 0;
  const lastActivityFor = (holderId: string) =>
    data.movements
      .filter((movement) => movement.from_holder_id === holderId || movement.to_holder_id === holderId)
      .reduce((latest, movement) => (movement.movement_date > latest ? movement.movement_date : latest), "");

  // Whole-week entry: recent Sundays, any week that already has installs, and the current pick.
  const weekEndingOptions = (() => {
    const weeks = new Set(recentWeekEndings(12));
    history
      .filter((movement) => movement.movement_type === "install")
      .forEach((movement) => weeks.add(weekEndingSunday(movement.movement_date)));
    weeks.add(weekEndingSunday(installDate));
    return Array.from(weeks).sort((a, b) => b.localeCompare(a));
  })();

  function chooseInstallMode(mode: "day" | "week") {
    setInstallMode(mode);
    setInstallDate(mode === "week" ? weekEndingSunday(installDate) : today());
  }

  // Stock received by this electrician, day by day (opening balance + issues).
  const givenRows = history
    .filter((movement) => movement.to_holder_id === electrician?.id && getMovementCondition(movement) === "good")
    .slice()
    .reverse();

  // Installations grouped by the week they fall in.
  const installByWeek = (() => {
    const groups = new Map<string, Map<string, number>>();
    history
      .filter((movement) => movement.from_holder_id === electrician?.id && movement.movement_type === "install")
      .forEach((movement) => {
        const week = weekEndingSunday(movement.movement_date);
        const byProduct = groups.get(week) ?? new Map<string, number>();
        byProduct.set(movement.product_id, (byProduct.get(movement.product_id) ?? 0) + movement.quantity);
        groups.set(week, byProduct);
      });
    return Array.from(groups.entries()).sort((a, b) => b[0].localeCompare(a[0]));
  })();

  // All-time installed totals per product, for the "overall" view.
  const installTotals = new Map<string, number>();
  installByWeek.forEach(([, byProduct]) =>
    byProduct.forEach((qty, pid) => installTotals.set(pid, (installTotals.get(pid) ?? 0) + qty)),
  );
  const installGrandTotal = Array.from(installTotals.values()).reduce((sum, qty) => sum + qty, 0);
  const selectedInstallWeek = installByWeek.find(([week]) => week === installWeek);
  const weekTotal = selectedInstallWeek
    ? Array.from(selectedInstallWeek[1].values()).reduce((sum, qty) => sum + qty, 0)
    : 0;

  const losses = history.filter((movement) => movement.is_loss && movement.from_holder_id === electrician?.id);
  const lostTotal = losses.reduce((total, movement) => total + movement.quantity, 0);
  const chargedTotal = losses
    .filter((movement) => movement.charged)
    .reduce((total, movement) => total + (movement.charge_amount ?? 0), 0);

  return (
    <section className="elec2">
      <div className="elec2-grid">
        <aside className="panel el-roster">
          <div className="el-roster-head">
            <div className="el-roster-top">
              <div>
                <h2>Electricians</h2>
                <p>{showAll ? `${technicians.length} on the team` : `${withStock.length} with stock · ${technicians.length} total`}</p>
              </div>
              <button className="secondary-button sm" type="button" onClick={() => setShowAll(!showAll)}>
                {showAll ? "Only with stock" : "Show all"}
              </button>
            </div>
            <label className="el-search">
              <Search size={16} />
              <input
                value={rosterTerm}
                onChange={(event) => setRosterTerm(event.target.value)}
                placeholder="Search electricians"
              />
            </label>
          </div>
          <div className="el-roster-list">
            {(() => {
              const needle = rosterTerm.trim().toLowerCase();
              const rows = visibleTechnicians
                .filter((holder) => !needle || holder.name.toLowerCase().includes(needle))
                .map((holder) => ({
                  holder,
                  onHand: activeProducts.reduce(
                    (total, product) => total + getBalance(goodBalanceMap, holder.id, product.id),
                    0,
                  ),
                  faulty: activeProducts.reduce(
                    (total, product) => total + getBalance(faultyBalanceMap, holder.id, product.id),
                    0,
                  ),
                }));
              const withHand = rows.filter((row) => row.onHand > 0);
              const withoutHand = rows.filter((row) => row.onHand <= 0);
              const renderRow = ({ holder, onHand, faulty }: { holder: Holder; onHand: number; faulty: number }) => {
                const last = lastActivityFor(holder.id);
                return (
                  <button
                    className={`el-rrow${selectedElectricianId === holder.id ? " active" : ""}${onHand > 0 ? "" : " zero"}`}
                    type="button"
                    onClick={() => setSelectedElectricianId(holder.id)}
                    key={holder.id}
                  >
                    <span className="el-av">{initialsOf(holder.name)}</span>
                    <span className="el-who">
                      <span className="el-nm">
                        <span className="el-dot" />
                        {holder.name}
                      </span>
                      <span className="el-sub">{last ? `Updated ${formatDate(last)}` : "No movements yet"}</span>
                    </span>
                    <span className="el-chip">
                      {onHand.toLocaleString()}
                      {faulty > 0 ? <b className="el-faulty">({faulty.toLocaleString()}F)</b> : null}
                    </span>
                  </button>
                );
              };
              return (
                <>
                  {withHand.map(renderRow)}
                  {withoutHand.length ? <div className="el-rgroup">No stock on hand</div> : null}
                  {withoutHand.map(renderRow)}
                  {rows.length === 0 ? (
                    <p className="muted" style={{ padding: "8px 4px" }}>
                      {needle ? "No electricians match your search." : "No electricians are holding stock. Use “Show all” to pick one."}
                    </p>
                  ) : null}
                </>
              );
            })()}
          </div>
        </aside>

        <div className="el-detail">
          {electrician ? (
            <>
              <section className="panel el-card">
                <div className="el-dhead">
                  <span className="el-bigav">{initialsOf(electrician.name)}</span>
                  <div className="el-dwho">
                    <h2>{electrician.name}</h2>
                    <div className="el-tags">
                      <span className="el-tagchip">Electrician</span>
                      {electrician.phone ? (
                        <span className="el-tagchip">
                          <Phone size={13} />
                          {electrician.phone}
                        </span>
                      ) : null}
                      {electrician.email ? (
                        <span className="el-tagchip">
                          <Mail size={13} />
                          {electrician.email}
                        </span>
                      ) : null}
                      {totalReturned > 0 ? (
                        <span className="el-tagchip">Returned {totalReturned.toLocaleString()}</span>
                      ) : null}
                    </div>
                  </div>
                  <div className="el-dactions">
                    <button className="secondary-button sm" type="button" onClick={() => onViewHistory(electrician.id)}>
                      <ClipboardList size={16} />
                      Movement history
                    </button>
                    <button className="secondary-button sm" type="button" onClick={onEmailReport}>
                      <Send size={16} />
                      Email report
                    </button>
                    <button className="secondary-button sm" type="button" onClick={onDownloadReport}>
                      <Download size={16} />
                      PDF
                    </button>
                  </div>
                </div>

                <div className="el-statstrip">
                  <div className="el-stat hero">
                    <span>On hand (good)</span>
                    <strong>
                      {totalOnHand.toLocaleString()}
                      {totalFaulty > 0 ? <b className="el-faulty">({totalFaulty.toLocaleString()}F)</b> : null}
                    </strong>
                  </div>
                  {activeProducts.map((product) => {
                    const inTransit = pendingByProduct.get(product.id) ?? 0;
                    const productFaulty = getBalance(faultyBalanceMap, electrician.id, product.id);
                    return (
                      <div className="el-stat" key={product.id}>
                        <span>{product.sku ?? product.name}</span>
                        <strong>
                          {getBalance(goodBalanceMap, electrician.id, product.id).toLocaleString()}
                          {productFaulty > 0 ? <b className="el-faulty">({productFaulty.toLocaleString()}F)</b> : null}
                        </strong>
                        {inTransit > 0 ? (
                          <em className="el-stat-transit">+{inTransit.toLocaleString()} in transit</em>
                        ) : null}
                      </div>
                    );
                  })}
                  <div className="el-stat">
                    <span>Faulty held</span>
                    <strong className="soft">{totalFaulty.toLocaleString()}</strong>
                  </div>
                  {totalPending > 0 ? (
                    <div className="el-stat">
                      <span>In transit</span>
                      <strong className="pending-figure">{totalPending.toLocaleString()}</strong>
                    </div>
                  ) : null}
                </div>

                <div className="el-tabbar" role="tablist">
                  {([
                    ["overview", "Overview"],
                    ["give", "Give stock"],
                    ["install", "Install"],
                    ["installed", "Installed"],
                    ["request", "Request stock"],
                    ["transfer", "Transfer"],
                    ["loss", "Loss"],
                    ["history", "History"],
                  ] as const).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      role="tab"
                      aria-selected={tab === key}
                      className={`el-tab${tab === key ? " active" : ""}`}
                      onClick={() => setTab(key)}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {/* Stock already released to this electrician. One quiet box
                    holds every outstanding slip, so several at once stay
                    readable and can be confirmed without leaving the page. */}
                {electricianPending.length ? (
                  <div className="transit-box">
                    <div className="transit-head">
                      <Truck size={16} />
                      <h3>In transit</h3>
                      <span className="transit-count">
                        {totalPending.toLocaleString()} units · {electricianPending.length} slip
                        {electricianPending.length === 1 ? "" : "s"}
                      </span>
                    </div>
                    {electricianPending.map((batch) => (
                      <div className="transit-item" key={batch.key}>
                        <div className="transit-info">
                          <div className="transit-line">
                            <span
                              className={`transit-mode${batch.mode === "Delivery" ? " delivery" : ""}`}
                            >
                              {batch.mode}
                            </span>
                            <span className="transit-when">
                              {batch.mode === "Delivery" ? "Sent" : "Released"} {formatDate(batch.date)}
                              {batch.fromName ? ` · ${batch.fromName}` : ""}
                            </span>
                          </div>
                          <div className="transit-lines">
                            {batch.lines.map((line) => (
                              <span className="transit-qty" key={line.sku}>
                                <strong>{line.qty.toLocaleString()}</strong>
                                {line.sku}
                              </span>
                            ))}
                          </div>
                        </div>
                        <div className="transit-actions">
                          <button
                            className="primary-button sm"
                            type="button"
                            disabled={submitting}
                            onClick={() => onConfirmPickup(batch)}
                          >
                            <CheckCircle2 size={16} />
                            {electrician.name.split(" ")[0]} has it
                          </button>
                          <button
                            className="ghost-button sm"
                            type="button"
                            disabled={submitting}
                            onClick={() => onCancelPickup(batch)}
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : null}

                {/* A different product often gets fitted than the one
                    recorded, which leaves one product short and another over.
                    Swapping the units across keeps the total honest and lets
                    the install be recorded. */}
                <div className="swap-box">
                  <div className="swap-head">
                    <RefreshCw size={16} />
                    <h3>Product swap</h3>
                    <span className="swap-note">
                      Fitted a different product than the one recorded? Move the units across.
                    </span>
                    <button className="ghost-button sm" type="button" onClick={() => setSwapOpen(!swapOpen)}>
                      {swapOpen ? "Close" : "Swap stock"}
                    </button>
                  </div>

                  {shortfalls.length ? (
                    <div className="swap-alert">
                      <AlertTriangle size={15} />
                      {shortfalls
                        .map(
                          (row) =>
                            `${row.product.sku ?? row.product.name} is ${Math.abs(row.balance).toLocaleString()} below zero`,
                        )
                        .join(" · ")}
                    </div>
                  ) : null}

                  {swapOpen ? (
                    <div className="swap-form">
                      <label>
                        Units
                        <input
                          type="number"
                          min="1"
                          step="1"
                          value={swapQty}
                          onChange={(event) => setSwapQty(event.target.value)}
                        />
                      </label>
                      <label>
                        Take from
                        <select value={swapFromId} onChange={(event) => setSwapFromId(event.target.value)}>
                          <option value="">Choose a product</option>
                          {activeProducts.map((product) => (
                            <option key={product.id} value={product.id}>
                              {product.sku ?? product.name} (
                              {getBalance(goodBalanceMap, electrician.id, product.id).toLocaleString()} on hand)
                            </option>
                          ))}
                        </select>
                      </label>
                      <ArrowRight size={16} className="swap-arrow" />
                      <label>
                        Add to
                        <select value={swapToId} onChange={(event) => setSwapToId(event.target.value)}>
                          <option value="">Choose a product</option>
                          {activeProducts
                            .filter((product) => product.id !== swapFromId)
                            .map((product) => (
                              <option key={product.id} value={product.id}>
                                {product.sku ?? product.name}
                              </option>
                            ))}
                        </select>
                      </label>
                      <button
                        className="primary-button sm"
                        type="button"
                        disabled={
                          submitting || !swapFromId || !swapToId || !Number.isInteger(Number(swapQty)) || Number(swapQty) <= 0
                        }
                        onClick={() => {
                          onSwapProduct(electrician.id, swapFromId, swapToId, Number(swapQty));
                          setSwapQty("1");
                        }}
                      >
                        <RefreshCw size={16} />
                        Swap
                      </button>
                    </div>
                  ) : null}
                </div>

                <div className="el-tabbody">
                  {tab === "overview" ? (
                    <>
                      <p className="el-intro">Current stock held by {electrician.name}. Pick an action tab above to move stock.</p>
                      <div className="responsive-table">
                        <table>
                          <thead>
                            <tr>
                              <th>Product</th>
                              <th>On hand (good)</th>
                              {totalPending > 0 ? <th>In transit</th> : null}
                              <th>Faulty held</th>
                            </tr>
                          </thead>
                          <tbody>
                            {activeProducts.map((product) => (
                              <tr key={product.id}>
                                <td>
                                  <strong>{product.name}</strong>
                                  <span>{product.sku}</span>
                                </td>
                                <td>{getBalance(goodBalanceMap, electrician.id, product.id).toLocaleString()}</td>
                                {totalPending > 0 ? (
                                  <td className={(pendingByProduct.get(product.id) ?? 0) > 0 ? "transit-figure" : ""}>
                                    {(pendingByProduct.get(product.id) ?? 0).toLocaleString()}
                                  </td>
                                ) : null}
                                <td>{getBalance(faultyBalanceMap, electrician.id, product.id).toLocaleString()}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </>
                  ) : null}

                  {tab === "give" ? (
                    <>
                      <p className="el-intro">Send several products to {electrician.name} in one go.</p>
                      <form className="stack-form" onSubmit={onGiveStock}>
                        <div className="form-row">
                          <label>
                            Date
                            <input type="date" value={giveDate} onChange={(event) => setGiveDate(event.target.value)} required />
                          </label>
                          <label>
                            From warehouse
                            <select value={giveWarehouseId} onChange={(event) => setGiveWarehouseId(event.target.value)} required>
                              {warehouses.map((holder) => (
                                <option value={holder.id} key={holder.id}>
                                  {holder.name}
                                </option>
                              ))}
                            </select>
                          </label>
                        </div>
                        <div className="qty-list">
                          {activeProducts.map((product) => (
                            <div className="qty-row" key={product.id}>
                              <div className="qty-name">
                                <strong>{product.name}</strong>
                                <span>{getBalance(goodBalanceMap, giveWarehouseId, product.id).toLocaleString()} in warehouse</span>
                              </div>
                              <input
                                type="number"
                                min="0"
                                step="1"
                                placeholder="0"
                                value={giveQty[product.id] ?? ""}
                                onChange={(event) => setGiveQty({ ...giveQty, [product.id]: event.target.value })}
                              />
                            </div>
                          ))}
                        </div>
                        <label>
                          Reference
                          <input
                            value={giveReference}
                            onChange={(event) => setGiveReference(event.target.value)}
                            placeholder="Pickup slip"
                          />
                        </label>
                        <div className="el-formfoot">
                          <button className="primary-button" type="submit" disabled={submitting || !warehouses.length}>
                            <Truck size={18} />
                            Give stock
                          </button>
                        </div>
                      </form>
                    </>
                  ) : null}

                  {tab === "transfer" ? (
                    <>
                      <p className="el-intro">
                        Hand stock straight from {electrician.name} to another electrician, without sending it back to
                        the warehouse first.
                      </p>
                      <form className="stack-form" onSubmit={onTransferStock}>
                        <div className="form-row">
                          <label>
                            Date
                            <input
                              type="date"
                              value={transferDate}
                              onChange={(event) => setTransferDate(event.target.value)}
                              required
                            />
                          </label>
                          <label>
                            Transfer to
                            <select
                              value={transferToId}
                              onChange={(event) => setTransferToId(event.target.value)}
                              required
                            >
                              <option value="">Choose an electrician</option>
                              {technicians
                                .filter((holder) => holder.id !== electrician.id)
                                .map((holder) => (
                                  <option value={holder.id} key={holder.id}>
                                    {holder.name}
                                  </option>
                                ))}
                            </select>
                          </label>
                        </div>
                        <div className="qty-list">
                          {activeProducts.map((product) => (
                            <div className="qty-row" key={product.id}>
                              <div className="qty-name">
                                <strong>{product.name}</strong>
                                <span>
                                  {getBalance(goodBalanceMap, electrician.id, product.id).toLocaleString()} on hand
                                </span>
                              </div>
                              <input
                                type="number"
                                min="0"
                                step="1"
                                placeholder="0"
                                value={transferQty[product.id] ?? ""}
                                onChange={(event) =>
                                  setTransferQty({ ...transferQty, [product.id]: event.target.value })
                                }
                              />
                            </div>
                          ))}
                        </div>
                        <div className="form-row">
                          <label>
                            Reference
                            <input
                              value={transferReference}
                              onChange={(event) => setTransferReference(event.target.value)}
                              placeholder="e.g. Handed over on site"
                            />
                          </label>
                          <label>
                            Tracking
                            <input
                              value={transferTracking}
                              onChange={(event) => setTransferTracking(event.target.value)}
                              placeholder="Consignment number or link"
                            />
                          </label>
                        </div>
                        <div className="el-formfoot">
                          <button
                            className="secondary-button"
                            type="button"
                            onClick={onDownloadTransferDocket}
                            disabled={submitting}
                          >
                            <Download size={18} />
                            Download PDF
                          </button>
                          <button
                            className="primary-button"
                            type="submit"
                            disabled={submitting || technicians.length < 2}
                          >
                            <ArrowRight size={18} />
                            Transfer stock
                          </button>
                        </div>
                      </form>
                    </>
                  ) : null}

                  {tab === "install" ? (
                    <>
                      <p className="el-intro">Enter how many {electrician.name} installed. This removes them from their stock.</p>
                      <form className="stack-form" onSubmit={onRecordInstall}>
                        <div className="mode-toggle" role="group" aria-label="Install entry">
                          <button
                            type="button"
                            className={installMode === "day" ? "active" : ""}
                            onClick={() => chooseInstallMode("day")}
                          >
                            Single day
                          </button>
                          <button
                            type="button"
                            className={installMode === "week" ? "active" : ""}
                            onClick={() => chooseInstallMode("week")}
                          >
                            Whole week
                          </button>
                        </div>
                        {installMode === "day" ? (
                          <label>
                            Install date
                            <input
                              type="date"
                              value={installDate}
                              max={today()}
                              onChange={(event) => setInstallDate(event.target.value)}
                              required
                            />
                          </label>
                        ) : (
                          <label>
                            Week ending (Sunday)
                            <select value={installDate} onChange={(event) => setInstallDate(event.target.value)} required>
                              {weekEndingOptions.map((week) => (
                                <option value={week} key={week}>
                                  {formatWeekEnding(week)}
                                </option>
                              ))}
                            </select>
                            <small className="field-hint">One total for the whole week, recorded against that Sunday.</small>
                          </label>
                        )}
                        <div className="qty-list">
                          {activeProducts.map((product) => (
                            <div className="qty-row" key={product.id}>
                              <div className="qty-name">
                                <strong>{product.name}</strong>
                                <span>{getBalance(goodBalanceMap, electrician.id, product.id).toLocaleString()} on hand</span>
                              </div>
                              <input
                                type="number"
                                min="0"
                                step="1"
                                placeholder="0"
                                value={installQty[product.id] ?? ""}
                                onChange={(event) => setInstallQty({ ...installQty, [product.id]: event.target.value })}
                              />
                            </div>
                          ))}
                        </div>
                        <label>
                          Reference / job
                          <input
                            value={installReference}
                            onChange={(event) => setInstallReference(event.target.value)}
                            placeholder="Job number"
                          />
                        </label>
                        <div className="el-formfoot">
                          <button className="primary-button" type="submit" disabled={submitting}>
                            <PackageCheck size={18} />
                            Record installation
                          </button>
                        </div>
                      </form>
                    </>
                  ) : null}

                  {tab === "installed" ? (
                    <>
                      <p className="el-intro">
                        What {electrician.name} has installed. Pick a week ending (Sunday) or view all time.
                      </p>
                      <label className="el-inline-select">
                        Week
                        <select value={installWeek} onChange={(event) => setInstallWeek(event.target.value)}>
                          <option value="all">All time (overall)</option>
                          {installByWeek.map(([week]) => (
                            <option value={week} key={week}>
                              {formatWeekEnding(week)}
                            </option>
                          ))}
                        </select>
                      </label>

                      {installByWeek.length === 0 ? (
                        <p className="muted" style={{ marginTop: 16 }}>
                          No installations recorded yet for {electrician.name}.
                        </p>
                      ) : installWeek === "all" ? (
                        <>
                          <p className="list-label">
                            Overall &middot; {installGrandTotal.toLocaleString()} installed
                          </p>
                          <div className="responsive-table">
                            <table>
                              <thead>
                                <tr>
                                  <th>Product</th>
                                  <th>Installed</th>
                                </tr>
                              </thead>
                              <tbody>
                                {activeProducts
                                  .filter((product) => (installTotals.get(product.id) ?? 0) > 0)
                                  .map((product) => (
                                    <tr key={product.id}>
                                      <td>
                                        <strong>{product.name}</strong>
                                        <span>{product.sku}</span>
                                      </td>
                                      <td>{(installTotals.get(product.id) ?? 0).toLocaleString()}</td>
                                    </tr>
                                  ))}
                              </tbody>
                            </table>
                          </div>
                          <p className="list-label">By week ending</p>
                          <div className="responsive-table">
                            <table>
                              <thead>
                                <tr>
                                  <th>Week ending</th>
                                  <th>Product</th>
                                  <th>Installed</th>
                                </tr>
                              </thead>
                              <tbody>
                                {installByWeek.flatMap(([week, byProduct]) =>
                                  activeProducts
                                    .filter((product) => (byProduct.get(product.id) ?? 0) > 0)
                                    .map((product, index) => (
                                      <tr key={`${week}:${product.id}`}>
                                        <td>{index === 0 ? formatWeekEnding(week) : ""}</td>
                                        <td>{product.name}</td>
                                        <td>{(byProduct.get(product.id) ?? 0).toLocaleString()}</td>
                                      </tr>
                                    )),
                                )}
                              </tbody>
                            </table>
                          </div>
                        </>
                      ) : (
                        <>
                          <p className="list-label">
                            {formatWeekEnding(installWeek)} &middot; {weekTotal.toLocaleString()} installed
                          </p>
                          <div className="responsive-table">
                            <table>
                              <thead>
                                <tr>
                                  <th>Product</th>
                                  <th>Installed</th>
                                </tr>
                              </thead>
                              <tbody>
                                {selectedInstallWeek
                                  ? activeProducts
                                      .filter((product) => (selectedInstallWeek[1].get(product.id) ?? 0) > 0)
                                      .map((product) => (
                                        <tr key={product.id}>
                                          <td>
                                            <strong>{product.name}</strong>
                                            <span>{product.sku}</span>
                                          </td>
                                          <td>{(selectedInstallWeek[1].get(product.id) ?? 0).toLocaleString()}</td>
                                        </tr>
                                      ))
                                  : (
                                      <tr>
                                        <td colSpan={2} className="muted">
                                          Nothing installed in this week.
                                        </td>
                                      </tr>
                                    )}
                              </tbody>
                            </table>
                          </div>
                        </>
                      )}
                    </>
                  ) : null}

                  {tab === "request" ? (
                    <>
                      {(() => {
                        const freightWarehouse =
                          warehouses.find((holder) => holder.name.toLowerCase().includes("specific freight")) ?? warehouses[0];
                        const chosenWarehouse = warehouses.find((holder) => holder.id === pickupWarehouseId) ?? freightWarehouse;
                        const isFreight = !chosenWarehouse || chosenWarehouse.id === freightWarehouse?.id;
                        const manual = pickupManual || !isFreight;
                        return (
                          <>
                      <p className="el-intro">
                        {manual
                          ? `Records a request from ${chosenWarehouse?.name ?? "the warehouse"} without sending any email. The stock leaves that warehouse now and shows as in transit until ${electrician.name} has it.`
                          : pickupMode === "Delivery"
                            ? "Asks Specific Freight (Damien Doyle) to pack the stock and send dimensions so you can post it out"
                            : "Emails a Stock Release Request to Specific Freight (Damien Doyle) to arrange pickup"}
                        {manual
                          ? ""
                          : `, CC ${pickupConfig.freight.cc.join(", ")}${
                              electrician.email ? ` and ${electrician.name}` : " — add this electrician's email in Setup to CC them"
                            }.`}
                      </p>
                      <div className="stack-form">
                        <label>
                          Request from
                          <select
                            value={chosenWarehouse?.id ?? ""}
                            onChange={(event) => setPickupWarehouseId(event.target.value)}
                          >
                            {warehouses.map((holder) => (
                              <option value={holder.id} key={holder.id}>
                                {holder.name}
                                {holder.id === freightWarehouse?.id ? " (default)" : ""}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="check-row">
                          <input
                            type="checkbox"
                            checked={manual}
                            disabled={!isFreight}
                            onChange={(event) => setPickupManual(event.target.checked)}
                          />
                          <span>
                            Arranged manually — don't send an email
                            {!isFreight ? " (emails only go to Specific Freight)" : ""}
                          </span>
                        </label>
                        <div className="seg-field">
                          <span className="seg-label">Fulfilment</span>
                          <div className="segmented" role="group" aria-label="Fulfilment method">
                            <button
                              type="button"
                              className={pickupMode === "Pickup" ? "active" : ""}
                              onClick={() => setPickupMode("Pickup")}
                            >
                              Pickup
                            </button>
                            <button
                              type="button"
                              className={pickupMode === "Delivery" ? "active" : ""}
                              onClick={() => setPickupMode("Delivery")}
                            >
                              Delivery
                            </button>
                          </div>
                        </div>
                        <label>
                          Requested release date
                          <input
                            type="date"
                            value={pickupReleaseDate}
                            onChange={(event) => setPickupReleaseDate(event.target.value)}
                            required
                          />
                        </label>
                        <div className="qty-list">
                          {activeProducts.map((product) => {
                            const size = product.sku ? pickupConfig.cartonSizeBySku[product.sku] : undefined;
                            const qty = Number(pickupQty[product.id]);
                            const cartons = Number.isInteger(qty) && qty > 0 ? cartonsForSku(product.sku, qty) : "";
                            return (
                              <div className="qty-row" key={product.id}>
                                <div className="qty-name">
                                  <strong>{product.name}</strong>
                                  <span>
                                    {size ? `${size} per carton` : "carton size not set"}
                                    {cartons ? ` · ${cartons} carton${cartons === "1" ? "" : "s"}` : ""}
                                  </span>
                                </div>
                                <input
                                  type="number"
                                  min="0"
                                  step="1"
                                  placeholder="0"
                                  value={pickupQty[product.id] ?? ""}
                                  onChange={(event) => setPickupQty({ ...pickupQty, [product.id]: event.target.value })}
                                />
                              </div>
                            );
                          })}
                        </div>
                        <label>
                          Notes
                          <textarea
                            value={pickupNotes}
                            onChange={(event) => setPickupNotes(event.target.value)}
                            rows={2}
                            placeholder="e.g. Pickup scheduled for Monday"
                          />
                        </label>
                        <div className="form-actions">
                          <button className="secondary-button" type="button" onClick={onDownloadPickupSlip} disabled={sendingSlip}>
                            <Download size={18} />
                            Download PDF
                          </button>
                          <button
                            className="primary-button"
                            type="button"
                            onClick={manual ? onRecordManualRequest : onSendPickupSlip}
                            disabled={sendingSlip}
                          >
                            <Truck size={18} />
                            {sendingSlip
                              ? manual
                                ? "Recording…"
                                : "Sending…"
                              : manual
                                ? `Record request from ${chosenWarehouse?.name ?? "warehouse"}`
                                : "Email to Specific Freight"}
                          </button>
                        </div>
                      </div>
                          </>
                        );
                      })()}
                    </>
                  ) : null}

                  {tab === "loss" ? (
                    <>
                      <p className="el-intro">
                        Removes lost stock from {electrician.name} and keeps a record of whether they were charged.
                        {losses.length ? ` ${lostTotal.toLocaleString()} lost so far, $${chargedTotal.toLocaleString()} charged.` : ""}
                      </p>
                      <form className="stack-form" onSubmit={onRecordLoss}>
                        <label>
                          Date
                          <input type="date" value={lossDate} onChange={(event) => setLossDate(event.target.value)} required />
                        </label>
                        <div className="qty-list">
                          {activeProducts.map((product) => (
                            <div className="qty-row" key={product.id}>
                              <div className="qty-name">
                                <strong>{product.name}</strong>
                                <span>{getBalance(goodBalanceMap, electrician.id, product.id).toLocaleString()} on hand</span>
                              </div>
                              <input
                                type="number"
                                min="0"
                                step="1"
                                placeholder="0"
                                value={lossQty[product.id] ?? ""}
                                onChange={(event) => setLossQty({ ...lossQty, [product.id]: event.target.value })}
                              />
                            </div>
                          ))}
                        </div>
                        <div className="form-row">
                          <div className="segmented-control" role="group" aria-label="Charged status">
                            <button className={lossCharged ? "" : "active"} type="button" onClick={() => setLossCharged(false)}>
                              Not charged
                            </button>
                            <button className={lossCharged ? "active" : ""} type="button" onClick={() => setLossCharged(true)}>
                              Charged
                            </button>
                          </div>
                          <label>
                            Amount charged ($)
                            <input
                              type="number"
                              min="0"
                              step="0.01"
                              placeholder="0.00"
                              value={lossAmount}
                              onChange={(event) => setLossAmount(event.target.value)}
                              disabled={!lossCharged}
                            />
                          </label>
                        </div>
                        <label>
                          Notes
                          <textarea
                            value={lossNotes}
                            onChange={(event) => setLossNotes(event.target.value)}
                            rows={2}
                            placeholder="What was lost and how"
                          />
                        </label>
                        <div className="el-formfoot">
                          <button className="primary-button" type="submit" disabled={submitting}>
                            <AlertTriangle size={18} />
                            Record loss
                          </button>
                        </div>
                      </form>

                      {losses.length ? (
                        <>
                          <p className="list-label">Recorded losses</p>
                          <div className="responsive-table">
                            <table>
                              <thead>
                                <tr>
                                  <th>Date</th>
                                  <th>Product</th>
                                  <th>Qty</th>
                                  <th>Charged</th>
                                  <th>Notes</th>
                                  <th></th>
                                </tr>
                              </thead>
                              <tbody>
                                {losses.map((movement) => (
                                  <tr key={movement.id}>
                                    <td>{formatDate(movement.movement_date)}</td>
                                    <td>{productName(movement.product_id)}</td>
                                    <td>{movement.quantity.toLocaleString()}</td>
                                    <td>
                                      <button
                                        type="button"
                                        className={`status-chip ${movement.charged ? "ok" : "attention"} chip-button`}
                                        onClick={() => onToggleLossCharged(movement)}
                                        title="Click to change"
                                      >
                                        {movement.charged
                                          ? `Charged${movement.charge_amount ? ` $${movement.charge_amount.toLocaleString()}` : ""}`
                                          : "Not charged"}
                                      </button>
                                    </td>
                                    <td>{movement.notes ? <LinkifiedText value={movement.notes} /> : null}</td>
                                    <td className="row-action">
                                      <button
                                        className="icon-button danger"
                                        type="button"
                                        title="Delete loss"
                                        aria-label="Delete loss"
                                        disabled={submitting}
                                        onClick={() => onDeleteMovement(movement.id)}
                                      >
                                        <Trash2 size={16} />
                                      </button>
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </>
                      ) : null}
                    </>
                  ) : null}

                  {tab === "history" ? (
                    (() => {
                      // One row per date / type / condition / direction,
                      // with a column per product showing the net units.
                      type HistoryGroup = {
                        key: string;
                        date: string;
                        type: MovementType;
                        condition: ProductCondition;
                        isIn: boolean;
                        ids: string[];
                        items: Movement[];
                        references: string[];
                        byProduct: Map<string, number>;
                      };
                      const groups: HistoryGroup[] = [];
                      const index = new Map<string, HistoryGroup>();
                      history.forEach((movement) => {
                        const isIn = movement.to_holder_id === electrician.id;
                        const condition = getMovementCondition(movement);
                        const reference = [movement.job_number, movement.reference].filter(Boolean).join(" / ");
                        const key = [movement.movement_date, movement.movement_type, condition, isIn ? "in" : "out"].join("|");
                        let group = index.get(key);
                        if (!group) {
                          group = {
                            key,
                            date: movement.movement_date,
                            type: movement.movement_type,
                            condition,
                            isIn,
                            ids: [],
                            items: [],
                            references: [],
                            byProduct: new Map(),
                          };
                          index.set(key, group);
                          groups.push(group);
                        }
                        if (reference && !group.references.includes(reference)) group.references.push(reference);
                        group.ids.push(movement.id);
                        group.items.push(movement);
                        group.byProduct.set(
                          movement.product_id,
                          (group.byProduct.get(movement.product_id) ?? 0) + (isIn ? movement.quantity : -movement.quantity),
                        );
                      });

                      const allIds = groups.flatMap((group) => group.ids);
                      const selectedIds = allIds.filter((id) => historySelected.has(id));
                      const stopSelecting = () => {
                        setHistorySelecting(false);
                        setHistorySelected(new Set());
                      };
                      // Tick or untick a whole row (every entry in it) or a single entry.
                      const toggleIds = (ids: string[]) =>
                        setHistorySelected((current) => {
                          const next = new Set(current);
                          const everySelected = ids.every((id) => next.has(id));
                          ids.forEach((id) => (everySelected ? next.delete(id) : next.add(id)));
                          return next;
                        });
                      const toggleExpanded = (key: string) =>
                        setHistoryExpanded((current) => {
                          const next = new Set(current);
                          if (next.has(key)) next.delete(key);
                          else next.add(key);
                          return next;
                        });
                      const allSelected = allIds.length > 0 && allIds.every((id) => historySelected.has(id));

                      // Club the day rows into week-ending-Sunday boxes, newest first.
                      type HistoryWeek = { key: string; groups: HistoryGroup[]; ids: string[]; net: Map<string, number> };
                      const weekMap = new Map<string, HistoryWeek>();
                      groups.forEach((group) => {
                        const key = weekEndingSunday(group.date);
                        const week = weekMap.get(key) ?? { key, groups: [], ids: [], net: new Map<string, number>() };
                        week.groups.push(group);
                        week.ids.push(...group.ids);
                        group.byProduct.forEach((value, productId) =>
                          week.net.set(productId, (week.net.get(productId) ?? 0) + value),
                        );
                        weekMap.set(key, week);
                      });
                      const weeks = Array.from(weekMap.values()).sort((x, y) => y.key.localeCompare(x.key));

                      return (
                        <div className="mh-card">
                          <div className="mh-head">
                            <div className="mh-tools">
                              {historySelecting ? (
                                <>
                                  <button
                                    className="secondary-button sm"
                                    type="button"
                                    onClick={() =>
                                      setHistorySelected(allSelected ? new Set() : new Set(allIds))
                                    }
                                  >
                                    {allSelected ? "Clear all" : "Select all"}
                                  </button>
                                  <button className="secondary-button sm" type="button" onClick={stopSelecting}>
                                    Cancel
                                  </button>
                                  <button
                                    className="danger-button sm"
                                    type="button"
                                    disabled={!selectedIds.length || submitting}
                                    onClick={async () => {
                                      await onDeleteMovements(selectedIds);
                                      stopSelecting();
                                    }}
                                  >
                                    <Trash2 size={15} />
                                    Delete selected ({selectedIds.length})
                                  </button>
                                </>
                              ) : (
                                <>
                                  <button
                                    className="secondary-button sm"
                                    type="button"
                                    disabled={!groups.length}
                                    onClick={() => setHistorySelecting(true)}
                                  >
                                    <Trash2 size={15} />
                                    Delete
                                  </button>
                                </>
                              )}
                            </div>
                            <div>
                              <h3>Stock Movement History</h3>
                              <p>
                                {electrician.name} · {history.length.toLocaleString()} movements
                              </p>
                            </div>
                            {!historySelecting ? <span className="mh-chip mh-right">Newest first</span> : null}
                          </div>

                          <div className="mh-weeks">
                          {weeks.map((week) => {
                            const weekPicked = week.ids.filter((id) => historySelected.has(id)).length;
                            const weekFully = weekPicked === week.ids.length;
                            return (
                              <div className="mh-week" key={week.key}>
                                <div className="mh-week-head">
                                  {historySelecting ? (
                                    <input
                                      type="checkbox"
                                      checked={weekFully}
                                      ref={(element) => {
                                        if (element) element.indeterminate = weekPicked > 0 && !weekFully;
                                      }}
                                      onChange={() => toggleIds(week.ids)}
                                      aria-label="Select the whole week"
                                    />
                                  ) : null}
                                  <strong>{formatWeekEnding(week.key)}</strong>
                                  <span>
                                    {week.ids.length} movement{week.ids.length === 1 ? "" : "s"}
                                  </span>
                                </div>
                                <div className="responsive-table">
                                  <table className="mh-table">
                                    <thead>
                                      <tr>
                                        {historySelecting ? <th className="mh-check" /> : null}
                                        <th>Date</th>
                                        {activeProducts.map((product) => (
                                          <th className="mh-num" key={product.id}>
                                            {product.sku ?? product.name}
                                          </th>
                                        ))}
                                      </tr>
                                    </thead>
                                    <tbody>
                                {week.groups.map((group) => {
                                  const pickedCount = group.ids.filter((id) => historySelected.has(id)).length;
                                  const fully = pickedCount === group.ids.length;
                                  const multi = group.ids.length > 1;
                                  const expanded = historyExpanded.has(group.key);
                                  return (
                                    <Fragment key={group.key}>
                                      <tr
                                        className={pickedCount > 0 ? "mh-selected" : ""}
                                        onClick={historySelecting ? () => toggleIds(group.ids) : undefined}
                                      >
                                        {historySelecting ? (
                                          <td className="mh-check">
                                            <input
                                              type="checkbox"
                                              checked={fully}
                                              ref={(element) => {
                                                if (element) element.indeterminate = pickedCount > 0 && !fully;
                                              }}
                                              onChange={() => toggleIds(group.ids)}
                                              onClick={(event) => event.stopPropagation()}
                                              aria-label="Select all entries in this row"
                                            />
                                          </td>
                                        ) : null}
                                        <td>
                                          <strong>{formatDate(group.date)}</strong>
                                          <span
                                            className={`mh-type ${group.isIn ? "in" : "out"}`}
                                            title={group.references.join(", ")}
                                          >
                                            {movementLabels[group.type]}
                                            {group.condition === "faulty" ? " · Faulty" : ""}
                                            {group.references.length > 0 ? (
                                              <>
                                                {" · "}
                                                <LinkifiedCompact
                                                  value={
                                                    group.references.length <= 2
                                                      ? group.references.join(", ")
                                                      : `${group.references.slice(0, 2).join(", ")} +${group.references.length - 2} more`
                                                  }
                                                />
                                              </>
                                            ) : null}
                                          </span>
                                          {multi ? (
                                            <button
                                              type="button"
                                              className="mh-expand"
                                              onClick={(event) => {
                                                event.stopPropagation();
                                                toggleExpanded(group.key);
                                              }}
                                            >
                                              {expanded ? "Hide" : "Show"} {group.ids.length} entries
                                            </button>
                                          ) : null}
                                        </td>
                                        {activeProducts.map((product) => {
                                          const value = group.byProduct.get(product.id);
                                          return (
                                            <td
                                              className={`mh-num ${value === undefined ? "none" : value > 0 ? "in" : "out"}`}
                                              key={product.id}
                                            >
                                              {value === undefined ? "—" : `${value > 0 ? "+" : ""}${value.toLocaleString()}`}
                                            </td>
                                          );
                                        })}
                                      </tr>
                                      {multi && expanded
                                        ? group.items.map((movement) => {
                                            const picked = historySelected.has(movement.id);
                                            const reference = [movement.job_number, movement.reference].filter(Boolean).join(" / ");
                                            return (
                                              <tr
                                                key={movement.id}
                                                className={`mh-child${picked ? " mh-selected" : ""}`}
                                                onClick={historySelecting ? () => toggleIds([movement.id]) : undefined}
                                              >
                                                {historySelecting ? (
                                                  <td className="mh-check">
                                                    <input
                                                      type="checkbox"
                                                      checked={picked}
                                                      onChange={() => toggleIds([movement.id])}
                                                      onClick={(event) => event.stopPropagation()}
                                                      aria-label="Select this entry"
                                                    />
                                                  </td>
                                                ) : null}
                                                <td>
                                                  <span className={`mh-type ${group.isIn ? "in" : "out"}`}>
                                                    {reference ? <LinkifiedCompact value={reference} /> : movementLabels[group.type]}
                                                  </span>
                                                </td>
                                                {activeProducts.map((product) => (
                                                  <td
                                                    className={`mh-num ${product.id === movement.product_id ? (group.isIn ? "in" : "out") : "none"}`}
                                                    key={product.id}
                                                  >
                                                    {product.id === movement.product_id
                                                      ? `${group.isIn ? "+" : "-"}${movement.quantity.toLocaleString()}`
                                                      : "—"}
                                                  </td>
                                                ))}
                                              </tr>
                                            );
                                          })
                                        : null}
                                    </Fragment>
                                  );
                                })}
                                    </tbody>
                                    <tfoot>
                                      <tr>
                                        {historySelecting ? <td className="mh-check" /> : null}
                                        <td>Week net</td>
                                        {activeProducts.map((product) => {
                                          const value = week.net.get(product.id);
                                          return (
                                            <td
                                              className={`mh-num ${value === undefined || value === 0 ? "none" : value > 0 ? "in" : "out"}`}
                                              key={product.id}
                                            >
                                              {value === undefined ? "—" : `${value > 0 ? "+" : ""}${value.toLocaleString()}`}
                                            </td>
                                          );
                                        })}
                                      </tr>
                                    </tfoot>
                                  </table>
                                </div>
                              </div>
                            );
                          })}
                          </div>
                          {groups.length === 0 ? <p className="muted">No movements yet for this electrician.</p> : null}
                          <p className="mh-legend">
                            <span className="in">Blue = stock received</span>
                            <span className="out">Red = stock used</span>
                          </p>
                        </div>
                      );
                    })()
                  ) : null}
                </div>
              </section>

              <section className="print-only print-report">
                <header className="print-head">
                  <h1>Stock Report — {electrician.name}</h1>
                  <p>Generated {formatDate(today())}</p>
                </header>

                <h2>Stock Received</h2>
                <table>
                  <thead>
                    <tr>
                      <th>Date</th>
                      <th>Type</th>
                      <th>Product</th>
                      <th>From</th>
                      <th>Qty</th>
                    </tr>
                  </thead>
                  <tbody>
                    {givenRows.map((movement) => (
                      <tr key={movement.id}>
                        <td>{formatDate(movement.movement_date)}</td>
                        <td>{movementLabels[movement.movement_type]}</td>
                        <td>{productName(movement.product_id)}</td>
                        <td>{warehouseName(movement.from_holder_id) || "—"}</td>
                        <td>{movement.quantity.toLocaleString()}</td>
                      </tr>
                    ))}
                    {givenRows.length === 0 ? (
                      <tr>
                        <td colSpan={5}>No stock received yet.</td>
                      </tr>
                    ) : null}
                  </tbody>
                </table>

                <h2>Installations By Week</h2>
                <table>
                  <thead>
                    <tr>
                      <th>Week ending</th>
                      <th>Product</th>
                      <th>Installed</th>
                    </tr>
                  </thead>
                  <tbody>
                    {installByWeek.flatMap(([week, byProduct]) =>
                      Array.from(byProduct.entries()).map(([pid, qty], index) => (
                        <tr key={`${week}:${pid}`}>
                          <td>{index === 0 ? formatWeekEnding(week) : ""}</td>
                          <td>{productName(pid)}</td>
                          <td>{qty.toLocaleString()}</td>
                        </tr>
                      )),
                    )}
                    {installByWeek.length === 0 ? (
                      <tr>
                        <td colSpan={3}>No installations recorded yet.</td>
                      </tr>
                    ) : null}
                  </tbody>
                </table>

                <h2>Remaining Stock On Hand</h2>
                <table>
                  <thead>
                    <tr>
                      <th>Product</th>
                      <th>On hand (good)</th>
                      <th>Faulty held</th>
                    </tr>
                  </thead>
                  <tbody>
                    {activeProducts.map((product) => (
                      <tr key={product.id}>
                        <td>{product.name}</td>
                        <td>{getBalance(goodBalanceMap, electrician.id, product.id).toLocaleString()}</td>
                        <td>{getBalance(faultyBalanceMap, electrician.id, product.id).toLocaleString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            </>
          ) : (
            <section className="empty-state">
              <HardHat size={36} />
              <h2>Select an electrician</h2>
            </section>
          )}
        </div>
      </div>
    </section>
  );
}

function HolderRow({
  holder,
  submitting,
  onEdit,
  onRemove,
}: {
  holder: Holder;
  submitting: boolean;
  onEdit: (holder: Holder) => void;
  onRemove: (holderId: string) => void;
}) {
  const contact = [holder.phone, holder.email, holder.address].filter(Boolean).join(" · ");
  const icon =
    holder.holder_type === "warehouse" ? <Factory size={17} /> : holder.holder_type === "technician" ? <Users size={17} /> : <Boxes size={17} />;
  return (
    <div className="entity-row" key={holder.id}>
      {icon}
      <div className="entity-info">
        <strong>{holder.name}</strong>
        <span>{contact || (holder.holder_type === "technician" ? "No contact details yet" : titleCase(holder.holder_type))}</span>
      </div>
      <button
        className="icon-button"
        type="button"
        title={`Edit ${holder.name}`}
        aria-label={`Edit ${holder.name}`}
        disabled={submitting}
        onClick={() => onEdit(holder)}
      >
        <Pencil size={16} />
      </button>
      <button
        className="icon-button danger"
        type="button"
        title={`Remove ${holder.name}`}
        aria-label={`Remove ${holder.name}`}
        disabled={submitting}
        onClick={() => onRemove(holder.id)}
      >
        <Trash2 size={16} />
      </button>
    </div>
  );
}

function SetupView({
  activeHolders,
  activeProducts,
  holderName,
  holderType,
  holderPhone,
  holderAddress,
  holderEmail,
  editingHolderId,
  productName,
  productSku,
  submitting,
  onAddHolder,
  onAddProduct,
  onRemoveHolder,
  onRemoveProduct,
  onEditHolder,
  onCancelEdit,
  setHolderName,
  setHolderType,
  setHolderPhone,
  setHolderAddress,
  setHolderEmail,
  setProductName,
  setProductSku,
}: {
  activeHolders: Holder[];
  activeProducts: Product[];
  holderName: string;
  holderType: HolderType;
  holderPhone: string;
  holderAddress: string;
  holderEmail: string;
  editingHolderId: string | null;
  productName: string;
  productSku: string;
  submitting: boolean;
  onAddHolder: (event: FormEvent<HTMLFormElement>) => void;
  onAddProduct: (event: FormEvent<HTMLFormElement>) => void;
  onRemoveHolder: (holderId: string) => void;
  onRemoveProduct: (productId: string) => void;
  onEditHolder: (holder: Holder) => void;
  onCancelEdit: () => void;
  setHolderName: (value: string) => void;
  setHolderType: (value: HolderType) => void;
  setHolderPhone: (value: string) => void;
  setHolderAddress: (value: string) => void;
  setHolderEmail: (value: string) => void;
  setProductName: (value: string) => void;
  setProductSku: (value: string) => void;
}) {
  const electricians = activeHolders.filter((holder) => holder.holder_type === "technician");
  const otherHolders = activeHolders.filter((holder) => holder.holder_type !== "technician");
  const isElectrician = holderType === "technician";

  return (
    <section className="setup-grid">
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Electricians &amp; Warehouses</h2>
            <p>
              {editingHolderId ? "Editing details" : `${electricians.length} electricians, ${otherHolders.length} warehouses / other`}
            </p>
          </div>
        </div>

        <form className="holder-form" onSubmit={onAddHolder}>
          <label>
            Name
            <input
              value={holderName}
              onChange={(event) => setHolderName(event.target.value)}
              placeholder="e.g. John Smith"
              required
            />
          </label>
          <label>
            Type
            <select value={holderType} onChange={(event) => setHolderType(event.target.value as HolderType)}>
              <option value="technician">Electrician</option>
              <option value="warehouse">Warehouse</option>
              <option value="other">Other</option>
            </select>
          </label>
          <label>
            Phone
            <input value={holderPhone} onChange={(event) => setHolderPhone(event.target.value)} placeholder="0400 000 000" />
          </label>
          <label>
            Email {isElectrician ? <span className="hint-inline">for pickup slips</span> : null}
            <input
              type="email"
              value={holderEmail}
              onChange={(event) => setHolderEmail(event.target.value)}
              placeholder="name@email.com"
            />
          </label>
          <label className="full-width">
            Address
            <input
              value={holderAddress}
              onChange={(event) => setHolderAddress(event.target.value)}
              placeholder="Street, suburb, state, postcode"
            />
          </label>
          <div className="form-actions full-width">
            <button className="secondary-button" type="submit" disabled={submitting}>
              <UserPlus size={18} />
              {editingHolderId ? "Save changes" : "Add"}
            </button>
            {editingHolderId ? (
              <button className="ghost-button" type="button" onClick={onCancelEdit} disabled={submitting}>
                Cancel
              </button>
            ) : null}
          </div>
        </form>

        {electricians.length ? (
          <>
            <p className="list-label">Electricians</p>
            <div className="entity-list">
              {electricians.map((holder) => (
                <HolderRow key={holder.id} holder={holder} submitting={submitting} onEdit={onEditHolder} onRemove={onRemoveHolder} />
              ))}
            </div>
          </>
        ) : null}

        {otherHolders.length ? (
          <>
            <p className="list-label">Warehouses &amp; other</p>
            <div className="entity-list">
              {otherHolders.map((holder) => (
                <HolderRow key={holder.id} holder={holder} submitting={submitting} onEdit={onEditHolder} onRemove={onRemoveHolder} />
              ))}
            </div>
          </>
        ) : null}
      </section>

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Products</h2>
            <p>{activeProducts.length} active products</p>
          </div>
        </div>

        <form className="setup-form" onSubmit={onAddProduct}>
          <label>
            Name
            <input value={productName} onChange={(event) => setProductName(event.target.value)} required />
          </label>
          <label>
            SKU
            <input value={productSku} onChange={(event) => setProductSku(event.target.value)} />
          </label>
          <button className="secondary-button" type="submit" disabled={submitting}>
            <PackagePlus size={18} />
            Add product
          </button>
        </form>

        <div className="entity-list">
          {activeProducts.map((product) => (
            <div className="entity-row" key={product.id}>
              <PackagePlus size={17} />
              <strong>{product.name}</strong>
              <span>{product.sku}</span>
              <button
                className="icon-button danger"
                type="button"
                title={`Remove ${product.name}`}
                aria-label={`Remove ${product.name}`}
                disabled={submitting}
                onClick={() => onRemoveProduct(product.id)}
              >
                <Trash2 size={16} />
              </button>
            </div>
          ))}
        </div>
      </section>
    </section>
  );
}
