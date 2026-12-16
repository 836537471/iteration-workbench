import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function isPngFile(filePath) {
  try {
    const buf = readFileSync(filePath);
    return buf.length >= 8 && buf.subarray(0, 8).equals(PNG_MAGIC);
  } catch {
    return false;
  }
}

const JXA_COPY_IMAGE = `
ObjC.import("AppKit");
function run(argv) {
  const filePath = argv[0];
  const isRawPng = argv[1] === "1";
  let pngData = null;
  let rep = null;
  if (isRawPng) {
    pngData = $.NSData.dataWithContentsOfFile(filePath);
    if (!pngData || Number(pngData.length) === 0) {
      throw new Error("无法读取 PNG 文件数据");
    }
    rep = $.NSBitmapImageRep.imageRepWithData(pngData);
  }
  if (!rep || !rep.js) {
    const img = $.NSImage.alloc.initWithContentsOfFile(filePath);
    if (!img || !img.js) {
      throw new Error("无法解析图片文件（仅支持 PNG/JPG/WebP/TIFF 等常见格式）");
    }
    const tiff = img.TIFFRepresentation;
    rep = $.NSBitmapImageRep.imageRepWithData(tiff);
    if (!rep || !rep.js) {
      throw new Error("图片转码失败");
    }
    pngData = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
  }
  if (!pngData || Number(pngData.length) === 0) {
    throw new Error("生成 PNG 剪贴板数据失败");
  }
  const pb = $.NSPasteboard.generalPasteboard;
  pb.clearContents;
  const ok = pb.setDataForType(pngData, $.NSPasteboardTypePNG);
  const readBack = pb.dataForType($.NSPasteboardTypePNG);
  const bytes = readBack && readBack.js ? Number(readBack.length) : 0;
  if (!ok || bytes === 0) {
    throw new Error("写入 macOS 系统剪贴板后校验为空");
  }
  return JSON.stringify({
    ok: true,
    bytes: bytes,
    width: Number(rep.pixelsWide),
    height: Number(rep.pixelsHigh),
  });
}
`;

const JXA_MERGE_IMAGES = `
ObjC.import("AppKit");
function run(argv) {
  const outputPath = argv[0];
  const inputPaths = argv.slice(1);
  if (inputPaths.length === 0) throw new Error("至少需要一张图片");
  const reps = [];
  let maxW = 0;
  let totalH = 0;
  const gap = 16;
  for (let i = 0; i < inputPaths.length; i++) {
    const img = $.NSImage.alloc.initWithContentsOfFile(inputPaths[i]);
    if (!img || !img.js) throw new Error("无法读取图片: " + inputPaths[i]);
    const rep = $.NSBitmapImageRep.imageRepWithData(img.TIFFRepresentation);
    if (!rep || !rep.js) throw new Error("无法解码图片: " + inputPaths[i]);
    const w = Number(rep.pixelsWide);
    const h = Number(rep.pixelsHigh);
    if (w <= 0 || h <= 0) throw new Error("图片尺寸异常: " + inputPaths[i]);
    reps.push({ img, w, h });
    if (w > maxW) maxW = w;
    totalH += h + (i > 0 ? gap : 0);
  }
  const canvas = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(
    null, maxW, totalH, 8, 4, true, false, $.NSCalibratedRGBColorSpace, 0, 0
  );
  const ctx = $.NSGraphicsContext.graphicsContextWithBitmapImageRep(canvas);
  $.NSGraphicsContext.saveGraphicsState;
  $.NSGraphicsContext.setCurrentContext(ctx);
  $.NSColor.colorWithCalibratedRedGreenBlueAlpha(0.95, 0.96, 0.98, 1.0).setFill;
  $.NSRectFill($.NSMakeRect(0, 0, maxW, totalH));
  let y = totalH;
  for (let i = 0; i < reps.length; i++) {
    const item = reps[i];
    y -= item.h;
    const x = Math.floor((maxW - item.w) / 2);
    item.img.drawInRectFromRectOperationFraction(
      $.NSMakeRect(x, y, item.w, item.h),
      $.NSZeroRect,
      $.NSCompositingOperationSourceOver,
      1.0
    );
    y -= gap;
  }
  $.NSGraphicsContext.restoreGraphicsState;
  const pngData = canvas.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
  if (!pngData || Number(pngData.length) === 0) throw new Error("拼接图片导出 PNG 失败");
  const written = pngData.writeToFileAtomically(outputPath, true);
  if (!written) throw new Error("写入拼接图片文件失败: " + outputPath);
  return JSON.stringify({
    ok: true,
    outputPath: outputPath,
    bytes: Number(pngData.length),
    width: maxW,
    height: totalH,
    count: reps.length,
  });
}
`;

export function copyImageToClipboard(imagePath, { platform = process.platform, execFileFn = execFileSync } = {}) {
  const absPath = resolve(String(imagePath || '').trim());
  if (!imagePath || !existsSync(absPath)) {
    throw new Error(`找不到图片文件：${absPath}`);
  }
  const stat = statSync(absPath);
  if (!stat.isFile() || stat.size === 0) {
    throw new Error(`图片文件无效或为空：${absPath}`);
  }
  if (platform !== 'darwin') {
    throw new Error(`当前平台（${platform}）暂不支持 macOS AppKit 剪贴板写图。`);
  }
  const rawPngFlag = isPngFile(absPath) ? '1' : '0';
  const stdout = execFileFn(
    'osascript',
    ['-l', 'JavaScript', '-e', JXA_COPY_IMAGE, absPath, rawPngFlag],
    { encoding: 'utf8', timeout: 15000 }
  );
  const parsed = JSON.parse(String(stdout || '').trim());
  if (!parsed?.ok || !parsed.bytes) {
    throw new Error('图片写入系统剪贴板失败。');
  }
  return {
    ok: true,
    path: absPath,
    bytes: parsed.bytes,
    width: parsed.width,
    height: parsed.height,
    format: 'image/png',
    platform,
  };
}

export function mergeImagesVertically(imagePaths, outputPath, { platform = process.platform, execFileFn = execFileSync } = {}) {
  if (!Array.isArray(imagePaths) || imagePaths.length === 0) {
    throw new Error('至少需要提供一张图片进行拼接。');
  }
  if (platform !== 'darwin') {
    throw new Error(`当前平台（${platform}）暂不支持 macOS AppKit 图片拼接。`);
  }
  const absInputs = imagePaths.map((item) => {
    const abs = resolve(String(item || '').trim());
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      throw new Error(`找不到待拼接图片：${abs}`);
    }
    return abs;
  });
  const absOut = resolve(String(outputPath || '').trim());
  const stdout = execFileFn(
    'osascript',
    ['-l', 'JavaScript', '-e', JXA_MERGE_IMAGES, absOut, ...absInputs],
    { encoding: 'utf8', timeout: 20000 }
  );
  const parsed = JSON.parse(String(stdout || '').trim());
  if (!parsed?.ok) {
    throw new Error('竖向拼接图片失败。');
  }
  return parsed;
}
