import {
  AlertCircle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  EyeOff,
  ListFilter,
  PanelLeft,
  RotateCcw,
  FileSpreadsheet,
  FileText,
  Printer,
  Maximize2,
  MessageSquareText,
  RotateCw,
  Search,
  ShieldCheck,
  UserRound,
  X,
  XCircle,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { CSSProperties, FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { supabase } from "@/integrations/supabase/client";
import {
  exportReviewWorkbookV2,
  openPrintableReviewReportV2,
  ReviewReportPayloadV2,
} from "./review-export-v2";
import "./review-experience.css";

type ReviewResult = "correct" | "incorrect";

type ReceiptItem = {
  line_no?: number;
  description?: string;
  unit?: string;
  quantity?: number | string;
  unit_price?: number | string;
  total?: number | string;
  pricing_note?: string;
  excluded?: boolean;
};

type ReceiptRecord = {
  id: number;
  receipt_number: number;
  receipt_code: string;
  receipt_date: string;
  branch: string;
  items_count: number;
  total_quantity: number | string;
  subtotal: number | string;
  vat_14: number | string;
  total_with_vat: number | string;
  withholding_1: number | string;
  net_total: number | string;
  items: ReceiptItem[];
};

type ReviewEntry = {
  receipt_number: number;
  receipt_code: string;
  status: "in_progress" | "completed";
  result: ReviewResult | null;
  error_comment: string | null;
  completed_at: string | null;
  updated_at: string;
};

type SessionSummary = {
  id: string;
  reviewer_name: string | null;
  status: "in_progress" | "completed";
  current_receipt_number: number;
  completed_count: number;
  correct_count: number;
  incorrect_count: number;
  started_at: string;
  last_activity_at: string;
  completed_at: string | null;
};

type ReviewStatePayload = { session: SessionSummary; reviews: ReviewEntry[] };
type ItemNote = { line_no: number; comment: string; updated_at?: string };

const TOKEN_KEY = "auf-review-session-token-v1";
const DEVICE_KEY = "auf-share-device-v1";
const REVIEWER_KEY = "auf-reviewer-name-v1";
const IMAGE_ENDPOINT = "https://bxuhcbfdoaflsgbxiqei.supabase.co/functions/v1/auf-receipt-image";

const money = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

function fmt(value: unknown) {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? money.format(number) : "—";
}

function mapReviews(entries: ReviewEntry[]) {
  return entries.reduce<Record<number, ReviewEntry>>((acc, entry) => {
    acc[entry.receipt_number] = entry;
    return acc;
  }, {});
}

export default function ReceiptReviewExperience() {
  const viewerRef = useRef<HTMLElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const dataRef = useRef<HTMLElement>(null);
  const noteTimer = useRef<number | undefined>(undefined);
  const noteDrafts = useRef(new Map<number, string>());
  const noteFlush = useRef<Promise<boolean> | null>(null);
  const navigationLock = useRef(false);
  const pan = useRef<{ x: number; y: number; left: number; top: number } | null>(null);

  const [loading, setLoading] = useState(true);
  const [fatalError, setFatalError] = useState("");
  const [receipts, setReceipts] = useState<ReceiptRecord[]>([]);
  const [sessionToken, setSessionToken] = useState("");
  const [session, setSession] = useState<SessionSummary | null>(null);
  const [reviews, setReviews] = useState<Record<number, ReviewEntry>>({});
  const [currentIndex, setCurrentIndex] = useState(0);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "pending" | "correct" | "incorrect">("all");
  const [mobileView, setMobileView] = useState<"document" | "review">("document");
  const [reviewerName, setReviewerName] = useState(() => window.localStorage.getItem(REVIEWER_KEY) || "");
  const [reviewerDraft, setReviewerDraft] = useState(() => window.localStorage.getItem(REVIEWER_KEY) || "");
  const [identityOpen, setIdentityOpen] = useState(false);
  const [identitySaving, setIdentitySaving] = useState(false);
  const [selectedResult, setSelectedResult] = useState<ReviewResult | null>(null);
  const [generalComment, setGeneralComment] = useState("");
  const [itemNotes, setItemNotes] = useState<Record<number, string>>({});
  const [noteSaving, setNoteSaving] = useState<Record<number, boolean>>({});
  const [dirtyNotes, setDirtyNotes] = useState<Record<number, boolean>>({});
  const [saving, setSaving] = useState(false);
  const [editSaving, setEditSaving] = useState(false);
  const [secureImageUrl, setSecureImageUrl] = useState("");
  const [imageError, setImageError] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [fit, setFit] = useState<"page" | "width">("page");
  const [reviewZoom, setReviewZoom] = useState(1);
  const [showStamp, setShowStamp] = useState(false);
  const [imageRetry, setImageRetry] = useState(0);
  const [imageSize, setImageSize] = useState({ width: 0, height: 0 });
  const [canvasSize, setCanvasSize] = useState({ width: 0, height: 0 });
  const [rotation, setRotation] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);
  const [notesLoadedFor, setNotesLoadedFor] = useState<number | null>(null);
  const [notesRetry, setNotesRetry] = useState(0);
  const [notesError, setNotesError] = useState(false);
  const [expandedNotes, setExpandedNotes] = useState<Record<number, boolean>>({});
  const [navigating, setNavigating] = useState(false);
  const [exporting, setExporting] = useState<"excel" | "pdf" | null>(null);
  const [successFlash, setSuccessFlash] = useState<number | null>(null);

  const TOTAL = receipts.length;
  const isQ4 = receipts[0]?.receipt_number === 121 && receipts[receipts.length - 1]?.receipt_number === 205;
  const closingTotals = useMemo(() => receipts.reduce((totals, receipt) => ({
    items: totals.items + Number(receipt.items_count),
    subtotal: totals.subtotal + Number(receipt.subtotal),
    net: totals.net + Number(receipt.net_total),
  }), { items: 0, subtotal: 0, net: 0 }), [receipts]);
  const current = receipts[currentIndex] || null;
  const currentReceiptNumber = current?.receipt_number;
  const currentReview = current ? reviews[current.receipt_number] : undefined;
  const notesReady = notesLoadedFor === currentReceiptNumber && currentReceiptNumber != null;
  const busy = saving || editSaving || navigating;
  const decisionDirty = selectedResult !== (currentReview?.result || null) || generalComment !== (currentReview?.error_comment || "");
  const hasItemNotes = useMemo(
    () => Object.values(itemNotes).some((value) => value.trim().length > 0),
    [itemNotes],
  );
  const progress = session && TOTAL ? Math.round((session.completed_count / TOTAL) * 100) : 0;
  const remaining = session ? Math.max(0, TOTAL - session.completed_count) : TOTAL;
  const visibleReceipts = useMemo(() => receipts.filter((receipt) => {
    const review = reviews[receipt.receipt_number];
    const status = review?.status === "completed" ? review.result : "pending";
    const search = query.trim().toLocaleLowerCase();
    return (filter === "all" || status === filter) &&
      (!search || [receipt.receipt_code, receipt.receipt_number, receipt.branch, receipt.receipt_date].some(value => String(value).toLocaleLowerCase().includes(search)));
  }), [receipts, reviews, filter, query]);
  const rotated = rotation % 180 !== 0;
  const baseWidth = rotated ? imageSize.height : imageSize.width;
  const baseHeight = rotated ? imageSize.width : imageSize.height;
  const fitScale = baseWidth && baseHeight && canvasSize.width && canvasSize.height
    ? Math.min((canvasSize.width - 24) / baseWidth, fit === "page" ? (canvasSize.height - 24) / baseHeight : Infinity)
    : 0;
  const displayScale = Math.max(0.01, fitScale) * zoom;

  const rpc = useCallback(async (name: string, args: Record<string, unknown>) => {
    const { data, error } = await (supabase as any).rpc(name, args);
    if (error) throw error;
    return data;
  }, []);

  const loadState = useCallback(async (token: string) => {
    const payload = (await rpc("auf_review_get_state", { p_session_token: token })) as ReviewStatePayload;
    if (!payload?.session) throw new Error("review_state_missing");
    setSession(payload.session);
    setReviews(mapReviews(payload.reviews || []));
    return payload;
  }, [rpc]);

  // Persist item notes before changing receipt or committing a decision. Serialize writes
  // so a slower earlier request cannot overwrite the reviewer's latest text.
  const flushNotes = useCallback(async () => {
    window.clearTimeout(noteTimer.current);
    if (noteFlush.current) return noteFlush.current;
    if (!currentReceiptNumber || !sessionToken) return false;
    if (!noteDrafts.current.size) return true;
    const task = (async () => {
      while (noteDrafts.current.size) {
        const entry = noteDrafts.current.entries().next().value;
        if (!entry) break;
        const [line, value] = entry;
        setNoteSaving(state => ({ ...state, [line]: true }));
        try {
          await rpc("auf_review_set_item_note", {
            p_session_token: sessionToken, p_receipt_number: currentReceiptNumber,
            p_line_no: line, p_comment: value.trim() || null,
          });
          if (noteDrafts.current.get(line) === value) {
            noteDrafts.current.delete(line);
            setDirtyNotes(state => ({ ...state, [line]: false }));
          }
        } catch (error) {
          console.error(error);
          setFatalError(`تعذر حفظ ملاحظة البند ${line}. أعد المحاولة قبل الانتقال.`);
          return false;
        } finally {
          setNoteSaving(state => ({ ...state, [line]: false }));
        }
      }
      return true;
    })();
    noteFlush.current = task;
    try { return await task; }
    finally { if (noteFlush.current === task) noteFlush.current = null; }
  }, [currentReceiptNumber, rpc, sessionToken]);

  const navigateTo = useCallback(async (index: number) => {
    if (index < 0 || index >= receipts.length || index === currentIndex || busy || navigationLock.current) return;
    if (decisionDirty && !window.confirm("قرار المراجعة لم يُحفظ بعد. هل تريد الانتقال دون حفظ القرار؟ ستحفظ ملاحظات البنود قبل الانتقال.")) return;
    navigationLock.current = true;
    setNavigating(true);
    try {
      if (!(await flushNotes())) return;
      setCurrentIndex(index);
      setMobileView("document");
      setFatalError("");
    } finally {
      navigationLock.current = false;
      setNavigating(false);
    }
  }, [busy, currentIndex, decisionDirty, flushNotes, receipts.length]);

  const goToNumber = useCallback((number: number) => {
    const index = receipts.findIndex(receipt => receipt.receipt_number === number);
    if (index >= 0) void navigateTo(index);
  }, [navigateTo, receipts]);

  const goNext = useCallback(() => void navigateTo(currentIndex + 1), [currentIndex, navigateTo]);
  const goPrevious = useCallback(() => void navigateTo(currentIndex - 1), [currentIndex, navigateTo]);
  const goPending = () => {
    const ordered = [...receipts.slice(currentIndex + 1), ...receipts.slice(0, currentIndex)];
    const next = ordered.find(receipt => reviews[receipt.receipt_number]?.status !== "completed");
    if (next) goToNumber(next.receipt_number);
  };

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const token = window.localStorage.getItem(TOKEN_KEY) || "";
        const deviceId = window.localStorage.getItem(DEVICE_KEY) || "";
        if (!token || !deviceId) throw new Error("share_session_missing");

        const rows = (await rpc("auf_share_get_receipts", {
          p_session_token: token,
          p_device_id: deviceId,
        })) as ReceiptRecord[];
        if (!active) return;
        if (!Array.isArray(rows) || !rows.length) throw new Error('receipts_empty');
        setReceipts(rows);

        const initialName = window.localStorage.getItem(REVIEWER_KEY)?.trim() || "";
        await rpc("auf_review_bootstrap", {
          p_session_token: token,
          p_reviewer_name: initialName || null,
        });
        const state = await loadState(token);
        if (!active) return;
        setSessionToken(token);
        const resolvedReviewer = state.session.reviewer_name?.trim() || initialName;
        if (resolvedReviewer) {
          setReviewerName(resolvedReviewer);
          setReviewerDraft(resolvedReviewer);
          window.localStorage.setItem(REVIEWER_KEY, resolvedReviewer);
        } else {
          setIdentityOpen(true);
        }
        const index = rows.findIndex((row) => row.receipt_number === state.session.current_receipt_number);
        if (index >= 0) setCurrentIndex(index);
      } catch (error) {
        console.error(error);
        if (active) setFatalError("تعذر تجهيز جلسة المراجعة الآمنة.");
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => { active = false; };
  }, [loadState, rpc]);

  useEffect(() => {
    if (currentReceiptNumber == null || !sessionToken) return;
    setSelectedResult(currentReview?.result || null);
    setGeneralComment(currentReview?.error_comment || "");
    // Only explicit navigation or a successful decision can change the receipt.
  }, [currentReceiptNumber, currentReview?.result, currentReview?.error_comment, sessionToken]);

  useEffect(() => {
    if (currentReceiptNumber == null || !sessionToken) return;
    let active = true;
    setZoom(1);
    setRotation(0);
    window.clearTimeout(noteTimer.current);
    dataRef.current?.scrollTo({ top: 0 });
    canvasRef.current?.scrollTo({ top: 0, left: 0 });
    setNotesLoadedFor(null);
    setNotesError(false);
    setItemNotes({});
    setExpandedNotes({});
    setNoteSaving({});
    setDirtyNotes({});
    noteDrafts.current.clear();
    void (async () => {
      try {
        const rows = await rpc("auf_review_get_item_notes", {
          p_session_token: sessionToken, p_receipt_number: currentReceiptNumber,
        }) as ItemNote[];
        if (!active) return;
        const next: Record<number, string> = {};
        for (const row of rows || []) if (row.line_no && row.comment) next[row.line_no] = row.comment;
        setItemNotes(next);
        setNotesLoadedFor(currentReceiptNumber);
      } catch (error) {
        console.error(error);
        if (active) setNotesError(true);
      }
    })();
    void rpc("auf_review_touch", {
      p_session_token: sessionToken, p_receipt_number: currentReceiptNumber,
    }).catch(console.error);
    return () => { active = false; window.clearTimeout(noteTimer.current); };
  }, [currentReceiptNumber, notesRetry, rpc, sessionToken]);

  useEffect(() => {
    const element = canvasRef.current;
    if (!element) return;
    const measure = () => setCanvasSize({ width: element.clientWidth, height: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [loading, mobileView]);

  useEffect(() => {
    const preventLoss = (event: BeforeUnloadEvent) => {
      if (decisionDirty || noteDrafts.current.size) { event.preventDefault(); event.returnValue = ""; }
    };
    window.addEventListener("beforeunload", preventLoss);
    return () => window.removeEventListener("beforeunload", preventLoss);
  }, [decisionDirty]);

  useEffect(() => {
    if (currentReceiptNumber == null || !sessionToken) return;
    const deviceId = window.localStorage.getItem(DEVICE_KEY) || "";
    const controller = new AbortController();
    let objectUrl = "";
    setImageError(false);
    setSecureImageUrl("");
    setImageSize({ width: 0, height: 0 });
    void (async () => {
      try {
        const response = await fetch(`${IMAGE_ENDPOINT}?receipt=${currentReceiptNumber}`, {
          headers: { "x-share-session": sessionToken, "x-share-device": deviceId },
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(`image_${response.status}`);
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setSecureImageUrl(objectUrl);
      } catch (error) {
        if (!controller.signal.aborted) {
          console.error(error);
          setImageError(true);
        }
      }
    })();
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [currentReceiptNumber, sessionToken, imageRetry]);

  useEffect(() => {
    const onFullscreen = () => setFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", onFullscreen);
    return () => document.removeEventListener("fullscreenchange", onFullscreen);
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (identityOpen || busy || !notesReady || (event.target as HTMLElement)?.closest("input,textarea,select,button,[contenteditable=true]")) return;
      if (event.key === "ArrowLeft") { event.preventDefault(); goNext(); }
      else if (event.key === "ArrowRight") { event.preventDefault(); goPrevious(); }
      else if (event.key === "1" && !hasItemNotes) { event.preventDefault(); setSelectedResult("correct"); setGeneralComment(""); }
      else if (event.key === "2") { event.preventDefault(); setSelectedResult("incorrect"); }
      else if (event.key === "+" || event.key === "=") { event.preventDefault(); setZoom(value => Math.min(4, value + 0.25)); }
      else if (event.key === "-") { event.preventDefault(); setZoom(value => Math.max(0.5, value - 0.25)); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, goNext, goPrevious, hasItemNotes, identityOpen, notesReady]);

  const setNote = (lineNo: number, value: string) => {
    if (!notesReady || busy) return;
    noteDrafts.current.set(lineNo, value);
    setDirtyNotes(state => ({ ...state, [lineNo]: true }));
    setItemNotes(currentNotes => ({ ...currentNotes, [lineNo]: value }));
    if (value.trim()) setSelectedResult("incorrect");
    window.clearTimeout(noteTimer.current);
    noteTimer.current = window.setTimeout(() => void flushNotes(), 600);
  };

  const saveReviewerIdentity = async () => {
    const name = reviewerDraft.trim();
    if (!sessionToken || !name || identitySaving) return;
    setIdentitySaving(true);
    setFatalError("");
    try {
      await rpc("auf_review_bootstrap", {
        p_session_token: sessionToken,
        p_reviewer_name: name,
      });
      window.localStorage.setItem(REVIEWER_KEY, name);
      setReviewerName(name);
      await loadState(sessionToken);
      setIdentityOpen(false);
    } catch (error) {
      console.error(error);
      setFatalError("تعذر حفظ اسم المراجع. حاول مرة أخرى.");
    } finally {
      setIdentitySaving(false);
    }
  };

  const saveAndNext = async () => {
    if (!current || !sessionToken || !selectedResult || busy || !notesReady || navigationLock.current) return;
    if (selectedResult === "correct" && hasItemNotes) {
      setFatalError("يوجد تعليق على بند؛ لذلك لا يمكن اعتماد الإذن كصحيح قبل إزالة الملاحظة.");
      return;
    }
    const itemLines = Object.entries(itemNotes).filter(([, value]) => value.trim()).map(([line]) => line);
    const effectiveComment = selectedResult === "incorrect"
      ? (generalComment.trim() || (itemLines.length ? `ملاحظات على البنود: ${itemLines.join("، ")}` : ""))
      : "";
    if (selectedResult === "incorrect" && !effectiveComment) {
      setFatalError("اكتب ملاحظة عامة أو ملاحظة على بند واحد على الأقل.");
      return;
    }

    setSaving(true);
    setFatalError("");
    try {
      if (!(await flushNotes())) return;
      const result = await rpc("auf_review_save", {
        p_session_token: sessionToken,
        p_receipt_number: current.receipt_number,
        p_result: selectedResult,
        p_error_comment: selectedResult === "incorrect" ? effectiveComment : null,
      }) as { next_receipt_number: number; is_complete: boolean };
      const state = await loadState(sessionToken);
      setSuccessFlash(current.receipt_number);
      window.setTimeout(() => setSuccessFlash(null), 700);
      if (!result.is_complete && state.session.status !== "completed") {
        const nextIndex = receipts.findIndex(receipt => receipt.receipt_number === result.next_receipt_number);
        if (nextIndex >= 0) { setCurrentIndex(nextIndex); setMobileView("document"); }
      }
    } catch (error) {
      console.error(error);
      setFatalError("تعذر حفظ نتيجة الإذن. لم يتم الانتقال للإذن التالي.");
    } finally {
      setSaving(false);
    }
  };

  const saveReceiptEdit = async (event: FormEvent<HTMLFormElement>, line?: number) => {
    event.preventDefault();
    if (!isQ4 || !current || !sessionToken || busy || !notesReady || navigationLock.current) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    const args: Record<string, unknown> = {
      p_session_token: sessionToken, p_receipt_number: current.receipt_number,
    };
    if (line != null) {
      args.p_line_no = line;
      args.p_description = String(values.get("description") || "").trim();
      args.p_unit = String(values.get("unit") || "");
      args.p_quantity = args.p_unit === "مقطوعية" ? 1 : Number(values.get("quantity"));
      args.p_unit_price = Number(values.get("unit_price"));
    } else {
      args.p_branch = String(values.get("branch") || "").trim();
      args.p_receipt_date = String(values.get("receipt_date") || "");
    }
    setEditSaving(true);
    setFatalError("");
    try {
      const updated = await rpc("auf_review_edit_q4_receipt", args) as ReceiptRecord;
      setReceipts(previous => previous.map(receipt => receipt.receipt_number === updated.receipt_number ? updated : receipt));
      form.closest("details")?.removeAttribute("open");
    } catch (error) {
      console.error(error);
      setFatalError("تعذر حفظ تعديلات الإذن. تأكد من صحة البيانات وأن الإذن لم يُعتمد.");
    } finally {
      setEditSaving(false);
    }
  };

  const toggleFullscreen = async () => {
    if (!viewerRef.current) return;
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await viewerRef.current.requestFullscreen();
    } catch { setFatalError("تعذر تشغيل وضع ملء الشاشة في هذا المتصفح."); }
  };

  const printCurrentReceipt = () => {
    if (!current || !secureImageUrl) { setFatalError("صورة الإذن لم تُحمّل بعد."); return; }
    const popup = window.open("", "_blank");
    if (!popup) { setFatalError("يرجى السماح بفتح نافذة الطباعة."); return; }
    const escapeHtml = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[ch] || ch));
    const itemsHtml = current.items.map((item,index) =>
      `<tr><td>${index+1}</td><td>${escapeHtml(item.description)}</td><td>${escapeHtml(item.unit)}</td><td>${escapeHtml(item.quantity)}</td><td>${fmt(item.unit_price)}</td><td>${fmt(item.total)}</td></tr>`
    ).join("");
    popup.document.open();
    popup.document.write(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>${escapeHtml(current.receipt_code)}</title>
    <style>body{font-family:Tahoma,Arial;margin:20mm;color:#030957}h1{font-size:22px}header{display:flex;justify-content:space-between}img{max-width:100%;max-height:210mm;object-fit:contain;display:block;margin:auto}table{width:100%;border-collapse:collapse;font-size:12px}td,th{border:1px solid #bbb;padding:7px;text-align:right}.total{font-weight:bold;margin:15px 0}.pagebreak{break-before:page}@media print{button{display:none}body{margin:9mm}}</style></head>
    <body><header><h1>إذن استلام صيانة — ${escapeHtml(current.receipt_code)}</h1><b>${escapeHtml(current.branch)} — ${escapeHtml(current.receipt_date)}</b></header>
    <button onclick="window.print()">طباعة / حفظ PDF</button>
    <img id="receipt-original" src="${escapeHtml(secureImageUrl)}" alt="صورة إذن الاستلام"/>
    <section class="pagebreak"><h2>Receipt — ${escapeHtml(current.receipt_code)}</h2>
    <table><thead><tr><th>#</th><th>وصف البند</th><th>الوحدة</th><th>الكمية</th><th>سعر الوحدة</th><th>الإجمالي</th></tr></thead><tbody>${itemsHtml}</tbody></table>
    <p class="total">قبل الضريبة: ${fmt(current.subtotal)} ج.م | ضريبة 14%: ${fmt(current.vat_14)} ج.م | خصم 1%: ${fmt(current.withholding_1)} ج.م | الصافي: ${fmt(current.net_total)} ج.م</p>
    <p>حالة المراجعة: ${currentReview?.result === "correct" ? "تم التحقق والاعتماد" : currentReview?.result === "incorrect" ? "غير مطابق" : "لم تكتمل المراجعة"} — ${currentReview?.error_comment ? escapeHtml(currentReview.error_comment) : "لا توجد ملاحظة عامة مسجلة"}</p></section></body></html>`);
    popup.document.close();
  };

  const printAllOriginalReceipts = async () => {
    if (!sessionToken || !receipts.length) return;
    // Open immediately from the click to avoid popup blockers; load protected images in small batches.
    const popup = window.open("", "_blank");
    if (!popup) { setFatalError("يرجى السماح بفتح نافذة طباعة الأذون."); return; }
    popup.document.write(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>أذون أبو عوف — ${receipts.length}</title>
    <style>body{font-family:Tahoma,Arial;color:#030957;text-align:center;margin:0}.receipt-page{break-after:page;page-break-after:always;min-height:280mm;padding:8mm;box-sizing:border-box}.receipt-page h2{font-size:16px;margin:0 0 6mm}.receipt-page img{max-width:100%;max-height:250mm;object-fit:contain}#progress{position:sticky;top:0;background:#fff;padding:16px;border-bottom:1px solid #ccc}@page{size:A4;margin:5mm}@media print{#progress{display:none}}</style></head><body><div id="progress">جارٍ تجهيز صور الأذون…</div><main id="pages"></main></body></html>`);
    popup.document.close();
    const progress = popup.document.getElementById("progress");
    const pages = popup.document.getElementById("pages");
    if (!pages || !progress) return;
    const deviceId = window.localStorage.getItem(DEVICE_KEY) || "";
    const urls: string[] = [];
    let printed = 0;
    try {
      for (let offset = 0; offset < receipts.length; offset += 5) {
        const batch = receipts.slice(offset, offset + 5);
        const images = await Promise.all(batch.map(async (receipt) => {
          const response = await fetch(`${IMAGE_ENDPOINT}?receipt=${receipt.receipt_number}`, {
            headers: { "x-share-session": sessionToken, "x-share-device": deviceId }, cache: "no-store",
          });
          if (!response.ok) throw new Error(`print_image_${receipt.receipt_number}_${response.status}`);
          const url = URL.createObjectURL(await response.blob());
          urls.push(url);
          return { receipt, url };
        }));
        for (const {receipt,url} of images) {
          const page = popup.document.createElement("section");
          page.className = "receipt-page";
          const heading = popup.document.createElement("h2");
          heading.textContent = `${receipt.receipt_code} — ${receipt.branch} — ${receipt.receipt_date}`;
          const img = popup.document.createElement("img");
          img.src = url;
          img.alt = receipt.receipt_code;
          page.append(heading,img);
          pages.appendChild(page);
          printed += 1;
        }
        progress.textContent = `تم تجهيز ${printed} من ${receipts.length} إذنًا…`;
      }
      // Wait for decoding before triggering the browser's PDF/print interface.
      await Promise.all(Array.from(pages.querySelectorAll("img")).map((img) =>
        img.decode().catch(() => { throw new Error("print_image_decode_failed"); })
      ));
      progress.textContent = "جميع الأذون جاهزة — اختر طباعة ثم حفظ بصيغة PDF.";
      const button = popup.document.createElement("button");
      button.textContent = "طباعة جميع الأذون / حفظ PDF";
      button.onclick = () => popup.print();
      progress.appendChild(button);
    } catch (error) {
      console.error(error);
      progress.textContent = `تعذر تجهيز مجموعة الأذون بالكامل. تم تحميل ${printed} إذنًا فقط. لم يبدأ التصدير.`;
    }
    popup.addEventListener("pagehide", () => urls.forEach((url) => URL.revokeObjectURL(url)), { once: true });
  };

  const fetchReport = async () => {
    if (!sessionToken) throw new Error("session_missing");
    return await rpc("auf_review_report", { p_session_token: sessionToken }) as ReviewReportPayloadV2;
  };

  const exportExcel = async () => {
    setExporting("excel");
    try { await exportReviewWorkbookV2(await fetchReport()); }
    catch (error) { console.error(error); setFatalError("تعذر إنشاء ملف Excel الاحترافي."); }
    finally { setExporting(null); }
  };

  const exportPdf = async () => {
    setExporting("pdf");
    try { openPrintableReviewReportV2(await fetchReport()); }
    catch (error) { console.error(error); setFatalError("تعذر تجهيز تقرير PDF."); }
    finally { setExporting(null); }
  };

  if (loading) return <div className="rx-center">جارٍ تجهيز تجربة المراجعة…</div>;
  if (fatalError && !receipts.length) return <div className="rx-center rx-error">{fatalError}</div>;
  if (!current || !session) return <div className="rx-center rx-error">{fatalError || "تعذر استعادة جلسة المراجعة."}</div>;

  const completed = currentReview?.status === "completed";
  const approved = completed && currentReview?.result === "correct";
  const incorrect = completed && currentReview?.result === "incorrect";
  const savedResult = completed ? currentReview?.result : null;
  const statusStamp = savedResult === "correct"
    ? { src: "/approved.png", alt: "approved", state: "approved" }
    : savedResult === "incorrect"
      ? { src: "/not-approved.png", alt: "not-approved", state: "not-approved" }
      : { src: "/under-review.png", alt: "under-review", state: "under-review" };

  return (
    <section className="rx-workspace" ref={viewerRef} dir="rtl">
      <header className="rx-topbar">
        <div className="rx-title">
          <div className="rx-brandline"><span>ALAZAB</span><i>•</i><span>UberFix</span></div>
          <h1>{isQ4 ? "مستخلص أبو عوف — Q4 2026" : "مراجعة أذون الصيانة"}</h1>
        </div>
        <div className="rx-progress" aria-label="تقدم المراجعة">
          <div className="rx-progress-head"><b>{session.status === "completed" ? "اكتملت المراجعة" : `${session.completed_count} من ${TOTAL} تمت مراجعتها`}</b><span>{progress}%</span></div>
          <i><em style={{ width: `${progress}%` }} /></i>
          <small><span className="ok">✓ {session.correct_count} معتمد</span><span className="bad">× {session.incorrect_count} غير معتمد</span><span>{remaining} متبقي</span></small>
        </div>
        <div className="rx-header-actions">
          <button type="button" className="rx-reviewer-chip" title="تغيير اسم المراجع" onClick={()=>setIdentityOpen(true)}><UserRound size={16}/>{session.reviewer_name || reviewerName || "تحديد المراجع"}</button>
          <details className="rx-export-menu">
            <summary><Download size={17}/> التقارير</summary>
            <div>
              <button onClick={exportExcel} disabled={exporting !== null}><FileSpreadsheet size={17}/>{exporting === "excel" ? "جارٍ الإنشاء…" : "تصدير Excel"}</button>
              <button onClick={exportPdf} disabled={exporting !== null}><FileText size={17}/>{exporting === "pdf" ? "جارٍ التجهيز…" : "تقرير PDF"}</button>
              <button onClick={printCurrentReceipt} disabled={!secureImageUrl}><Printer size={17}/>طباعة الإذن الحالي</button>
              <button onClick={()=>void printAllOriginalReceipts()}><Printer size={17}/>طباعة جميع الأذون ({TOTAL})</button>
            </div>
          </details>
        </div>
        {isQ4 && <div className="rx-closing"><span><b>{TOTAL}</b> إذنًا</span><span><b>{closingTotals.items}</b> بندًا</span><span>قبل الضريبة <b>{fmt(closingTotals.subtotal)} ج.م</b></span><span>الصافي <b>{fmt(closingTotals.net)} ج.م</b></span></div>}
      </header>

      <nav className="rx-navigation" aria-label="التنقل بين الأذون">
        <div className="rx-nav-arrows">
          <button onClick={goPrevious} disabled={busy || currentIndex===0} aria-label="الإذن السابق" title="السابق"><ChevronRight size={19}/></button>
          <span>{currentIndex+1} / {TOTAL}</span>
          <button onClick={goNext} disabled={busy || currentIndex===TOTAL-1} aria-label="الإذن التالي" title="التالي"><ChevronLeft size={19}/></button>
        </div>
        <label className="rx-search"><Search size={17}/><input aria-label="بحث في الأذون" value={query} onChange={e=>setQuery(e.target.value)} placeholder="رقم الإذن، الفرع، التاريخ…"/>{query && <button type="button" aria-label="مسح البحث" onClick={()=>setQuery("")}><X size={15}/></button>}</label>
        <label className="rx-filter"><ListFilter size={17}/><select aria-label="فلترة حالة المراجعة" value={filter} onChange={e=>setFilter(e.target.value as typeof filter)}><option value="all">كل الحالات</option><option value="pending">غير مراجع</option><option value="correct">معتمد</option><option value="incorrect">غير معتمد</option></select></label>
        <select className="rx-receipt-select" aria-label="اختيار الإذن" disabled={busy || !visibleReceipts.length} value={visibleReceipts.some(row=>row.receipt_number===current.receipt_number)?current.receipt_number:""} onChange={e=>goToNumber(Number(e.target.value))}>
          {(!visibleReceipts.some(row=>row.receipt_number===current.receipt_number)) && <option value="">{visibleReceipts.length ? `اختر من ${visibleReceipts.length} إذنًا` : "لا توجد نتائج"}</option>}
          {visibleReceipts.map(row=><option key={row.receipt_number} value={row.receipt_number}>{reviews[row.receipt_number]?.status==="completed" ? reviews[row.receipt_number]?.result==="correct"?"✓ ":"× ":"○ "}{row.receipt_code} — {row.branch}</option>)}
        </select>
        <button className="rx-next-pending" onClick={goPending} disabled={busy || !receipts.some(row=>row.receipt_number!==current.receipt_number && reviews[row.receipt_number]?.status!=="completed")}>التالي غير المراجع <ChevronLeft size={16}/></button>
      </nav>

      <div className="rx-mobile-tabs" aria-label="أجزاء الإذن">
        <button className={mobileView==="document"?"active":""} onClick={()=>setMobileView("document")}><FileText size={17}/> المستند الأصلي</button>
        <button className={mobileView==="review"?"active":""} onClick={()=>setMobileView("review")}><PanelLeft size={17}/> البنود والقرار</button>
      </div>

      <main className="rx-main">
        <section className={`rx-document ${mobileView==="document"?"rx-mobile-active":""}`}>
          <div className="rx-docbar">
            <div className="rx-document-heading"><b>{current.receipt_code}</b><span>{current.branch} — {current.receipt_date}</span></div>
            <div className="rx-tools">
              <button title="ملاءمة الصفحة" aria-label="ملاءمة الصفحة" className={fit==="page"?"active":""} onClick={()=>{setFit("page");setZoom(1);}}>صفحة</button>
              <button title="ملاءمة العرض" aria-label="ملاءمة العرض" className={fit==="width"?"active":""} onClick={()=>{setFit("width");setZoom(1);}}>عرض</button>
              <button title="تصغير" aria-label="تصغير" onClick={()=>setZoom(z=>Math.max(.5,z-.25))}><ZoomOut size={18}/></button>
              <button className="zoom" title="إعادة ضبط التكبير" onClick={()=>setZoom(1)}>{Math.round(zoom*100)}%</button>
              <button title="تكبير" aria-label="تكبير" onClick={()=>setZoom(z=>Math.min(4,z+.25))}><ZoomIn size={18}/></button>
              <button title="تدوير" aria-label="تدوير" onClick={()=>setRotation(r=>(r+90)%360)}><RotateCw size={18}/></button>
              <button title="إعادة ضبط" aria-label="إعادة ضبط" onClick={()=>{setFit("page");setZoom(1);setRotation(0);}}><RotateCcw size={17}/></button>
              <button title={showStamp?"إخفاء الختم":"إظهار ختم الحالة المحفوظة"} aria-label={showStamp?"إخفاء الختم":"إظهار ختم الحالة المحفوظة"} aria-pressed={showStamp} onClick={()=>setShowStamp(v=>!v)}>{showStamp?<EyeOff size={18}/>:<Eye size={18}/>}</button>
              <button title={fullscreen?"الخروج من ملء الشاشة":"ملء الشاشة"} aria-label={fullscreen?"الخروج من ملء الشاشة":"ملء الشاشة"} onClick={toggleFullscreen}><Maximize2 size={18}/></button>
            </div>
          </div>
          <div className={`rx-canvas ${secureImageUrl && (zoom>1 || fit==="width")?"rx-pannable":""}`} ref={canvasRef}
            onPointerDown={e=>{if(e.pointerType!=="mouse" || e.button!==0 || !secureImageUrl) return; const el=e.currentTarget; if(el.scrollWidth<=el.clientWidth && el.scrollHeight<=el.clientHeight) return; pan.current={x:e.clientX,y:e.clientY,left:el.scrollLeft,top:el.scrollTop};el.setPointerCapture(e.pointerId);}}
            onPointerMove={e=>{if(!pan.current) return; e.currentTarget.scrollLeft=pan.current.left-(e.clientX-pan.current.x);e.currentTarget.scrollTop=pan.current.top-(e.clientY-pan.current.y);}}
            onPointerUp={()=>{pan.current=null;}} onPointerCancel={()=>{pan.current=null;}} onLostPointerCapture={()=>{pan.current=null;}}>
            {imageError ? <div className="rx-image-error"><AlertCircle/><span>تعذر تحميل صورة الإذن</span><button onClick={()=>setImageRetry(n=>n+1)}>إعادة تحميل الصورة</button></div> :
              secureImageUrl ? <div className="rx-image-stage">
                <div className="rx-document-sheet" style={imageSize.width ? {width:baseWidth*displayScale,height:baseHeight*displayScale}:undefined}>
                  <div className="rx-sheet-inner" style={imageSize.width ? {width:imageSize.width*displayScale,height:imageSize.height*displayScale,transform:`translate(-50%,-50%) rotate(${rotation}deg)`}:undefined}>
                    <img className="rx-image" draggable={false} src={secureImageUrl} alt={`صورة ${current.receipt_code}`} onLoad={e=>setImageSize({width:e.currentTarget.naturalWidth,height:e.currentTarget.naturalHeight})} onError={()=>setImageError(true)}/>
                    {showStamp && imageSize.width>0 && <img className={`rx-status-stamp ${statusStamp.state}`} src={statusStamp.src} alt={statusStamp.alt} draggable={false}/>}
                  </div>
                </div>
              </div> : <div className="rx-loader">جارٍ تحميل صورة الإذن…</div>}
          </div>
          <div className="rx-doc-footer"><b>{current.receipt_code}</b><button className="rx-mobile-open-review" onClick={()=>setMobileView("review")}>البنود والقرار <ChevronLeft size={16}/></button><span className="rx-desktop-hint">← → للتنقل · + − للتكبير</span></div>
        </section>

        <aside className={`rx-review ${mobileView==="review"?"rx-mobile-active":""}`}>
          <section className="rx-data" ref={dataRef} style={{"--rx-font-scale":reviewZoom} as CSSProperties}>
            <div className="rx-card-head"><div><span>بيانات الإذن</span><b>{current.branch}</b></div><strong className={approved?"ok":incorrect?"bad":"pending"}>{approved?"✓ معتمد":incorrect?"× غير معتمد":"قيد المراجعة"}</strong></div>
            <div className="rx-facts"><div><span>رقم الإذن</span><b>{current.receipt_code}</b></div><div><span>التاريخ</span><b>{current.receipt_date}</b></div><div><span>عدد البنود</span><b>{current.items_count}</b></div><div><span>إجمالي الأعمال</span><b>{fmt(current.subtotal)} ج.م</b></div></div>
            {isQ4 && !approved && <details key={current.receipt_code} className="rx-edit">
              <summary>تعديل الفرع والتاريخ</summary>
              <form className="mt-2 grid gap-2" onSubmit={e=>void saveReceiptEdit(e)}>
                <label>الفرع<input className="rounded border p-2" name="branch" defaultValue={current.branch} required maxLength={200}/></label>
                <label>التاريخ<input className="rounded border p-2" name="receipt_date" type="date" defaultValue={current.receipt_date} required min="2026-01-01" max="2026-12-31"/></label>
                <button type="submit" className="rounded bg-[#030957] p-2 text-white" disabled={busy || !notesReady}>حفظ بيانات الإذن</button>
              </form>
            </details>}
            <div className="rx-items" key={current.receipt_code}>
              <div className="rx-items-heading"><h3>بنود الصيانة <small>{current.items_count} بندًا · {Object.values(itemNotes).filter(value=>value.trim()).length} ملاحظات</small></h3><div className="rx-review-font" aria-label="حجم خط البيانات"><button aria-label="تصغير النص" title="تصغير النص" disabled={reviewZoom<=.9} onClick={()=>setReviewZoom(z=>Math.max(.9,Math.round((z-.1)*10)/10))}>A−</button><button aria-label="إعادة حجم النص" title="إعادة حجم النص" onClick={()=>setReviewZoom(1)}>{Math.round(reviewZoom*100)}%</button><button aria-label="تكبير النص" title="تكبير النص" disabled={reviewZoom>=1.4} onClick={()=>setReviewZoom(z=>Math.min(1.4,Math.round((z+.1)*10)/10))}>A+</button></div></div>
              {!notesReady && <div className="rx-note-loading">{notesError?<><AlertCircle size={16}/>تعذر استرجاع الملاحظات <button onClick={()=>setNotesRetry(n=>n+1)}>إعادة المحاولة</button></>:"جارٍ استرجاع الملاحظات…"}</div>}
              {current.items.map((item,index)=>{
                const line=item.line_no||index+1;
                const note=itemNotes[line]||"";
                const open=expandedNotes[line] ?? Boolean(note.trim());
                return <article key={line} className={`${note.trim()?"has-note":""} ${item.excluded?"excluded":""}`}>
                  <div className="rx-item-row"><i>{line}</i><div><b>{item.description||"—"}</b><span>{fmt(item.quantity)} {item.unit||"—"} × {fmt(item.unit_price)} ج.م</span></div><strong>{fmt(item.total)} <small>ج.م</small></strong></div>
                  {isQ4 && item.pricing_note && <p className="rx-price-note">{item.pricing_note}</p>}
                  {item.excluded && <p className="rx-price-note">مستبعد من المستخلص</p>}
                  <div className="rx-item-actions">
                    <button className={note.trim()?"has-note":""} disabled={!notesReady || busy} aria-expanded={open} onClick={()=>setExpandedNotes(state=>({...state,[line]:!open}))}><MessageSquareText size={15}/>{note.trim()?"الملاحظة":"إضافة ملاحظة"}</button>
                    {noteSaving[line] ? <small>جارٍ الحفظ…</small> : dirtyNotes[line] ? <small className="rx-unsaved">لم تُحفظ بعد</small> : note.trim() ? <small className="rx-saved">محفوظة</small> : null}
                  </div>
                  {open && <label className="rx-note-field"><span className="sr-only">ملاحظة البند {line}</span><textarea rows={2} value={note} disabled={!notesReady || busy} onChange={e=>setNote(line,e.target.value)} onBlur={()=>void flushNotes()} placeholder="اكتب الاختلاف في هذا البند…"/></label>}
                  {isQ4 && !approved && !item.excluded && <details className="rx-edit rx-item-edit"><summary>تعديل البيانات والسعر</summary>
                    <form className="mt-2 grid gap-2" onSubmit={e=>void saveReceiptEdit(e,line)}>
                      <label>وصف البند<textarea name="description" defaultValue={item.description} required maxLength={1000}/></label>
                      <div className="grid grid-cols-3 gap-2">
                        <label>الوحدة<select className="w-full rounded border p-2" name="unit" defaultValue={item.unit==="م2"?"م²":item.unit}>{["عدد","مقطوعية","م.ط","م²","عجلة","درج"].map(unit=><option key={unit} value={unit}>{unit}</option>)}</select></label>
                        <label>الكمية<input className="w-full rounded border p-2" type="number" min="0.01" step="any" name="quantity" defaultValue={item.quantity} required/></label>
                        <label>الفئة (ج.م)<input className="w-full rounded border p-2" type="number" min="0.01" step="any" name="unit_price" defaultValue={item.unit_price} required/></label>
                      </div>
                      <button type="submit" className="rounded bg-[#030957] p-2 text-white" disabled={busy || !notesReady}>{editSaving?"جارٍ الحفظ…":"حفظ التعديل"}</button>
                    </form>
                  </details>}
                </article>;
              })}
            </div>
            <div className="rx-money"><div><span>قبل الضريبة</span><b>{fmt(current.subtotal)}</b></div><div><span>ضريبة 14%</span><b>{fmt(current.vat_14)}</b></div><div><span>خصم 1%</span><b>{fmt(current.withholding_1)}</b></div><div className="net"><span>صافي الإذن</span><b>{fmt(current.net_total)} ج.م</b></div></div>
          </section>

          <section className={`rx-decision ${approved?"ok":incorrect?"bad":""}`}>
            <div className="rx-decision-head"><b>قرار مراجعة الإذن</b>{decisionDirty&&<span>قرار غير محفوظ</span>}</div>
            <div className="rx-choice">
              <button className={selectedResult==="correct"?"selected ok":"ok"} aria-pressed={selectedResult==="correct"} disabled={hasItemNotes || !notesReady || busy} onClick={()=>{setSelectedResult("correct");setGeneralComment("");}}><CheckCircle2/><b>مطابق</b></button>
              <button className={selectedResult==="incorrect"?"selected bad":"bad"} aria-pressed={selectedResult==="incorrect"} disabled={!notesReady || busy} onClick={()=>setSelectedResult("incorrect")}><XCircle/><b>غير مطابق</b></button>
            </div>
            {hasItemNotes && <div className="rx-hint"><MessageSquareText size={15}/>توجد ملاحظات على البنود؛ أزلها قبل اعتماد الإذن كمطابق.</div>}
            {selectedResult==="incorrect"&&<label className="rx-general"><span>ملاحظة عامة <small>{hasItemNotes?"اختيارية":"مطلوبة"}</small></span><textarea rows={2} disabled={busy} value={generalComment} onChange={e=>setGeneralComment(e.target.value)} placeholder="ملخص الاختلاف…"/></label>}
            <button className="rx-save" onClick={saveAndNext} disabled={!selectedResult || !notesReady || busy || (selectedResult==="incorrect"&&!hasItemNotes&&!generalComment.trim())}>{saving?"جارٍ الحفظ…":completed?"حفظ تحديث القرار":selectedResult==="correct"?"اعتماد والانتقال للتالي":selectedResult==="incorrect"?"حفظ الملاحظات والانتقال":"اختر قرار المراجعة"}</button>
            <div className="rx-shortcuts"><span>الاعتماد للإذن بالكامل بعد الحفظ، وليس لكل بند منفرد.</span></div>
          </section>
        </aside>
      </main>

      {identityOpen && <div className="rx-modal-backdrop">
        <div className="rx-welcome-card" role="dialog" aria-modal="true" aria-labelledby="rx-reviewer-title">
          <div className="rx-welcome-icon"><ShieldCheck size={28}/></div>
          <div className="rx-welcome-copy">
            <span>UberFix • Alazab</span>
            <h2 id="rx-reviewer-title">{session.completed_count ? "متابعة جلسة المراجعة" : "بدء مراجعة أذون الصيانة"}</h2>
            <p>سيتم توثيق قرارات المطابقة والملاحظات باسم المراجع داخل التقرير النهائي.</p>
          </div>
          <label className="rx-reviewer-field">
            <span>اسم المراجع</span>
            <input autoFocus value={reviewerDraft} onChange={(e)=>setReviewerDraft(e.target.value)} placeholder="اكتب الاسم الكامل" onKeyDown={(e)=>{if(e.key==="Enter") void saveReviewerIdentity();}}/>
          </label>
          <div className="rx-welcome-stats"><div><b>{TOTAL}</b><span>إذن</span></div><div><b>{session.completed_count}</b><span>تمت مراجعته</span></div><div><b>{remaining}</b><span>متبقي</span></div></div>
          <button className="rx-start-review" onClick={()=>void saveReviewerIdentity()} disabled={!reviewerDraft.trim()||identitySaving}>{identitySaving?"جارٍ الحفظ…":session.completed_count?"متابعة المراجعة":"بدء المراجعة"}</button>
          {session.reviewer_name && <button className="rx-modal-cancel" onClick={()=>setIdentityOpen(false)}>إلغاء</button>}
        </div>
      </div>}

      {fatalError && <div className="rx-toast"><AlertCircle size={17}/>{fatalError}<button onClick={()=>setFatalError("")}>×</button></div>}
      {successFlash !== null && <div className="rx-success"><CheckCircle2 size={24}/>تم حفظ قرار إذن {String(successFlash).padStart(3,"0")}</div>}
    </section>
  );
}
