import { v2 as cloudinary, type UploadApiResponse } from "cloudinary";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { prisma } from "../config/prisma";

// Cấu hình Cloudinary sử dụng biến môi trường
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

/**
 * Tạo chữ ký tải lên trực tiếp (signed upload) cho frontend.
 * CHỈ ký tham số bằng api_secret ở máy chủ — api_secret KHÔNG bao giờ rời máy chủ.
 * Frontend dùng chữ ký này để tải file thẳng lên Cloudinary, không qua backend.
 * Trả về cloud_name / api_key (không phải secret) + timestamp + signature + folder.
 */
export function createUploadSignature(
  folder = "madmad-products",
  options?: { resourceType?: "image" | "raw" }
) {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
  const apiKey = process.env.CLOUDINARY_API_KEY;
  const apiSecret = process.env.CLOUDINARY_API_SECRET;
  if (!cloudName || !apiKey || !apiSecret) {
    throw new Error("Cloudinary chưa được cấu hình (thiếu CLOUDINARY_CLOUD_NAME / API_KEY / API_SECRET).");
  }
  const timestamp = Math.round(Date.now() / 1000);
  // Mặc định "image" giữ nguyên hành vi ký ảnh cũ. "raw" dùng cho PDF thiết kế.
  // resource_type KHÔNG được đưa vào params ký: Cloudinary tính chữ ký chỉ trên
  // timestamp + folder (chuỗi ký là "folder=...&timestamp=..."), vì resource_type
  // đã nằm trong upload_url (https://api.cloudinary.com/v1_1/<cloud>/raw/upload).
  // Đưa resource_type vào params ký sẽ làm chữ ký lệch và Cloudinary báo
  // "Invalid Signature" khi up PDF.
  const resourceType = options?.resourceType === "raw" ? "raw" : "image";
  const paramsToSign: Record<string, string | number> = { timestamp, folder };
  const signature = cloudinary.utils.api_sign_request(paramsToSign, apiSecret);
  return {
    cloud_name: cloudName,
    api_key: apiKey,
    timestamp,
    signature,
    folder,
    ...(resourceType === "raw" ? { resource_type: "raw" as const } : {}),
    upload_url: `https://api.cloudinary.com/v1_1/${cloudName}/${resourceType}/upload`,
  };
}

/**
 * Tải ảnh hoặc video (dạng Base64 hoặc URL trực tiếp) lên Cloudinary.
 * Trả về link URL bảo mật (secure_url) từ Cloudinary CDN.
 * Nếu đã là URL sẵn (bắt đầu bằng http/https), giữ nguyên.
 */
export async function uploadToCloudinary(imageStr: string): Promise<string> {

  if (!imageStr) return "";

  // Nếu đã là URL Cloudinary, trả về nguyên trạng
  if (imageStr.startsWith("http://") || imageStr.startsWith("https://")) {
    console.log(`☁️  [CLOUDINARY] Media đã là URL CDN, giữ nguyên.`);
    return imageStr;
  }

  const isVideo = imageStr.startsWith("data:video/");

  // Nếu không phải dạng data URL Base64 (ảnh hoặc video), giữ nguyên
  if (!imageStr.startsWith("data:image/") && !isVideo) {
    return imageStr;
  }

  const originalKB = Math.round(imageStr.length / 1024);
  console.log(`☁️  [CLOUDINARY] Phát hiện ${isVideo ? "video" : "ảnh"} Base64 (~${originalKB} KB), đang upload lên CDN...`);

  try {
    const result = await cloudinary.uploader.upload(imageStr, {
      folder: isVideo ? "madmad-hero-videos" : "madmad-products",
      resource_type: isVideo ? "video" : "image",
    });
    const savedKB = originalKB - Math.round((result.bytes || 0) / 1024);
    console.log(`✅ [CLOUDINARY] Upload thành công! URL: ${result.secure_url.substring(0, 60)}...`);
    console.log(`   Dung lượng gốc: ~${originalKB} KB → Trên CDN: ${Math.round((result.bytes || 0) / 1024)} KB (tiết kiệm ~${savedKB} KB)`);
    
    // Lưu log vào database để xem trên xem-log.cjs
    prisma.systemLog.create({
      data: {
        level: "success",
        source: "backend",
        message: `☁️ [CLOUDINARY] Upload thành công ảnh Base64 (~${originalKB} KB) -> CDN: ${Math.round((result.bytes || 0) / 1024)} KB (tiết kiệm ~${savedKB} KB)`,
        details: JSON.stringify({ url: result.secure_url, bytes: result.bytes }),
      }
    }).catch(() => {});

    return result.secure_url;
  } catch (error: any) {
    console.error(`❌ [CLOUDINARY ERROR] Không thể tải ảnh lên: ${error.message || error}`);
    console.error(`   Nguyên nhân có thể: Sai credentials hoặc mất kết nối mạng.`);
    
    // Lưu log lỗi vào database để xem trên xem-log.cjs
    prisma.systemLog.create({
      data: {
        level: "error",
        source: "backend",
        message: `❌ [CLOUDINARY ERROR] Lỗi upload ảnh: ${error.message || error}`,
        details: JSON.stringify({ error: error.message || String(error) }),
      }
    }).catch(() => {});

    return imageStr;
  }
}

/**
 * Upload file PDF (data URL base64) lên Cloudinary QUA BACKEND.
 * Dùng cho trang admin "Quản lý mẫu thiết kế": frontend gửi fileDataUrl về
 * backend, backend tự up lên Cloudinary bằng SDK rồi kiểm chứng trước khi lưu.
 * Khác uploadToCloudinary (nuốt lỗi, trả lại input khi lỗi), hàm này THROW lỗi
 * rõ ràng khi Cloudinary lỗi hoặc không trả secure_url — caller phải bắt và
 * trả 502, TUYỆT ĐỐI không lưu URL khi chưa chắc file tồn tại trên Cloudinary.
 *
 * Up theo từng phần (chunked) bằng upload_large: upload 1 lần của Cloudinary
 * giới hạn 10 MB, file PDF tới 20 MB sẽ bị từ chối ("File size too large").
 * upload_large không chắc nhận data URL base64 nên helper giải mã ra Buffer,
 * ghi file tạm duy nhất trong os.tmpdir() rồi up từ đường dẫn file tạm, và
 * XÓA file tạm trong finally (kể cả khi up lỗi) để không rò rỉ đĩa.
 * Lỗi trả về đã dịch sang tiếng Việt ngắn gọn, không lộ message kỹ thuật.
 */
const PDF_CHUNK_SIZE = 6 * 1024 * 1024; // 6 MB / phần
const PDF_UPLOAD_TIMEOUT_MS = 50 * 1000; // 50 giây — ngắn hơn timeout 60 giây mặc định của iOS

/**
 * Upload 1 file PDF ĐÃ NẰM TRÊN ĐĨA (đường dẫn file tạm) lên Cloudinary.
 * Dùng cho luồng up từng phần: endpoint pdf-complete ghép các phần thành 1
 * file tạm rồi gọi hàm này — tránh vòng base64 thừa của uploadPdfDataUrl.
 * KHÔNG xóa file tạm: caller tự dọn trong finally của mình.
 *
 * LƯỚI AN TOÀN TIMEOUT: bọc upload_large trong Promise.race với timeout
 * 50 giây. Nếu upload_large treo thật (chưa từng chứng minh thành công
 * đầu-cuối ngoài production), server vẫn trả lời lỗi rõ ràng thay vì treo
 * mãi tới khi iOS cắt kết nối. Lưu ý: timeout chỉ dừng việc CHỜ ở server,
 * request upload_large nền (nếu có) vẫn có thể chạy tiếp trên Cloudinary.
 * Lỗi trả về đã dịch sang tiếng Việt ngắn gọn, giống uploadPdfDataUrl.
 */
export async function uploadPdfFile(tmpPath: string): Promise<{ secure_url: string; bytes: number }> {
  if (!tmpPath || typeof tmpPath !== "string") {
    throw new Error("Thiếu đường dẫn file PDF.");
  }
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    // CHÚ Ý — upload_large với file local TRẢ VỀ STREAM, KHÔNG PHẢI Promise
    // (SDK Cloudinary v2: chỉ URL remote mới trả Promise; file local trả
    // UploadStream). await trực tiếp sẽ nhận ngay stream, secure_url
    // undefined, luôn lỗi "Cloudinary không lưu được file" dù up nền vẫn
    // đang chạy — đây chính là lỗi Tài gặp 13:29 (đã kiểm chứng bằng test
    // thật với SDK: upload_large trả Chunkable stream, await trả lại chính
    // stream đó, secure_url undefined). Phải truyền callback rồi bọc thành
    // Promise thì mới nhận được kết quả (callback đã kiểm chứng là có chạy).
    const uploadPromise = new Promise<UploadApiResponse>((resolve, reject) => {
      cloudinary.uploader.upload_large(
        tmpPath,
        {
          folder: "madmad-designs",
          resource_type: "raw",
          chunk_size: PDF_CHUNK_SIZE,
        },
        (error, result) => {
          if (error) {
            reject(error);
          } else if (!result) {
            reject(new Error("Cloudinary không trả kết quả."));
          } else {
            resolve(result);
          }
        }
      );
    });
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => reject(new Error("UPLOAD_TIMEOUT")), PDF_UPLOAD_TIMEOUT_MS);
    });
    const result = await Promise.race([uploadPromise, timeoutPromise]);
    if (!result || typeof result.secure_url !== "string" || !result.secure_url) {
      throw new Error("Cloudinary không lưu được file, vui lòng thử lại.");
    }
    return {
      secure_url: result.secure_url,
      bytes: typeof result.bytes === "number" ? result.bytes : 0,
    };
  } catch (error: any) {
    const rawMessage = String(error?.message || error || "");
    // Timeout là 1 nguyên nhân RIÊNG, báo rõ để phân biệt với Cloudinary
    // từ chối thật (trước đây cả 2 đều chung 1 câu nên không chẩn đoán được).
    if (rawMessage === "UPLOAD_TIMEOUT") {
      throw new Error("Up lên Cloudinary quá lâu (quá 50 giây), vui lòng thử lại.");
    }
    if (/file size too large/i.test(rawMessage)) {
      throw new Error("File quá lớn, vui lòng nén file xuống dưới 20MB rồi thử lại.");
    }
    if (
      rawMessage === "File quá lớn, vui lòng nén file xuống dưới 20MB rồi thử lại." ||
      rawMessage === "Up lên Cloudinary quá lâu (quá 50 giây), vui lòng thử lại." ||
      rawMessage === "Cloudinary không lưu được file, vui lòng thử lại."
    ) {
      throw error;
    }
    // Lỗi thật từ Cloudinary: kèm lý do ngắn gọn để phân biệt với timeout.
    // Message của Cloudinary chỉ nêu lý do lỗi, không chứa secret.
    const reason = rawMessage.slice(0, 200);
    throw new Error(`Cloudinary không lưu được file (${reason}), vui lòng thử lại.`);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

export async function uploadPdfDataUrl(fileDataUrl: string): Promise<{ secure_url: string; bytes: number }> {
  if (!fileDataUrl || typeof fileDataUrl !== "string") {
    throw new Error("Thiếu dữ liệu file PDF.");
  }
  const base64MarkerIndex = fileDataUrl.indexOf(";base64,");
  if (base64MarkerIndex === -1) {
    throw new Error("Dữ liệu file PDF không đúng định dạng base64.");
  }
  const buffer = Buffer.from(fileDataUrl.slice(base64MarkerIndex + ";base64,".length), "base64");
  if (buffer.length === 0) {
    throw new Error("Thiếu dữ liệu file PDF.");
  }
  const tmpPath = path.join(os.tmpdir(), `madmad-pdf-${crypto.randomUUID()}.pdf`);
  try {
    await fs.writeFile(tmpPath, buffer);
    let result;
    try {
      result = await cloudinary.uploader.upload_large(tmpPath, {
        folder: "madmad-designs",
        resource_type: "raw",
        chunk_size: PDF_CHUNK_SIZE,
      });
    } catch (error: any) {
      // Dịch lỗi Cloudinary sang tiếng Việt, không lộ message kỹ thuật.
      const rawMessage = String(error?.message || error || "");
      if (/file size too large/i.test(rawMessage)) {
        throw new Error("File quá lớn, vui lòng nén file xuống dưới 20MB rồi thử lại.");
      }
      throw new Error("Cloudinary không lưu được file, vui lòng thử lại.");
    }
    if (!result || typeof result.secure_url !== "string" || !result.secure_url) {
      throw new Error("Cloudinary không lưu được file, vui lòng thử lại.");
    }
    return {
      secure_url: result.secure_url,
      bytes: typeof result.bytes === "number" ? result.bytes : 0,
    };
  } finally {
    // Luôn dọn file tạm, kể cả khi ghi file hoặc up lỗi.
    await fs.unlink(tmpPath).catch(() => {});
  }
}


