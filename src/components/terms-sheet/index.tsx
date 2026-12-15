import { View, Text, ScrollView } from '@tarojs/components';

/**
 * 《用户协议与隐私政策》全文弹层（login 注册/微信登录勾选、profile 常驻入口共用）。
 * 内容按本应用实际采集与处理情况编写：聊天、位置自动上报、麦克风、相册/文件、
 * 微信运动步数、剪贴板写入、第三方服务（Resend / 百度语音识别 / 高德地图 /
 * Cloudflare）、保存期限、注销与导出权利、未成年人、联系方式。
 * 采集口径变化时必须同步改这里，不得与实际行为脱节。
 */

const SECTIONS: Array<{ title: string; body: string }> = [
  {
    title: '一、服务说明',
    body: '「检测网络」提供网络连通性诊断、即时聊天与位置/步数共享功能。账号用于识别你的身份并在你的设备之间同步数据。注册账号、微信一键登录或继续使用，即表示你已阅读并同意本协议；不同意请勿注册或使用需要账号的功能。',
  },
  {
    title: '二、我们收集的信息',
    body: '1）账号信息：用户名、加密存储的密码（我们无法查看明文）、你主动绑定的邮箱；微信一键登录时收集微信 openid/unionid 用于识别账号，不获取你的微信昵称、头像与好友关系。\n2）聊天内容：你发送的文字、语音、图片与文件会存储在服务器上，以便对方接收与多设备同步；请勿发送违法或侵害他人权益的内容。\n3）位置信息：登录时及进入聊天页时会获取并上报你的当前位置（经纬度及解析后的地名），用于向聊天对方展示你的登录地点与位置轨迹；你可在系统设置中关闭本小程序的位置权限，关闭后相关功能不可用，但不影响聊天与诊断。\n4）麦克风：仅在你主动录制语音消息时使用，录音文件随消息发送给对方。\n5）相册与文件：仅在你主动选择图片/文件发送、或更换头像时读取你选中的内容；保存图片到相册时写入相册。\n6）微信运动步数：当你使用步数对比功能并授权后，读取你的微信运动步数用于与对方对比展示。\n7）剪贴板：仅在你主动点击「复制」类按钮时写入剪贴板（如复制诊断结论、导出数据），我们不读取你的剪贴板内容。\n8）设备与日志：为保障服务与排查故障，会记录登录时间、在线状态与必要的错误日志。',
  },
  {
    title: '三、第三方服务',
    body: '为实现功能，部分数据会经以下第三方服务处理，我们仅传递实现功能所必需的最小信息：Cloudflare（服务器托管与数据存储，你的账号、聊天与位置数据存储于其基础设施）；Resend（发送密码找回等邮件，你的邮箱地址与邮件内容）；百度语音识别（你主动使用「语音转文字」时，语音文件发送至百度识别）；高德地图（位置地名解析与地图展示，经纬度坐标）；微信开放平台（微信登录、微信运动步数授权）。上述第三方有其各自的隐私政策。',
  },
  {
    title: '四、信息保存期限',
    body: '账号存续期间，我们保存实现服务所必需的信息。聊天记录、位置与步数记录保存至你删除相关内容或注销账号为止；登录与错误日志仅保留排查故障所需的合理期限。注销账号后，你的资料、位置、步数与登录记录将被清除且不可恢复；对方会话中的聊天记录会保留，但发送者将匿名化显示为「已注销用户」。',
  },
  {
    title: '五、你的权利',
    body: '你可以在「我的」页面：修改昵称、头像与密码，绑定/更换邮箱，导出你的全部数据（资料/消息/位置/步数，JSON 格式），以及注销账号。位置、麦克风、相册、微信运动等权限可在微信或系统设置中随时关闭，关闭后对应功能不可用。你也可以通过下方联系方式行使查阅、更正、删除等权利，我们会在合理期限内处理。',
  },
  {
    title: '六、账号安全',
    body: '请妥善保管用户名与密码，不要与他人共享账号。建议绑定真实邮箱以便找回密码；微信一键登录创建的账号与账密账号相互独立、数据不互通，建议在「我的」页面为微信账号设置密码并绑定邮箱，以免更换微信后无法找回。发现账号被盗用请立即修改密码并联系我们。',
  },
  {
    title: '七、使用规范',
    body: '不得利用本服务传播违法信息、骚扰他人，或探测、攻击未经授权的网络目标；网络诊断功能仅可用于检测你自有或已获授权的目标。违规账号可能被限制或停止服务，涉嫌违法犯罪的将依法配合有关部门处理。',
  },
  {
    title: '八、未成年人保护',
    body: '本服务主要面向成年人。未满 18 周岁的未成年人应在监护人同意与指导下使用；未满 14 周岁的儿童请勿注册账号。如监护人发现未成年人未经同意使用本服务，可通过下方联系方式要求我们删除相关信息。',
  },
  {
    title: '九、协议变更与联系方式',
    body: '本协议更新后会在应用内公示，重大变更会以显著方式提示；继续使用即视为接受更新后的协议。如对本协议或个人信息处理有任何疑问、投诉或权利请求，请通过「我的」页面的意见反馈入口联系我们，我们会尽快答复。',
  },
];

export default function TermsSheet({
  onClose,
  onAgree,
}: {
  onClose: () => void;
  /** 提供时底部按钮为「已阅读并同意」并回调；不提供时为「关闭」（profile 常驻入口） */
  onAgree?: () => void;
}) {
  return (
    <View
      className="fixed inset-0 z-50 flex items-center justify-center px-6"
      style={{ backgroundColor: 'var(--overlay, rgba(0, 0, 0, 0.5))' }}
      onClick={onClose}
    >
      <View className="w-full bg-card rounded-xl p-6" onClick={(e) => e.stopPropagation()}>
        <Text className="block text-lg font-bold text-foreground mb-3">用户协议与隐私政策</Text>
        <ScrollView scrollY className="mb-4" style={{ maxHeight: '55vh' }}>
          {SECTIONS.map((s) => (
            <View key={s.title}>
              <Text className="block text-sm font-bold text-foreground mb-1">{s.title}</Text>
              <Text className="block text-sm text-muted-foreground leading-relaxed mb-3">{s.body}</Text>
            </View>
          ))}
        </ScrollView>
        <View
          className="bg-primary rounded-lg py-3 flex items-center justify-center active:opacity-60"
          onClick={() => {
            if (onAgree) onAgree();
            else onClose();
          }}
        >
          <Text className="text-primary-foreground font-medium">{onAgree ? '已阅读并同意' : '关闭'}</Text>
        </View>
      </View>
    </View>
  );
}
