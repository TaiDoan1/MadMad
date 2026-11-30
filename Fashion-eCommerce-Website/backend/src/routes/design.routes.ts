import express, { Router } from "express";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { prisma } from "../config/prisma";
import { requireAdminAuth } from "../utils/auth.middleware";
import { uploadPdfDataUrl, uploadPdfFile } from "../utils/cloudinary";

const router = Router();

const VALID_STATUSES = ["CHUA_LAM", "DANG_LAM", "DONE"] as const;
type DesignStatus = (typeof VALID_STATUSES)[number];

const PDF_SLOTS = ["front", "back", "print", "full"] as const;
type PdfSlotKey = (typeof PDF_SLOTS)[number];

const PDF_URL_FIELD: Record<PdfSlotKey, "pdfFrontUrl" | "pdfBackUrl" | "pdfPrintUrl" | "pdfFullUrl"> = {
  front: "pdfFrontUrl",
  back: "pdfBackUrl",
  print: "pdfPrintUrl",
  full: "pdfFullUrl",
};

interface PdfSlotMeta {
  name?: string | null;
  size?: number | null;
  uploadedAt?: string | null;
}

interface PdfSlot {
  url: string | null;
  name: string | null;
  size: number | null;
  uploadedAt: string | null;
}

function parsePdfsMeta(raw: string | null | undefined): Record<string, PdfSlotMeta> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

interface FabricRow {
  name: string;
  meters: number;
  rolls: number;
}

// Đọc cột fabrics (TEXT chứa JSON string) thành mảng; dữ liệu cũ/hỏng -> [].
function parseFabrics(raw: string | null | undefined): FabricRow[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: FabricRow[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const row = item as Record<string, unknown>;
      const meters = typeof row.meters === "number" && Number.isFinite(row.meters) && row.meters >= 0 ? row.meters : 0;
      const rolls = typeof row.rolls === "number" && Number.isFinite(row.rolls) && row.rolls >= 0 ? row.rolls : 0;
      out.push({ name: typeof row.name === "string" ? row.name : "", meters, rolls });
    }
    return out;
  } catch {
    return [];
  }
}

// Validate fabrics client gửi: phải là mảng, mỗi phần tử {name: string (được rỗng, thiếu -> ""), meters/rolls: số >= 0 (thiếu -> 0)}.
function validateFabrics(value: unknown): { ok: true; value: FabricRow[] } | { ok: false; message: string } {
  if (!Array.isArray(value)) {
    return { ok: false, message: "fabrics phải là mảng các dòng vải [{name, meters, rolls}]" };
  }
  const out: FabricRow[] = [];
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, message: `fabrics[${i}] phải là object {name, meters, rolls}` };
    }
    const row = item as Record<string, unknown>;
    let name = "";
    if (row.name === undefined) {
      name = "";
    } else if (typeof row.name === "string") {
      name = row.name.trim();
    } else {
      return { ok: false, message: `fabrics[${i}].name phải là chuỗi` };
    }
    const meters = normalizeFabricNumber(row.meters, `fabrics[${i}].meters`);
    if (typeof meters === "string") return { ok: false, message: meters };
    const rolls = normalizeFabricNumber(row.rolls, `fabrics[${i}].rolls`);
    if (typeof rolls === "string") return { ok: false, message: rolls };
    out.push({ name, meters, rolls });
  }
  return { ok: true, value: out };
}

// Số mét / số cây: thiếu -> 0; chấp nhận số hoặc chuỗi số; còn lại trả về thông báo lỗi.
function normalizeFabricNumber(value: unknown, label: string): number | string {
  if (value === undefined || value === null || value === "") return 0;
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim()) : NaN;
  if (typeof value === "boolean" || !Number.isFinite(n) || n < 0) {
    return `${label} phải là số >= 0`;
  }
  return n;
}

// Gộp cột url + meta JSON thành dạng pdfs {front, back, print, full} cho API trả về.
function serializeDesignSample(row: any) {
  const meta = parsePdfsMeta(row.pdfsJson);
  const pdfs: Record<PdfSlotKey, PdfSlot> = {} as Record<PdfSlotKey, PdfSlot>;
  for (const slot of PDF_SLOTS) {
    const slotMeta = meta[slot] ?? {};
    pdfs[slot] = {
      url: row[PDF_URL_FIELD[slot]] ?? null,
      name: typeof slotMeta.name === "string" ? slotMeta.name : null,
      size: typeof slotMeta.size === "number" ? slotMeta.size : null,
      uploadedAt: typeof slotMeta.uploadedAt === "string" ? slotMeta.uploadedAt : null,
    };
  }
  const out: any = { ...row };
  delete out.pdfFrontUrl;
  delete out.pdfBackUrl;
  delete out.pdfPrintUrl;
  delete out.pdfFullUrl;
  delete out.pdfsJson;
  out.fabrics = parseFabrics(row.fabrics);
  return { ...out, pdfs };
}

function isValidStatus(value: unknown): value is DesignStatus {
  return typeof value === "string" && (VALID_STATUSES as readonly string[]).includes(value);
}

function parseSteps(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 5) return NaN;
  return n;
}

function parseDeadline(value: unknown): Date | null | undefined {
  if (value === undefined || value === null || value === "") return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return isNaN(d.getTime()) ? undefined : d;
}

// Sinh mã MM-NNN = số lớn nhất hiện có + 1, định dạng 3 chữ số.
async function generateNextCode(): Promise<string> {
  const rows = await prisma.designSample.findMany({ select: { code: true } });
  let max = 0;
  for (const row of rows) {
    const match = /^MM-(\d+)$/.exec(row.code);
    if (match) max = Math.max(max, parseInt(match[1], 10));
  }
  return `MM-${String(max + 1).padStart(3, "0")}`;
}

// Đọc pdfs client gửi: {front: {url, name, size, uploadedAt} | null, ...}
// Trả về {urls, meta} đã gộp với trạng thái hiện có (slot không gửi thì giữ nguyên).
function mergePdfs(
  input: unknown,
  current: Record<PdfSlotKey, PdfSlot>
): { urls: Record<PdfSlotKey, string | null>; meta: Record<string, PdfSlotMeta> } {
  const urls: Record<PdfSlotKey, string | null> = {
    front: current.front.url,
    back: current.back.url,
    print: current.print.url,
    full: current.full.url,
  };
  const meta: Record<string, PdfSlotMeta> = {};
  for (const slot of PDF_SLOTS) {
    const m = current[slot];
    if (m.name !== null || m.size !== null || m.uploadedAt !== null) {
      meta[slot] = { name: m.name, size: m.size, uploadedAt: m.uploadedAt };
    }
  }

  if (!input || typeof input !== "object" || Array.isArray(input)) return { urls, meta };
  const pdfs = input as Record<string, unknown>;
  for (const slot of PDF_SLOTS) {
    if (!(slot in pdfs)) continue;
    const value = pdfs[slot];
    if (value === null || value === undefined) {
      urls[slot] = null;
      delete meta[slot];
      continue;
    }
    if (typeof value === "object") {
      const v = value as Record<string, unknown>;
      const url = typeof v.url === "string" && v.url.trim() ? v.url.trim() : null;
      urls[slot] = url;
      if (url) {
        meta[slot] = {
          name: typeof v.name === "string" ? v.name : null,
          size: typeof v.size === "number" ? v.size : null,
          uploadedAt: typeof v.uploadedAt === "string" ? v.uploadedAt : new Date().toISOString(),
        };
      } else {
        delete meta[slot];
      }
    }
  }
  return { urls, meta };
}

// Quy tắc status/steps:
// - Đủ 4 pdf url -> DONE + steps 5.
// - Gỡ 1 file khỏi mẫu DONE -> DANG_LAM.
// - Set status DONE tay -> steps 5.
// - Ưu tiên giá trị client gửi khi hợp lệ, chỉ tự sửa khi client không gửi status/steps.
function resolveStatusSteps(args: {
  clientStatus?: DesignStatus;
  clientSteps?: number;
  hasAllPdfs: boolean;
  wasDone: boolean;
  currentStatus: string;
  currentSteps: number;
}): { status: string; steps: number } {
  const status =
    args.clientStatus ??
    (args.hasAllPdfs ? "DONE" : args.wasDone && !args.hasAllPdfs ? "DANG_LAM" : args.currentStatus);
  const steps =
    args.clientSteps ?? (status === "DONE" ? 5 : args.currentSteps);
  return { status, steps };
}

// GET /api/designs — Danh sách (lọc ?status= & ?search= theo name/code/type, không phân biệt hoa thường)
router.get("/", requireAdminAuth, async (req, res, next) => {
  try {
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";

    const where: any = {};
    if (status && isValidStatus(status)) where.status = status;
    if (search) {
      where.OR = [
        { name: { contains: search, mode: "insensitive" } },
        { code: { contains: search, mode: "insensitive" } },
        { type: { contains: search, mode: "insensitive" } },
      ];
    }

    const rows = await prisma.designSample.findMany({
      where,
      orderBy: { createdAt: "desc" },
    });
    res.json({ success: true, data: rows.map(serializeDesignSample), total: rows.length });
  } catch (error) {
    next(error);
  }
});

// GET /api/designs/:id — Chi tiết 1 mẫu
router.get("/:id", requireAdminAuth, async (req, res, next) => {
  try {
    const row = await prisma.designSample.findUnique({ where: { id: req.params.id } });
    if (!row) {
      return res.status(404).json({ success: false, message: "Không tìm thấy mẫu thiết kế" });
    }
    res.json({ success: true, data: serializeDesignSample(row) });
  } catch (error) {
    next(error);
  }
});

// POST /api/designs — Tạo mẫu mới (tự sinh code MM-NNN)
router.post("/", requireAdminAuth, async (req, res, next) => {
  try {
    const { name, type, assignee, deadline, status, steps, notes, pdfs, fabrics } = req.body ?? {};

    if (!name || typeof name !== "string" || !name.trim()) {
      return res.status(400).json({ success: false, message: "Thiếu tên mẫu thiết kế (name)" });
    }
    if (status !== undefined && status !== null && status !== "" && !isValidStatus(status)) {
      return res.status(400).json({ success: false, message: "status không hợp lệ (CHUA_LAM / DANG_LAM / DONE)" });
    }
    const validatedFabrics = fabrics === undefined ? { ok: true as const, value: [] as FabricRow[] } : validateFabrics(fabrics);
    if (!validatedFabrics.ok) {
      return res.status(400).json({ success: false, message: validatedFabrics.message });
    }
    const parsedSteps = parseSteps(steps);
    if (steps !== undefined && steps !== null && steps !== "" && Number.isNaN(parsedSteps)) {
      return res.status(400).json({ success: false, message: "steps phải là số nguyên 0-5" });
    }
    const parsedDeadline = parseDeadline(deadline);
    if (parsedDeadline === undefined) {
      return res.status(400).json({ success: false, message: "deadline không hợp lệ" });
    }

    const emptyPdfs: Record<PdfSlotKey, PdfSlot> = {
      front: { url: null, name: null, size: null, uploadedAt: null },
      back: { url: null, name: null, size: null, uploadedAt: null },
      print: { url: null, name: null, size: null, uploadedAt: null },
      full: { url: null, name: null, size: null, uploadedAt: null },
    };
    const merged = mergePdfs(pdfs, emptyPdfs);
    const hasAllPdfs = PDF_SLOTS.every((slot) => merged.urls[slot]);
    const { status: finalStatus, steps: finalSteps } = resolveStatusSteps({
      clientStatus: isValidStatus(status) ? status : undefined,
      clientSteps: parsedSteps,
      hasAllPdfs,
      wasDone: false,
      currentStatus: "CHUA_LAM",
      currentSteps: 0,
    });

    const code = await generateNextCode();
    const created = await prisma.designSample.create({
      data: {
        code,
        name: name.trim(),
        type: typeof type === "string" ? type.trim() : "",
        assignee: typeof assignee === "string" ? assignee.trim() : "",
        deadline: parsedDeadline ?? null,
        status: finalStatus,
        notes: typeof notes === "string" ? notes : "",
        steps: finalSteps,
        pdfFrontUrl: merged.urls.front,
        pdfBackUrl: merged.urls.back,
        pdfPrintUrl: merged.urls.print,
        pdfFullUrl: merged.urls.full,
        pdfsJson: Object.keys(merged.meta).length ? JSON.stringify(merged.meta) : null,
        fabrics: JSON.stringify(validatedFabrics.value),
      },
    });
    res.status(201).json({ success: true, data: serializeDesignSample(created) });
  } catch (error) {
    next(error);
  }
});

// PUT /api/designs/:id — Cập nhật mẫu (nhận pdfs để lưu url + meta)
router.put("/:id", requireAdminAuth, async (req, res, next) => {
  try {
    const existing = await prisma.designSample.findUnique({ where: { id: req.params.id } });
    if (!existing) {
      return res.status(404).json({ success: false, message: "Không tìm thấy mẫu thiết kế" });
    }

    const { name, type, assignee, deadline, status, steps, notes, pdfs, fabrics } = req.body ?? {};

    if (name !== undefined && (typeof name !== "string" || !name.trim())) {
      return res.status(400).json({ success: false, message: "name không được để trống" });
    }
    if (status !== undefined && status !== null && status !== "" && !isValidStatus(status)) {
      return res.status(400).json({ success: false, message: "status không hợp lệ (CHUA_LAM / DANG_LAM / DONE)" });
    }
    const validatedFabrics = fabrics === undefined ? null : validateFabrics(fabrics);
    if (validatedFabrics && !validatedFabrics.ok) {
      return res.status(400).json({ success: false, message: validatedFabrics.message });
    }
    const parsedSteps = parseSteps(steps);
    if (steps !== undefined && steps !== null && steps !== "" && Number.isNaN(parsedSteps)) {
      return res.status(400).json({ success: false, message: "steps phải là số nguyên 0-5" });
    }
    const parsedDeadline = parseDeadline(deadline);
    if (parsedDeadline === undefined) {
      return res.status(400).json({ success: false, message: "deadline không hợp lệ" });
    }

    const current = serializeDesignSample(existing).pdfs;
    const merged = mergePdfs(pdfs, current);
    const hasAllPdfs = PDF_SLOTS.every((slot) => merged.urls[slot]);
    const { status: finalStatus, steps: finalSteps } = resolveStatusSteps({
      clientStatus: isValidStatus(status) ? status : undefined,
      clientSteps: parsedSteps,
      hasAllPdfs,
      wasDone: existing.status === "DONE",
      currentStatus: existing.status,
      currentSteps: existing.steps,
    });

    const data: any = {
      status: finalStatus,
      steps: finalSteps,
      pdfFrontUrl: merged.urls.front,
      pdfBackUrl: merged.urls.back,
      pdfPrintUrl: merged.urls.print,
      pdfFullUrl: merged.urls.full,
      pdfsJson: Object.keys(merged.meta).length ? JSON.stringify(merged.meta) : null,
    };
    if (name !== undefined) data.name = name.trim();
    if (type !== undefined) data.type = typeof type === "string" ? type.trim() : "";
    if (assignee !== undefined) data.assignee = typeof assignee === "string" ? assignee.trim() : "";
    if (deadline !== undefined) data.deadline = parsedDeadline ?? null;
    if (notes !== undefined) data.notes = typeof notes === "string" ? notes : "";
    if (validatedFabrics) data.fabrics = JSON.stringify(validatedFabrics.value);

    const updated = await prisma.designSample.update({
      where: { id: req.params.id },
      data,
    });
    res.json({ success: true, data: serializeDesignSample(updated) });
  } catch (error) {
    next(error);
  }
});

// POST /api/designs/:id/pdf — Up 1 file PDF cho 1 slot, ĐI QUA BACKEND.
// Frontend gửi NHỊ PHÂN THÔ: body là bytes PDF (Content-Type:
// application/pdf), slot + fileName ở query (?slot=...&fileName=...).
// KHÔNG còn JSON base64 — payload 14,6 MB thay vì 19,5 MB nên 1 request
// ngắn hơn, đỡ vượt timeout 60 giây của iOS (nguyên nhân "Mất kết nối").
// Backend tự up lên Cloudinary bằng SDK, kiểm chứng secure_url + bytes > 0
// rồi MỚI lưu. (Luồng up thẳng từ trình duyệt đã thất bại: Cloudinary trả
// secure_url nhưng file 0 byte không tồn tại — 404 ở mọi dạng URL — nên
// không dùng nữa.)
// Lưu ý: express.json() toàn cục ở app.ts chỉ parse application/json nên
// không ăn body application/pdf; express.raw() ở cấp route này là parser
// duy nhất đọc body thành Buffer.
const MAX_PDF_BYTES = 20 * 1024 * 1024; // 20MB (giới hạn file PDF giải mã)
const PDF_DATA_URL_PREFIX = "data:application/pdf;base64,";

router.post(
  "/:id/pdf",
  express.raw({ type: "application/pdf", limit: "20mb" }),
  requireAdminAuth,
  async (req, res, next) => {
  try {
    const existing = await prisma.designSample.findUnique({ where: { id: req.params.id } });
    if (!existing) {
      return res.status(404).json({ success: false, message: "Không tìm thấy mẫu thiết kế" });
    }

    // slot + fileName lấy từ query (frontend encodeURIComponent fileName).
    const slot = typeof req.query.slot === "string" ? req.query.slot : undefined;
    const fileName = typeof req.query.fileName === "string" ? req.query.fileName : undefined;

    if (typeof slot !== "string" || !(PDF_SLOTS as readonly string[]).includes(slot)) {
      return res.status(400).json({ success: false, message: "slot không hợp lệ (front / back / print / full)" });
    }
    const slotKey = slot as PdfSlotKey;

    // Body nhị phân thô đã được express.raw() đọc thành Buffer. Chặn file
    // rỗng / không phải PDF / quá lớn TRƯỚC KHI up lên Cloudinary (file
    // iCloud 0 byte trên iPhone là nguyên nhân gốc của lỗi up "thành công"
    // nhưng file không tồn tại). Kiểm tra 4 byte đầu "%PDF" để xác nhận
    // thật sự là PDF (file.type trên iPhone có thể rỗng hoặc sai).
    const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    // Helper uploadPdfDataUrl vẫn nhận data URL base64 nên dựng lại 1 lần
    // ở backend (chỉ tốn 1 lần mã hóa base64, thay vì 2 lần giải mã như
    // luồng JSON base64 cũ); tiền tố ép đúng MIME PDF.
    const normalizedFileDataUrl = PDF_DATA_URL_PREFIX + buffer.toString("base64");
    if (buffer.length === 0) {
      return res.status(400).json({
        success: false,
        message: "File rỗng, vui lòng mở file trong app Tệp để tải về đầy đủ rồi chọn lại.",
      });
    }
    if (buffer.length > MAX_PDF_BYTES) {
      return res.status(400).json({ success: false, message: "File PDF quá lớn (tối đa 20MB)." });
    }
    if (buffer.subarray(0, 4).toString("ascii") !== "%PDF") {
      return res.status(400).json({ success: false, message: "File không phải định dạng PDF." });
    }

    const name = typeof fileName === "string" && fileName.trim() ? fileName.trim() : "file.pdf";

    // Up qua backend bằng SDK; lỗi Cloudinary -> 502, message tiếng Việt
    // ngắn gọn (helper đã dịch; đây là lưới an toàn nếu message tiếng Anh
    // kỹ thuật lọt qua — không dịch 2 lần, message Việt giữ nguyên).
    let uploaded: { secure_url: string; bytes: number };
    try {
      uploaded = await uploadPdfDataUrl(normalizedFileDataUrl);
    } catch (error: any) {
      const rawMessage = String(error?.message || "");
      let message: string;
      if (/file size too large/i.test(rawMessage)) {
        message = "File quá lớn, vui lòng nén file xuống dưới 20MB rồi thử lại.";
      } else if (
        // Giữ nguyên message đã dịch rõ của helper (timeout / Cloudinary từ
        // chối kèm lý do / file quá lớn) — không dịch 2 lần, không nuốt lý do.
        rawMessage.startsWith("Up lên Cloudinary quá lâu") ||
        rawMessage.startsWith("Cloudinary không lưu được file") ||
        rawMessage.startsWith("File quá lớn")
      ) {
        message = rawMessage;
      } else {
        // Lỗi lạ chưa gặp: kèm lý do gốc để chẩn đoán được (không còn câu cũ không lý do).
        const reason = rawMessage ? rawMessage.slice(0, 200) : "lỗi không xác định";
        message = `Cloudinary không lưu được file (${reason}), vui lòng thử lại.`;
      }
      return res.status(502).json({
        success: false,
        message,
      });
    }

    // KIỂM CHỨNG: chỉ lưu khi secure_url không rỗng VÀ bytes > 0.
    if (!uploaded.secure_url || uploaded.bytes <= 0) {
      return res.status(502).json({
        success: false,
        message: "Cloudinary không lưu được file (không nhận được thông tin file trả về), vui lòng thử lại.",
      });
    }

    // Chỉ khi kiểm chứng xong mới lưu — dùng đúng helper sẵn có, giữ nguyên
    // luật tự động: đủ 4/4 -> DONE + steps 5.
    const current = serializeDesignSample(existing).pdfs;
    const merged = mergePdfs(
      { [slotKey]: { url: uploaded.secure_url, name, size: uploaded.bytes, uploadedAt: new Date().toISOString() } },
      current
    );
    const hasAllPdfs = PDF_SLOTS.every((s) => merged.urls[s]);
    const { status: finalStatus, steps: finalSteps } = resolveStatusSteps({
      clientStatus: undefined,
      clientSteps: undefined,
      hasAllPdfs,
      wasDone: existing.status === "DONE",
      currentStatus: existing.status,
      currentSteps: existing.steps,
    });

    const updated = await prisma.designSample.update({
      where: { id: req.params.id },
      data: {
        status: finalStatus,
        steps: finalSteps,
        pdfFrontUrl: merged.urls.front,
        pdfBackUrl: merged.urls.back,
        pdfPrintUrl: merged.urls.print,
        pdfFullUrl: merged.urls.full,
        pdfsJson: Object.keys(merged.meta).length ? JSON.stringify(merged.meta) : null,
      },
    });
    res.json({ success: true, data: serializeDesignSample(updated) });
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// UP PDF LỚN THEO TỪNG PHẦN (chunked upload) — cho file > 4 MB.
// Nguyên nhân gốc: 1 request up file 14,6 MB (body + up Cloudinary + lưu DB)
// vượt timeout 60 giây mặc định của iOS nên mất kết nối dù body đã gửi xong.
// Luồng mới chia file thành phần 2 MB, mỗi phần là 1 request ngắn (chỉ ghi
// đĩa, KHÔNG chạm Cloudinary/DB), rồi 1 request cuối ghép + up Cloudinary.
// Endpoint đơn POST /:id/pdf GIỮ NGUYÊN cho file ≤ 4 MB.
// ---------------------------------------------------------------------------

const CHUNK_MAX_BYTES = 3 * 1024 * 1024; // mỗi phần tối đa 3 MB (phần frontend cắt 2 MB)
const MAX_CHUNKS = 10; // tối đa 10 phần -> file tối đa 20 MB, khớp giới hạn PDF
const CHUNK_ROOT = path.join(os.tmpdir(), "madmad-pdf-chunks");
const CHUNK_STALE_MS = 2 * 60 * 60 * 1000; // thư mục phần cũ hơn 2 giờ -> rác
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface ChunkMeta {
  designId: string;
  slot: PdfSlotKey;
  fileName: string;
  totalChunks: number;
  createdAt: string;
}

function chunkDir(uploadId: string): string {
  return path.join(CHUNK_ROOT, uploadId);
}

function chunkPath(uploadId: string, chunkIndex: number): string {
  return path.join(chunkDir(uploadId), `chunk-${chunkIndex}`);
}

function parseChunkInt(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : null;
}

// Dọn lười: xóa thư mục phần cũ hơn 2 giờ trong madmad-pdf-chunks.
// Chạy nền, không chặn request; lỗi dọn không làm hỏng up.
function cleanupStaleChunkDirs(): void {
  void (async () => {
    try {
      const entries = await fs.readdir(CHUNK_ROOT, { withFileTypes: true });
      const now = Date.now();
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        try {
          const dirPath = path.join(CHUNK_ROOT, entry.name);
          const stat = await fs.stat(dirPath);
          if (now - stat.mtimeMs > CHUNK_STALE_MS) {
            await fs.rm(dirPath, { recursive: true, force: true });
          }
        } catch {
          // Bỏ qua từng thư mục lỗi, dọn tiếp thư mục khác.
        }
      }
    } catch {
      // Thư mục gốc chưa có hoặc không đọc được -> không có gì để dọn.
    }
  })();
}

// POST /api/designs/:id/pdf-chunk — Nhận 1 phần của file PDF lớn.
// Ghi chú: commit này chỉ thêm dòng chú thích để Railway deploy lại backend
// sau khi bản 027ca1c8 bị kẹt (frontend đã lên, backend chưa restart).
// Query: ?uploadId=<uuid>&chunkIndex=<0-based>&totalChunks=<n>&slot=...&fileName=...
// Header: Content-Type: application/octet-stream. Body = bytes thô của phần.
// Chỉ ghi đĩa + meta, KHÔNG chạm Cloudinary, KHÔNG chạm DB (trừ kiểm tra
// mẫu tồn tại). Trả ngay để frontend up phần tiếp theo.
router.post(
  "/:id/pdf-chunk",
  express.raw({ type: "application/octet-stream", limit: "3mb" }),
  requireAdminAuth,
  async (req, res, next) => {
    try {
      const existing = await prisma.designSample.findUnique({ where: { id: req.params.id } });
      if (!existing) {
        return res.status(404).json({ success: false, message: "Không tìm thấy mẫu thiết kế" });
      }

      const uploadId = typeof req.query.uploadId === "string" ? req.query.uploadId : "";
      const totalChunks = parseChunkInt(req.query.totalChunks);
      const chunkIndex = parseChunkInt(req.query.chunkIndex);
      const slot = typeof req.query.slot === "string" ? req.query.slot : undefined;
      const fileName = typeof req.query.fileName === "string" ? req.query.fileName : undefined;

      if (!UUID_REGEX.test(uploadId)) {
        return res.status(400).json({ success: false, message: "uploadId không hợp lệ." });
      }
      if (totalChunks === null || totalChunks < 1 || totalChunks > MAX_CHUNKS) {
        return res.status(400).json({ success: false, message: "totalChunks không hợp lệ (tối đa 10 phần)." });
      }
      if (chunkIndex === null || chunkIndex < 0 || chunkIndex > totalChunks - 1) {
        return res.status(400).json({ success: false, message: "chunkIndex không hợp lệ." });
      }
      if (typeof slot !== "string" || !(PDF_SLOTS as readonly string[]).includes(slot)) {
        return res.status(400).json({ success: false, message: "slot không hợp lệ (front / back / print / full)" });
      }
      if (typeof fileName !== "string" || !fileName.trim()) {
        return res.status(400).json({ success: false, message: "Thiếu tên file (fileName)." });
      }

      const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (buffer.length === 0) {
        return res.status(400).json({ success: false, message: "Phần tải lên rỗng, vui lòng thử lại." });
      }
      if (buffer.length > CHUNK_MAX_BYTES) {
        return res.status(400).json({ success: false, message: "Phần tải lên quá lớn (tối đa 3MB)." });
      }

      const dir = chunkDir(uploadId);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(chunkPath(uploadId, chunkIndex), buffer);
      const meta: ChunkMeta = {
        designId: req.params.id,
        slot: slot as PdfSlotKey,
        fileName: fileName.trim(),
        totalChunks,
        createdAt: new Date().toISOString(),
      };
      await fs.writeFile(path.join(dir, "meta.json"), JSON.stringify(meta));

      // Dọn rác nền, không chờ (không chặn response của phần này).
      cleanupStaleChunkDirs();

      res.json({
        success: true,
        data: { uploadId, chunkIndex, totalChunks, receivedBytes: buffer.length },
      });
    } catch (error) {
      next(error);
    }
  }
);

// POST /api/designs/:id/pdf-complete — Ghép các phần + up Cloudinary + lưu DB.
// Body JSON: {uploadId, slot, fileName}. Đây là request duy nhất trong luồng
// từng phần chạm Cloudinary/DB; upload lên Cloudinary được bọc timeout
// 50 giây trong helper uploadPdfFile nên server luôn trả lời thay vì treo.
router.post("/:id/pdf-complete", requireAdminAuth, async (req, res, next) => {
  const { uploadId, slot, fileName } = req.body ?? {};
  const dir = typeof uploadId === "string" && UUID_REGEX.test(uploadId) ? chunkDir(uploadId) : "";
  const mergedTmpPath = path.join(os.tmpdir(), `madmad-pdf-merged-${crypto.randomUUID()}.pdf`);
  try {
    const existing = await prisma.designSample.findUnique({ where: { id: req.params.id } });
    if (!existing) {
      return res.status(404).json({ success: false, message: "Không tìm thấy mẫu thiết kế" });
    }

    if (typeof uploadId !== "string" || !UUID_REGEX.test(uploadId)) {
      return res.status(400).json({ success: false, message: "uploadId không hợp lệ." });
    }
    if (typeof slot !== "string" || !(PDF_SLOTS as readonly string[]).includes(slot)) {
      return res.status(400).json({ success: false, message: "slot không hợp lệ (front / back / print / full)" });
    }
    if (typeof fileName !== "string" || !fileName.trim()) {
      return res.status(400).json({ success: false, message: "Thiếu tên file (fileName)." });
    }
    const slotKey = slot as PdfSlotKey;

    // Đọc meta đã ghi lúc nhận phần (lấy totalChunks + đối chiếu mẫu/slot).
    let meta: ChunkMeta | null = null;
    try {
      const rawMeta = await fs.readFile(path.join(dir, "meta.json"), "utf-8");
      const parsed = JSON.parse(rawMeta);
      if (parsed && typeof parsed === "object" && Number.isInteger(parsed.totalChunks)) {
        meta = parsed as ChunkMeta;
      }
    } catch {
      meta = null;
    }
    if (!meta) {
      return res.status(400).json({
        success: false,
        message: "Không tìm thấy các phần đã tải lên, vui lòng tải lại file.",
      });
    }
    if (meta.designId !== req.params.id || meta.slot !== slotKey) {
      return res.status(400).json({
        success: false,
        message: "Thông tin tải lên không khớp, vui lòng tải lại file.",
      });
    }
    const { totalChunks } = meta;

    // Kiểm tra đủ mọi phần 0..totalChunks-1, thiếu phần nào nêu rõ số phần.
    const missing: number[] = [];
    for (let i = 0; i < totalChunks; i++) {
      try {
        await fs.stat(chunkPath(uploadId, i));
      } catch {
        missing.push(i);
      }
    }
    if (missing.length > 0) {
      const message =
        missing.length === 1
          ? `Thiếu phần ${missing[0] + 1}/${totalChunks}, vui lòng tải lại file.`
          : `Thiếu các phần ${missing.map((i) => i + 1).join(", ")}/${totalChunks}, vui lòng tải lại file.`;
      return res.status(400).json({ success: false, message });
    }

    // Ghép các phần theo đúng thứ tự vào 1 file tạm duy nhất.
    const parts: Buffer[] = [];
    for (let i = 0; i < totalChunks; i++) {
      parts.push(await fs.readFile(chunkPath(uploadId, i)));
    }
    const buffer = Buffer.concat(parts);
    if (buffer.length === 0) {
      return res.status(400).json({
        success: false,
        message: "File rỗng, vui lòng mở file trong app Tệp để tải về đầy đủ rồi chọn lại.",
      });
    }
    if (buffer.length > MAX_PDF_BYTES) {
      return res.status(400).json({ success: false, message: "File PDF quá lớn (tối đa 20MB)." });
    }
    if (buffer.subarray(0, 4).toString("ascii") !== "%PDF") {
      return res.status(400).json({ success: false, message: "File không phải định dạng PDF." });
    }
    await fs.writeFile(mergedTmpPath, buffer);

    const name = fileName.trim();

    // Up qua backend bằng SDK từ file tạm (không vòng base64 thừa); lỗi
    // Cloudinary -> 502, message tiếng Việt (helper đã dịch; lưới an toàn
    // nếu message tiếng Anh kỹ thuật lọt qua — không dịch 2 lần).
    let uploaded: { secure_url: string; bytes: number };
    try {
      uploaded = await uploadPdfFile(mergedTmpPath);
    } catch (error: any) {
      const rawMessage = String(error?.message || "");
      let message: string;
      if (/file size too large/i.test(rawMessage)) {
        message = "File quá lớn, vui lòng nén file xuống dưới 20MB rồi thử lại.";
      } else if (
        // Giữ nguyên message đã dịch rõ của helper: timeout quá 50 giây,
        // Cloudinary từ chối kèm lý do, file quá lớn — để phân biệt được
        // nguyên nhân thật thay vì chung 1 câu.
        rawMessage.startsWith("Up lên Cloudinary quá lâu") ||
        rawMessage.startsWith("Cloudinary không lưu được file") ||
        rawMessage.startsWith("File quá lớn")
      ) {
        message = rawMessage;
      } else {
        // Lỗi lạ chưa gặp: kèm lý do gốc để chẩn đoán được (không còn câu cũ không lý do).
        const reason = rawMessage ? rawMessage.slice(0, 200) : "lỗi không xác định";
        message = `Cloudinary không lưu được file (${reason}), vui lòng thử lại.`;
      }
      return res.status(502).json({ success: false, message });
    }

    // KIỂM CHỨNG: chỉ lưu khi secure_url không rỗng VÀ bytes > 0.
    if (!uploaded.secure_url || uploaded.bytes <= 0) {
      return res.status(502).json({
        success: false,
        message: "Cloudinary không lưu được file (không nhận được thông tin file trả về), vui lòng thử lại.",
      });
    }

    // Chỉ khi kiểm chứng xong mới lưu — dùng đúng helper sẵn có, giữ nguyên
    // luật tự động: đủ 4/4 -> DONE + steps 5.
    const current = serializeDesignSample(existing).pdfs;
    const merged = mergePdfs(
      { [slotKey]: { url: uploaded.secure_url, name, size: uploaded.bytes, uploadedAt: new Date().toISOString() } },
      current
    );
    const hasAllPdfs = PDF_SLOTS.every((s) => merged.urls[s]);
    const { status: finalStatus, steps: finalSteps } = resolveStatusSteps({
      clientStatus: undefined,
      clientSteps: undefined,
      hasAllPdfs,
      wasDone: existing.status === "DONE",
      currentStatus: existing.status,
      currentSteps: existing.steps,
    });

    const updated = await prisma.designSample.update({
      where: { id: req.params.id },
      data: {
        status: finalStatus,
        steps: finalSteps,
        pdfFrontUrl: merged.urls.front,
        pdfBackUrl: merged.urls.back,
        pdfPrintUrl: merged.urls.print,
        pdfFullUrl: merged.urls.full,
        pdfsJson: Object.keys(merged.meta).length ? JSON.stringify(merged.meta) : null,
      },
    });
    // Thành công mới xóa thư mục phần, và xóa TRƯỚC khi trả response để
    // client không thấy thư mục còn sót. Lỗi 400 thiếu phần / 502 Cloudinary
    // đều GIỮ lại các phần để frontend chỉ up bù phần thiếu / gọi lại
    // complete mà không up lại cả file (xóa trong finally mọi lỗi sẽ phá
    // vòng retry đó — đã bắt được bằng test).
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    res.json({ success: true, data: serializeDesignSample(updated) });
  } catch (error) {
    next(error);
  } finally {
    // File tạm đã ghép luôn xóa, kể cả khi lỗi giữa chừng.
    await fs.unlink(mergedTmpPath).catch(() => {});
  }
});

// DELETE /api/designs/:id — Xóa mẫu
router.delete("/:id", requireAdminAuth, async (req, res, next) => {
  try {
    const existing = await prisma.designSample.findUnique({ where: { id: req.params.id } });
    if (!existing) {
      return res.status(404).json({ success: false, message: "Không tìm thấy mẫu thiết kế" });
    }
    await prisma.designSample.delete({ where: { id: req.params.id } });
    res.json({ success: true, message: "Đã xóa mẫu thiết kế", data: { id: req.params.id } });
  } catch (error) {
    next(error);
  }
});

export default router;
