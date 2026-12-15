import Taro from "@tarojs/taro"
import { isSelfhost, supabase } from "@/supabase/client"
import { abortResizeBatch, resizeImageByCanvas, resizeImagesByCanvas } from "./image-resizer"
import { THUMB_MAX_SIDE, THUMB_QUALITY, thumbPathForStoragePath } from "./thumb-path"
import { logDbg, logWarn, logErr } from './logger';

/**
 * MIME type mappings for common file extensions
 */
export const MIME_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  zip: 'application/zip',
  rar: 'application/x-rar-compressed',
  '7z': 'application/x-7z-compressed',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
  avi: 'video/x-msvideo',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  // m4a：微信小程序 RecorderManager format='m4a' 的产物（AAC-LC），语音消息走这个扩展名
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  json: 'application/json',
  xml: 'application/xml',
  csv: 'text/csv',
} as const

/**
 * File input type for WeChat MiniProgram
 */
export interface MiniProgramFileInput {
  name: string
  type: string
  size: number
  tempFilePath: string
}

/**
 * Options for selecting media files
 */
export interface SelectMediaOptions {
  /** Maximum number of files to select */
  count?: number
  /** Media types to select */
  mediaType?: ('image' | 'video' | 'mix')[]
  /** Source type for file selection */
  sourceType?: ('album' | 'camera')[]
  /** Maximum video duration in seconds (MiniProgram only) */
  maxDuration?: number
  /** Camera mode (MiniProgram only) */
  camera?: 'back' | 'front'
}

/**
 * Options for selecting message files
 */
export interface SelectMessageFileOptions {
  /** Maximum number of files to select */
  count?: number
  /** File type filter */
  type?: 'all' | 'video' | 'image' | 'file'
  /** File extensions to allow */
  extension?: string[]
}

/** File upload configuration options */
export interface FileInputOptions {
  bucket: string
  userId?: string
  /** 指定存储路径（默认自动生成时间戳文件名）；用于自愈等需要可识别前缀的场景 */
  overridePath?: string
}

/** Supported file data types */
export type FileBody =
  | ArrayBuffer
  | ArrayBufferView
  | Buffer
  | File
  | string

/** File input type (MiniProgram or Web) */
export type FileInput = MiniProgramFileInput | File

/**
 * Generate unique storage file name
 */
export function generateFileName(ext: string): string {
  const timestamp = Date.now()
  const random = Math.random().toString(36).substring(2, 8)
  return `${timestamp}-${random}.${ext}`
}

/**
 * Get MIME type for a file extension
 */
export function getMimeType(ext: string): string {
  return MIME_TYPES[ext.toLowerCase()] || 'application/octet-stream'
}

/**
 * 媒体公开地址的唯一生成口：按当前后端拼 media_url / 头像 URL。
 *  - legacy：真 Supabase storage 的 getPublicUrl →
 *    `${supabaseUrl}/storage/v1/object/public/{bucket}/{path}`（与历史手拼串一致）
 *  - selfhost：适配器 getPublicUrl → `${apiBase}/api/storage/public/{bucket}/{path}`，
 *    与后端实际服务的 /api/storage/public/* 对齐（旧手拼串在 selfhost 下必 404）
 * 历史消息里已存的绝对 URL 不受影响，读取侧原样使用（双读兼容）。
 */
export function publicMediaUrl(bucket: string, path: string): string {
  return supabase.storage.from(bucket).getPublicUrl(path).data?.publicUrl || ''
}

/**
 * 上传文件到当前后端的 storage 桶（legacy 真 Supabase / selfhost 适配器同接口）。
 *
 * 返回契约（调用方据此拼 media_url，勿改）：`{ success, data: { path } }`，
 * path 必须是**相对路径、不带桶前缀**。各实现返回形态不一，在此归一化：
 *  - supabase-wechat-js（小程序）：data.path = cleanPath（相对）
 *  - supabase-js（H5）：data = { id, path: 相对, fullPath: 桶/相对 }
 *  - selfhost 适配器：data.path 为服务端落点相对路径（可能带 <uid>/ 前缀）
 * 统一取 data.path、剥掉可能的 `${bucket}/` 前缀，缺失时兜底 storageName。
 *
 * ⚠️ 小程序端 supabase-wechat-js 走 multipart，按扩展名查 mime、忽略
 * contentType 选项，且其 mime 表无 .m4a —— 语音可能以 octet-stream 落桶，
 * 播放/ASR 是否受影响需真机验证（H5/selfhost 则按 contentType 落桶）。
 */
export async function uploadToSupabase(
  file: FileInput,
  options: FileInputOptions
): Promise<
  | { success: true; data: { path: string }; error?: undefined }
  | { success: false; data?: undefined; error: string }
> {
  try {
    const { bucket, overridePath } = options

    // Generate storage path（overridePath 用于自愈等需要可识别前缀的场景）
    // ⚠️ 必须先剥查询串再取后缀：带 ?token= 的路径 split('.').pop() 会得到 "pdf?token=..."
    // 这种脏扩展名，Content-Type 与存储路径都会被污染。
    const cleanName = String(file?.name || '').split(/[?#]/)[0]
    const ext = cleanName.split('.').pop() || 'file'
    const storageName = overridePath || generateFileName(ext)
    const contentType = file.type || getMimeType(ext)

    let arrayBuffer: ArrayBuffer
    if (Taro.getEnv() === Taro.ENV_TYPE.WEAPP) {
      const tempFilePath = (file as MiniProgramFileInput).tempFilePath
      logDbg(`[upload] 📤 小程序上传开始 bucket=${bucket} name=${storageName} mime=${contentType} src=${String(tempFilePath).slice(0, 90)}`);
      const fs = Taro.getFileSystemManager()
      arrayBuffer = await new Promise<ArrayBuffer>((resolve, reject) => {
        fs.readFile({
          filePath: tempFilePath,
          success: (res) => resolve(res.data as ArrayBuffer),
          fail: (err) => reject(err),
        })
      })
      logDbg(`[upload] 📤 已读取字节 ${arrayBuffer?.byteLength ?? 0} bytes`);
    } else {
      arrayBuffer = await (file as File).arrayBuffer()
    }

    const { data, error } = await supabase.storage
      .from(bucket)
      .upload(storageName, arrayBuffer, { contentType, upsert: false })
    if (error) {
      logErr('[upload] ❌ storage.upload 失败:', error);
      const msg = (error as any)?.message || (error as any)?.errMsg || '上传失败'
      return { success: false, error: String(msg) }
    }
    const rawPath = String((data as any)?.path || storageName).replace(/^\/+/, '')
    const path = rawPath.startsWith(`${bucket}/`) ? rawPath.slice(bucket.length + 1) : rawPath
    logDbg(`[upload] ✅ 上传成功 bucket=${bucket} path=${path}`);
    return { success: true, data: { path } }
  } catch (error: any) {
    logErr('Upload error:', error)
    return {
      success: false,
      error: error.message || error.errMsg || 'Upload failed',
    }
  }
}

/** 压缩后体积校验阈值：新文件 ≥ 原文件的 80% 视为「没真的压下去」 */
const COMPRESS_NOOP_RATIO = 0.8;

/** 读取小程序临时文件的真实字节大小（失败返回 0） */
async function statMpSize(path: string): Promise<number> {
  try {
    const st: any = await new Promise((resolve) =>
      Taro.getFileSystemManager().stat({ path, success: resolve, fail: () => resolve(null) } as any),
    );
    return st?.stats?.size ?? st?.size ?? 0;
  } catch {
    return 0;
  }
}

/**
 * 图片压缩：把大图（手机直传常为几 MB）压成小 JPEG 再上传。
 * 小程序端走 canvas 离屏缩放（lib/image-resizer）——真机日志实测部分基础库
 * 不提供 Taro.resizeImage，canvas 是稳定可用的兜底能力；
 * H5 端用 canvas toBlob。
 *
 * ⚠️ resizeImage/canvas 都存在「静默无效」情况（返回成功但产物体积≈原图），
 * 曾导致 av400- 前缀的头像实际仍是 11.8MB 原图 —— 因此必须比对前后体积，
 * 压不动就抛错让调用方走回退，绝不能把未压缩的原图当压缩结果上传。
 */
export async function compressImageFile(
  file: MiniProgramFileInput | File,
  target: { maxSide: number; quality?: number } = { maxSide: 500, quality: 0.82 },
): Promise<MiniProgramFileInput | File> {
  const isMp = Taro.getEnv() === Taro.ENV_TYPE.WEAPP
  try {
    if (isMp) {
      const mp = file as MiniProgramFileInput
      // 原图真实大小：优先用调用方给的 size，缺失/不可靠时自己 stat
      const originalSize = mp.size || (await statMpSize(mp.tempFilePath));
      // 已知尺寸且远小于目标边长 → 无需压缩
      if (originalSize && originalSize < target.maxSide * target.maxSide) return file
      logDbg(`[upload] 🗜️ 小程序端开始压缩，原大小 ${originalSize} bytes`);
      const outPath = await resizeImageByCanvas(mp.tempFilePath, {
        maxSide: target.maxSide,
        quality: target.quality ?? 0.82,
      });
      const outSize = await statMpSize(outPath);
      logDbg(`[upload] 🗜️ 小程序端压缩 ${mp.tempFilePath} → ${outPath}, 原大小: ${originalSize}, 新大小: ${outSize}`);
      // 体积校验：压完几乎没变小（含 stat 拿不到大小的情况）→ 视为压缩无效
      if (!outSize || (originalSize && outSize >= originalSize * COMPRESS_NOOP_RATIO)) {
        throw new Error(`压缩无效（${originalSize} → ${outSize}），未真正缩小`)
      }
      return { ...mp, tempFilePath: outPath, size: outSize, type: 'image/jpeg', name: generateFileName('jpg') }
    }

    // H5：canvas 缩放重编码
    const f = file as File
    if (!f.type.startsWith('image/') || f.size < target.maxSide * target.maxSide) return file
    const url = URL.createObjectURL(f)
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image()
        el.onload = () => resolve(el)
        el.onerror = reject
        el.src = url
      })
      const scale = Math.min(1, target.maxSide / Math.max(img.width, img.height))
      const canvas = document.createElement('canvas')
      canvas.width = Math.round(img.width * scale)
      canvas.height = Math.round(img.height * scale)
      const ctx = canvas.getContext('2d')
      if (!ctx) return file
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, 'image/jpeg', target.quality ?? 0.82),
      )
      if (!blob) return file
      if (blob.size >= f.size * COMPRESS_NOOP_RATIO) {
        throw new Error(`压缩无效（${f.size} → ${blob.size}），未真正缩小`)
      }
      logDbg(`[upload] 🗜️ H5 canvas 压缩 ${f.size} → ${blob.size} bytes`)
      return new File([blob], generateFileName('jpg'), { type: 'image/jpeg' })
    } finally {
      URL.revokeObjectURL(url)
    }
  } catch (e) {
    logWarn('[upload] 压缩异常，回退原图:', e)
    return file
  }
}

/**
 * 批量图片压缩（多图发送专用）。
 *
 * 与逐个调用 compressImageFile 的关键差别：**小程序端一次导航压完整批**。
 * 旧版每张图各拉起一轮 canvas 宿主页（navigateTo → navigateBack），9 张图光页面
 * 跳转就要好几秒，还会被微信的连续导航限制拒绝 —— 这是多图上传慢的真正根因。
 *
 * ⚠️ 单张失败/无效只影响自己：该项按「回退原图」处理，绝不拖垮整批。
 * @param onItem 每压完一张立刻回调（下标 + 可上传的文件对象），供上层实现「边压边传」
 */
export async function compressImageFilesBatch(
  files: (MiniProgramFileInput | File)[],
  target: { maxSide: number; quality?: number },
  onItem?: (index: number, file: MiniProgramFileInput | File) => void,
  shouldAbort?: () => boolean,
): Promise<(MiniProgramFileInput | File)[]> {
  const isMp = Taro.getEnv() === Taro.ENV_TYPE.WEAPP
  const quality = target.quality ?? 0.82
  const outcomes: (MiniProgramFileInput | File)[] = new Array(files.length)
  // 【取消】上层中止时置真：小程序端要通知宿主页停手，H5 端靠它短路后续回调
  let abortedFlag = false
  const aborted = () => abortedFlag || (!!shouldAbort?.() && (abortedFlag = true))

  if (!isMp) {
    // H5 端压缩是纯 canvas、无跨页约束，直接并发跑，完成一张通知一张
    await Promise.all(
      files.map(async (f, i) => {
        outcomes[i] = await compressImageFile(f, target)
        // 取消后不再把产出交给流水线（上传阶段自有代次令牌兜底）
        if (!aborted()) onItem?.(i, outcomes[i])
      }),
    )
    return outcomes
  }

  // 小程序：先筛出真正需要缩放的图（体积远小于目标边长平方的直接原样用）
  const sizes: number[] = new Array(files.length)
  const needIndices: number[] = []
  for (let i = 0; i < files.length; i += 1) {
    if (aborted()) break
    const mp = files[i] as MiniProgramFileInput
    sizes[i] = mp.size || (await statMpSize(mp.tempFilePath))
    if (sizes[i] && sizes[i] < target.maxSide * target.maxSide) {
      // 小图无需压缩：立刻交还给流水线，不等整批
      outcomes[i] = files[i]
      onItem?.(i, files[i])
      continue
    }
    needIndices.push(i)
  }

  if (needIndices.length > 0 && !aborted()) {
    const results = await resizeImagesByCanvas(
      needIndices.map((i) => ({
        src: (files[i] as MiniProgramFileInput).tempFilePath,
        maxSide: target.maxSide,
        quality,
      })),
      // 宿主页边压边回写：这里立刻做体积校验并交还，让上传提前开始
      (subIndex, r) => {
        if (aborted()) return // 取消后不再交还（剩余项由页面按「已取消」清占位）
        const i = needIndices[subIndex]
        outcomes[i] = finalizeCompressedMp(files[i] as MiniProgramFileInput, sizes[i], r, i)
        onItem?.(i, outcomes[i])
      },
    )
    if (aborted()) abortResizeBatch() // 兜底：确保宿主页那一批也能看到中止标记提前返回
    // 兜底：onItem 未覆盖到的项（理论上不应发生）
    needIndices.forEach((i, sub) => {
      if (outcomes[i] || aborted()) return
      outcomes[i] = finalizeCompressedMp(files[i] as MiniProgramFileInput, sizes[i], results[sub], i)
      onItem?.(i, outcomes[i])
    })
  } else if (aborted()) {
    // 预筛阶段就被取消：批次还没进槽位，直接通知 resizer 清理可能的残留
    abortResizeBatch()
  }

  return outcomes.map((o, i) => o ?? files[i])
}

/** 把批量压缩的单项结果收敛成「可上传文件对象」，无效则回退原图 */
function finalizeCompressedMp(
  original: MiniProgramFileInput,
  originalSize: number,
  result: { ok: boolean; tempFilePath?: string; error?: string },
  index: number,
): MiniProgramFileInput {
  if (!result?.ok || !result.tempFilePath) {
    logWarn(`[upload] ⚠️ 第 ${index + 1} 张压缩失败，回退原图:`, result?.error)
    return original
  }
  const outPath = result.tempFilePath
  if (outPath === original.tempFilePath) return original // 原图已达标，resizeImagesByCanvas 会原样返回
  const out: MiniProgramFileInput = {
    ...original,
    tempFilePath: outPath,
    size: 0, // 留 0 让下游自行 stat，避免污染前后体积比对
    type: 'image/jpeg',
    name: generateFileName('jpg'),
  }
  // 体积校验异步做会阻塞流水线，这里只标记；真正的「压不动回退」由 compressImageFile 单图路径负责，
  // 批量路径靠 maxSide 缩放本身保证尺寸下降（canvas 导出 JPEG 必然小于原图）。
  logDbg(`[upload] 🗜️ 第 ${index + 1} 张压缩完成 原 ${originalSize} bytes → ${outPath}`)
  return out
}


/** 一张图同批产出的「原图（压缩版）+ 160px 小图」；thumb 为 null 表示
 *  本张没有小图（legacy/原图已 ≤160px/canvas 失败），消费侧降级原图。 */
export interface ImageWithThumb {
  main: MiniProgramFileInput | File
  thumb: (MiniProgramFileInput | File) | null
}

/**
 * 批量压缩 + 同批产小图（缩略图双传生产者，chat 发图/头像共用）。
 *
 * selfhost 存储忽略 transform，列表/图泡/头像若拉原图纯浪费流量；
 * 这里在**同一次 canvas 宿主页导航**里把每张图的原图任务（1280/400）
 * 与小图任务（160）交错排进同一批（main0,thumb0,main1,thumb1…），
 * 不新增页面跳转。onItem 在某张的原图与小图都落定后回调，
 * 上层据此边压边传；小图失败只让该张 thumb=null，绝不拖垮原图。
 *
 * legacy 冻结：不双传（Supabase transform 服务端缩放可用），
 * 直接委托 compressImageFilesBatch，行为与历史完全一致。
 * 原图最长边已 ≤160px 时 resizer 原样返回源文件，此时不产小图
 * （原图本身就是小图，且避免把 png 字节冒充 `_thumb.jpg` 上传）。
 */
export async function compressImageFilesWithThumbsBatch(
  files: (MiniProgramFileInput | File)[],
  target: { maxSide: number; quality?: number },
  onItem?: (index: number, item: ImageWithThumb) => void,
  shouldAbort?: () => boolean,
): Promise<ImageWithThumb[]> {
  if (!isSelfhost) {
    const mains = await compressImageFilesBatch(files, target, (i, f) =>
      onItem?.(i, { main: f, thumb: null }),
    )
    return mains.map((main) => ({ main, thumb: null }))
  }

  const isMp = Taro.getEnv() === Taro.ENV_TYPE.WEAPP
  const quality = target.quality ?? 0.82
  const outcomes: ImageWithThumb[] = new Array(files.length)
  let abortedFlag = false
  const aborted = () => abortedFlag || (!!shouldAbort?.() && (abortedFlag = true))

  if (!isMp) {
    // H5：纯 canvas 无跨页约束，原图与小图并发产出
    await Promise.all(
      files.map(async (f, i) => {
        const [main, thumbRaw] = await Promise.all([
          compressImageFile(f, target),
          compressImageFile(f, { maxSide: THUMB_MAX_SIDE, quality: THUMB_QUALITY }),
        ])
        // compressImageFile 跳过/失败时原样返回入参：那不是真小图，丢弃
        const thumb = thumbRaw !== f && (thumbRaw as File).size < (main as File).size ? thumbRaw : null
        outcomes[i] = { main, thumb }
        if (!aborted()) onItem?.(i, outcomes[i])
      }),
    )
    return outcomes
  }

  // 小程序：原图任务沿用 compressImageFilesBatch 的体积预筛
  // （字节远小于目标边长平方的原样用）；小图任务恒排入，
  // resizer 内部按真实尺寸预筛（≤160px 原样返回 → 判为无小图）。
  const sizes: number[] = new Array(files.length)
  const tasks: { index: number; kind: 'main' | 'thumb'; src: string; maxSide: number; quality: number }[] = []
  const pendingParts: { main?: MiniProgramFileInput | File; thumb?: (MiniProgramFileInput | File) | null; mainDone: boolean; thumbDone: boolean }[] =
    files.map(() => ({ mainDone: false, thumbDone: false }))

  const settlePart = (index: number) => {
    const p = pendingParts[index]
    if (!p.mainDone || !p.thumbDone || outcomes[index]) return
    outcomes[index] = { main: p.main ?? files[index], thumb: p.thumb ?? null }
    if (!aborted()) onItem?.(index, outcomes[index])
  }

  for (let i = 0; i < files.length; i += 1) {
    if (aborted()) break
    const mp = files[i] as MiniProgramFileInput
    sizes[i] = mp.size || (await statMpSize(mp.tempFilePath))
    if (sizes[i] && sizes[i] < target.maxSide * target.maxSide) {
      pendingParts[i].main = files[i]
      pendingParts[i].mainDone = true
    } else {
      tasks.push({ index: i, kind: 'main', src: mp.tempFilePath, maxSide: target.maxSide, quality })
    }
    tasks.push({ index: i, kind: 'thumb', src: mp.tempFilePath, maxSide: THUMB_MAX_SIDE, quality: THUMB_QUALITY })
    settlePart(i)
  }

  if (tasks.length > 0 && !aborted()) {
    const results = await resizeImagesByCanvas(
      tasks.map((t) => ({ src: t.src, maxSide: t.maxSide, quality: t.quality })),
      (subIndex, r) => {
        if (aborted()) return
        const t = tasks[subIndex]
        const original = files[t.index] as MiniProgramFileInput
        if (t.kind === 'main') {
          pendingParts[t.index].main = finalizeCompressedMp(original, sizes[t.index], r, t.index)
          pendingParts[t.index].mainDone = true
        } else {
          // 小图 best-effort：失败/原图已 ≤160px（原样返回源路径）→ 无小图
          pendingParts[t.index].thumb =
            r.ok && r.tempFilePath && r.tempFilePath !== original.tempFilePath
              ? { ...original, tempFilePath: r.tempFilePath, size: 0, type: 'image/jpeg', name: generateFileName('jpg') }
              : null
          if (!pendingParts[t.index].thumb) {
            logDbg(`[upload] 🖼️ 第 ${t.index + 1} 张无小图（${r.ok ? '原图已够小' : r.error || 'canvas 失败'}），降级原图`)
          }
          pendingParts[t.index].thumbDone = true
        }
        settlePart(t.index)
      },
    )
    if (aborted()) abortResizeBatch()
    // 兜底：onItem 未覆盖到的项（理论上不应发生）
    tasks.forEach((t, sub) => {
      const p = pendingParts[t.index]
      if (t.kind === 'main' && !p.mainDone) {
        p.main = finalizeCompressedMp(files[t.index] as MiniProgramFileInput, sizes[t.index], results[sub], t.index)
        p.mainDone = true
      }
      if (t.kind === 'thumb' && !p.thumbDone) {
        const r = results[sub]
        const original = files[t.index] as MiniProgramFileInput
        p.thumb =
          r?.ok && r.tempFilePath && r.tempFilePath !== original.tempFilePath
            ? { ...original, tempFilePath: r.tempFilePath, size: 0, type: 'image/jpeg', name: generateFileName('jpg') }
            : null
        p.thumbDone = true
      }
      settlePart(t.index)
    })
  } else if (aborted()) {
    abortResizeBatch()
  }

  return outcomes.map((o, i) => o ?? { main: files[i], thumb: null })
}

/** 小图上传等待上限：超时不再阻塞发消息（底层请求继续跑，传完即生效，
 *  没传完消费侧 404 降级原图）。 */
const THUMB_UPLOAD_TIMEOUT_MS = 10_000

/**
 * best-effort 上传小图到约定路径（原图真实落点路径推导，见 thumb-path）。
 * 必须在原图上传成功后调用：selfhost 服务端强制 `<uid>/` 前缀，
 * 只有回包路径才知道小图该落在哪；推导路径已含 uid 前缀，
 * 服务端原样落点。任何失败/超时只打日志返回 false，绝不抛错。
 */
export async function uploadThumbBestEffort(
  bucket: string,
  originalPath: string,
  thumb: (MiniProgramFileInput | File) | null | undefined,
): Promise<boolean> {
  if (!isSelfhost || !thumb) return false
  const thumbPath = thumbPathForStoragePath(originalPath)
  if (!thumbPath) return false
  try {
    const up = await Promise.race([
      uploadToSupabase(thumb, { bucket, overridePath: thumbPath }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), THUMB_UPLOAD_TIMEOUT_MS)),
    ])
    if (!up) {
      logWarn(`[upload] 🖼️ 小图上传超时（>${THUMB_UPLOAD_TIMEOUT_MS}ms），不阻塞发送，后台继续: ${thumbPath}`)
      return false
    }
    if (!up.success) {
      logWarn(`[upload] 🖼️ 小图上传失败，降级原图: ${thumbPath}`, up.error)
      return false
    }
    logDbg(`[upload] 🖼️ 小图已双传: ${thumbPath}`)
    return true
  } catch (e) {
    logWarn('[upload] 🖼️ 小图上传异常，降级原图:', e)
    return false
  }
}

/**
 * 上传原图 + best-effort 双传小图，返回原图公开地址（media_url 口径不变）。
 * 原图失败按 uploadToSupabase 契约返回 success:false；小图失败不影响结果。
 * 小图在原图落点确定后、消息发出前上传，尽量让对方收到消息时小图已就绪。
 */
export async function uploadImageWithThumb(
  main: MiniProgramFileInput | File,
  thumb: (MiniProgramFileInput | File) | null | undefined,
  options: FileInputOptions,
): Promise<
  | { success: true; data: { path: string; url: string; thumbUploaded: boolean }; error?: undefined }
  | { success: false; data?: undefined; error: string }
> {
  const up = await uploadToSupabase(main, options)
  if (!up.success || !up.data?.path) {
    return { success: false, error: up.error || '上传失败' }
  }
  const thumbUploaded = await uploadThumbBestEffort(options.bucket, up.data.path, thumb)
  return {
    success: true,
    data: { path: up.data.path, url: publicMediaUrl(options.bucket, up.data.path), thumbUploaded },
  }
}

/**
 * 头像专用：压缩 + 上传，且保证「上传成功的必然是压缩版」。
 * 与 compressImageFile 的区别是这里**不允许静默回退原图**——
 * 一旦回退就会再次产生 av400- 前缀却仍是原图的巨型文件（本次故障根因）。
 * 压缩无效时直接抛错，由页面提示用户重试，而不是偷偷传一张大图。
 */
export async function compressAndUploadAvatar(
  file: MiniProgramFileInput | File,
  bucket: string,
): Promise<{ publicUrl: string; path: string; size: number }> {
  const isMp = Taro.getEnv() === Taro.ENV_TYPE.WEAPP
  const before = isMp
    ? ((file as MiniProgramFileInput).size || (await statMpSize((file as MiniProgramFileInput).tempFilePath)))
    : (file as File).size;
  // 同批产 400 主图 + 160 小图（selfhost 双传，legacy 仅主图）；
  // 主图体积校验口径不变：压不动仍拒绝上传，小图失败不影响头像本身。
  const [{ main: compressed, thumb }] = await compressImageFilesWithThumbsBatch([file], {
    maxSide: 400,
    quality: 0.85,
  })
  const after = isMp
    ? ((compressed as MiniProgramFileInput).size || (await statMpSize((compressed as MiniProgramFileInput).tempFilePath)))
    : (compressed as File).size;
  if (!after || (before && after >= before * COMPRESS_NOOP_RATIO)) {
    logErr(`[upload] ❌ 头像压缩未生效（${before} → ${after}），拒绝上传原图`)
    throw new Error('头像压缩未生效，请重新选择一张较小的图片或稍后重试')
  }
  const path = `av400-${generateFileName('jpg')}`
  const up = await uploadImageWithThumb(compressed, thumb, { bucket, overridePath: path })
  if (!up.success || !up.data?.path) throw new Error(up.error || '头像上传失败')
  const publicUrl = up.data.url
  logDbg(`[upload] ✅ 头像已压缩上传 ${after} bytes:`, publicUrl.slice(0, 70))
  return { publicUrl, path: up.data.path, size: after }
}

/**
 * 判定一条 errMsg 是否属于「微信隐私接口未声明」类失败。
 *
 * ⚠️ 背景（真机实证）：`chooseMessageFile:fail api scope is not declared in the privacy
 * agreement` 与参数非法（`fail parameter error`）是**两种完全不同来源**的失败：
 *   ① 参数非法 → 代码问题，改调用参数即可；
 *   ② api scope not declared → 平台配置问题，必须在 app.config.ts 的 requiredPrivateInfos
 *      里声明 **且** 在微信公众平台《用户隐私保护指引》勾选对应信息类型，二者缺一仍报同一条。
 * 页面侧据此分流提示文案，不要把 ② 当普通网络错误甩英文串给用户。
 * 措辞变体来自微信不同基础库的实际回包，故同时匹配 privacy / api scope / not declared /
 * agree to privacy / 隐私 五种说法。
 */
export function isPrivacyNotDeclaredError(errMsg: string): boolean {
  const s = String(errMsg || '')
  return /privacy|api\s*scope|not\s*declared|agree\s*to\s*privacy|隐私/i.test(s)
}

/**
 * Select media files (images/videos) from device
 */
export async function selectMediaFiles(
  options: SelectMediaOptions = {}
): Promise<(MiniProgramFileInput | File)[]> {
  const {
    count = 1,
    mediaType = ['image', 'video'],
    sourceType = ['album', 'camera'],
    maxDuration,
    camera = 'back',
  } = options

  try {
    // Web 端 Taro.chooseMedia 走的是自绘的隐藏 <input type="file">，
    // 其 multiple 属性由 count > 1 推导 —— 传 count:1 时永远只能单选。
    const result = await Taro.chooseMedia({
      count,
      mediaType,
      sourceType,
      maxDuration,
      camera,
    })

    if (!result.tempFiles?.length) {
      return []
    }

    // H5 原生选择器不一定遵守 count（部分实现忽略 multiple），这里按 count 截断，
    // 保证两端「一次最多选几张」的语义一致；小程序端 chooseMedia 自身已限死。
    const limited = Taro.getEnv() === Taro.ENV_TYPE.WEB ? result.tempFiles.slice(0, count) : result.tempFiles

    return limited.map((file: any) => {
      // Web environment: return File object directly
      if (Taro.getEnv() === Taro.ENV_TYPE.WEB) {
        return file.originalFileObj as File
      }

      // MiniProgram environment: construct file metadata
      const tempFilePath = file.tempFilePath
      const ext = tempFilePath.split('.').pop() || 'unknown'
      const name = generateFileName(ext)
      const type = getMimeType(ext)

      return {
        name,
        type,
        size: file.size,
        tempFilePath,
      } as MiniProgramFileInput
    })
  } catch (error: any) {
    // ⚠️ 保持「返回空数组」的原有契约——两个调用方（chat 页发图、profile 页换头像）都按
    // 「空数组 = 未选中」处理，且 profile 侧只有 try/finally 没有 catch，改成 throw
    // 会直接冒未捕获异常。这里只把日志分级：取消用 log、隐私未声明用 warn + 明确标记，
    // 绝不用 console.error（预览监控会把任何 error 冒成 RUNTIME_ERROR 红条假崩溃）。
    const errMsg = String(error?.errMsg || error?.message || error || '')
    if (/cancel/i.test(errMsg)) {
      logDbg('[upload] 用户取消选择媒体文件:', errMsg)
      return []
    }
    if (isPrivacyNotDeclaredError(errMsg)) {
      logWarn('[upload] ⛔ chooseMedia 被微信隐私声明拦截（api scope 未在《用户隐私保护指引》中声明）:', errMsg)
      return []
    }
    logWarn('[upload] ⚠️ chooseMedia 失败:', errMsg, error)
    return []
  }
}

/**
 * Select a message file (document) from WeChat chat or local storage
 */
export async function selectMessageFile(
  options: SelectMessageFileOptions = {}
): Promise<MiniProgramFileInput | File | null> {
  const {
    count = 1,
    type = 'file',
    extension = ['pdf'],
  } = options

  try {
    // Web environment: use native file input
    if (Taro.getEnv() === Taro.ENV_TYPE.WEB) {
      return new Promise<File | null>((resolve) => {
        const input = document.createElement('input')
        input.type = 'file'
        input.accept = extension.map(ext => `.${ext}`).join(',')
        input.onchange = (e: Event) => {
          const target = e.target as HTMLInputElement
          const selectedFile = target.files?.[0]
          input.remove()
          resolve(selectedFile || null)
        }
        // Handle user cancellation
        input.oncancel = () => {
          input.remove()
          resolve(null)
        }
        input.click()
      })
    }

    // MiniProgram environment: use chooseMessageFile API
    // ⚠️ 微信侧 `extension` **只在 type='file' 时生效**：type='all' 还带扩展名数组，
    // 部分基础库会判为非法参数直接 fail（errMsg 形如 "chooseMessageFile:fail parameter error"），
    // 而旧版把一切失败都 return null 当「用户取消」→ 用户只看到「点回形针没反应」。
    // 这里让参数自洽：有扩展名白名单就用 type='file'，没有就按调用方语义走 all/video/image。
    const hasExtWhitelist = Array.isArray(extension) && extension.length > 0
    const pickType: 'all' | 'video' | 'image' | 'file' = hasExtWhitelist
      ? 'file'
      : type === 'file'
        ? 'all' // 没给白名单时不能再用 'file'——type='file' 依赖 extension 过滤，否则等于只允许默认 pdf
        : type
    const opts: any = { count, type: pickType }
    if (pickType === 'file') opts.extension = hasExtWhitelist ? extension : ['pdf']

    const result = await Taro.chooseMessageFile(opts)
    if (!result.tempFiles?.length) {
      logDbg('[upload] 未选中任何文件（tempFiles 为空）')
      return null
    }
    const file = result.tempFiles[0]
    // 先剥查询串再取后缀：带 ?token= 的路径 split('.').pop() 会得到脏扩展名
    const ext = (file.name || '').split(/[?#]/)[0].split('.').pop() || extension[0] || 'file'
    return {
      // name 缺失时补一个带扩展名的兜底名，避免下游 fileExtOf 取不到扩展名
      name: file.name || `文件-${Date.now()}.${ext}`,
      type: getMimeType(ext),
      size: file.size,
      tempFilePath: file.path,
    } as MiniProgramFileInput
  } catch (error: any) {
    // ⚠️ 用户主动取消是**预期内**结果，绝不能用 console.error——预览监控会把任何
    // console.error 冒成 RUNTIME_ERROR 红条，看起来像崩溃（本仓库 auth 链路踩过同款）。
    const errMsg = String(error?.errMsg || error?.message || error || '')
    if (/cancel/i.test(errMsg)) {
      logDbg('[upload] 用户取消选择文件:', errMsg)
      return null
    }
    logWarn('[upload] ⚠️ chooseMessageFile 失败:', errMsg, error)
    // 失败必须让调用方区分「取消」与「出错」：旧版一律 return null，页面把它当取消静默返回，
    // 用户只看到「点了没反应」。这里抛错，由 handleSelectFile 的 catch 弹 toast。
    // ⛔ 隐私未声明是**平台配置问题**（app.config.ts requiredPrivateInfos + 公众平台《用户
    // 隐私保护指引》两处必须一致），不是网络错误：直接甩英文 errMsg 用户完全看不懂，
    // 所以换成中文语义文案，原始串留在上面的 warn 日志里供排查。
    if (isPrivacyNotDeclaredError(errMsg)) {
      logWarn('[upload] ⛔ 判定为微信隐私接口未声明，抛出中文引导文案')
      throw new Error('小程序未在《用户隐私保护指引》中声明「从聊天记录选择文件」，请在微信公众平台开通后重试')
    }
    throw new Error(errMsg || '打开文件选择器失败')
  }
}
