import {
  INPUT_ROW_HEIGHT,
  TEXTAREA_LINE_H,
  EMOJI_PANEL_H,
  EMOJI_ACTION_BAR_H,
} from './constants';

/**
 * chat 页键盘/面板/多行输入预算（纯函数，自 index.tsx 抽出）。
 *
 * 预算等式：reserveBase + 消息区 + bottomStackH = 视口高，
 *   bottomStackH = 有效键盘高 + 输入栏高 +（表情面板高）
 *   messageAreaH = windowHeight − reserveBase − bottomStackH
 * ⚠️ adjustPosition=false：系统不自动上推页面，键盘只经本等式进入布局；
 *    输入栏 fixed bottom、表情面板/上传条/断网条的 bottom 都只引用
 *    bottomStackH 的分量，不再各自加键盘高——重复扣减会把消息区压没。
 * ⚠️ 表情面板打开时有效键盘高清零单独预算：面板替代键盘占同一块底部空间，
 *    若沿用收键盘前的残留 keyboardOffset，面板+键盘双扣，消息区被压掉近一半。
 *
 * 输入栏实际构成（单行 60px，见 constants.INPUT_ROW_HEIGHT）：
 *   行 py-2(16) + max(按钮 p-1+w-9=44, 输入框容器 py-2+border+单行24=42) = 60。
 * 多行时输入框容器主导：行 py-2(16) + 容器 py-2(16) + border(2) + 文本高
 *   = composerTextH + 34（2 行 82、5 行 154），故 composerRowH 取两者 max，
 *   表情面板/上传条贴输入栏上沿不重叠、也不留缝。
 * reserveBase 两态（168/94）是历史留白口径（顶栏+安全区+底部留白）：
 * INPUT_ROW_HEIGHT 由 56 修正为实际 60 时同步各减 4，单行消息区高度
 * 与修正前逐像素一致（无键盘 228、表情面板 442 的总扣减不变），
 * 只有面板/上传条的贴合位置上移 4px 消除原重叠。
 *
 * 算术验算（windowHeight=800）：
 *   无键盘单行：168 + 消息区572 + 60 = 800
 *   键盘300单行：168 + 消息区272 + (300+60) = 800
 *   表情面板（键盘残留300清零）：94 + 消息区358 + (60+240+48) = 800
 *   5 行+键盘300：168 + 消息区178 + (300+154) = 800，viewportH 保底 200
 */

export interface ChatLayoutInput {
  keyboardOffset: number;
  showEmojiPanel: boolean;
  /** 多行输入框当前文本高度（px，1~5 行，单行 = TEXTAREA_LINE_H） */
  composerTextH: number;
  windowHeight: number;
}

export interface ChatLayout {
  effectiveKeyboardOffset: number;
  composerRowH: number;
  emojiPanelH: number;
  bottomStackH: number;
  reserveBase: number;
  messageAreaH: number;
  /** ScrollView 可视高度数值（px），messageAreaH 保底 200，供贴底判定 */
  viewportH: number;
}

/** 多行时输入栏除文本外的固定构成：行 py-2(16) + 容器 py-2(16) + border(2) */
const COMPOSER_MULTILINE_CHROME_H = 34;

export function computeChatLayout(input: ChatLayoutInput): ChatLayout {
  const { keyboardOffset, showEmojiPanel, composerTextH, windowHeight } = input;
  const effectiveKeyboardOffset = showEmojiPanel ? 0 : keyboardOffset;
  const composerRowH = Math.max(
    INPUT_ROW_HEIGHT,
    // 单行时文本高+34=58 < 60（按钮主导），增行后容器主导、逐行 +24
    Math.max(composerTextH, TEXTAREA_LINE_H) + COMPOSER_MULTILINE_CHROME_H,
  );
  const emojiPanelH = showEmojiPanel ? EMOJI_PANEL_H + EMOJI_ACTION_BAR_H : 0;
  const bottomStackH = effectiveKeyboardOffset + composerRowH + emojiPanelH;
  const reserveBase = showEmojiPanel ? 94 : 168;
  const messageAreaH = (windowHeight || 667) - reserveBase - bottomStackH;
  const viewportH = Math.max(messageAreaH, 200);
  return {
    effectiveKeyboardOffset,
    composerRowH,
    emojiPanelH,
    bottomStackH,
    reserveBase,
    messageAreaH,
    viewportH,
  };
}
