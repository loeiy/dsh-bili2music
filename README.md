# dsh-bili2music

把 B 站视频 / 分P 转成带封面的本地音频文件（默认 FLAC），方便导入网易云音乐的「本地音乐」。

## 使用

- **面板**：对话输入框下方新增一栏，粘贴 B 站链接后点「转换」；完成后显示保存路径与「打开文件夹」；「🔑 登录态」点开即显示二维码，用 B 站手机 App 扫码确认即可登录。
- **命令**：`/bili <链接>`；`/bili qr`、`/bili login [Cookie]`、`/bili logout`、`/bili setup`、`/bili status`、`/bili open`。
- **给模型用**：插件注册了 `bilibili_to_local_audio` 工具，可以让 agent 帮忙转换。

## 工作原理

1. 解析链接（支持 `BV`/`av`/`b23.tv` 短链，以及 `?p=` 指定分P）。
2. 调用 B 站公开接口读取视频信息（标题、UP 主、封面、分P）。
3. 通过 WBI 签名的 `playurl` 接口按音质优先取流：**Hi-Res FLAC（30251）→ Dolby → AAC 192k → 128k → 64k**。
4. ffmpeg 封装/转码：源本身是 Hi-Res FLAC 时无损封装（`-c:a copy`），否则转成 FLAC；内嵌 500×500 封面。
5. 在输出目录生成 `<歌名>.flac` 与同名 `<歌名>.jpg` 封面。

## 关于 FLAC

- 默认输出 FLAC。**B 站普通视频的音轨是 AAC 有损编码**：转成 FLAC 只是换成无损容器，音质不会提升，文件反而更大（约 2 倍）。
- 真正无损需要登录**大会员**并在视频有 Hi-Res 音轨时才会拿到：插件登录后会自动优先选择 Hi-Res FLAC 并无损封装。
- 想要更小的文件，在插件配置里把 `format` 改成 `mp3`（320 kbps）或 `m4a`。

## 标签与封面

- 只写入 **歌曲名（title）** 和 **歌手（artist = UP 主）** 两个标签，便于网易云匹配词图，不多写专辑/年份/音轨号。
- 封面：内嵌 500×500 JPEG（APIC front cover），同时生成同名 `.jpg` 作为本地封面兜底。

## 登录态（会员 / Hi-Res 无损 / 登录可见视频）

登录态存在本机 `%USERPROFILE%\.dsh\bili2music\cookies.txt`，不上传。

**方式一：扫码登录（面板默认方式）**

面板点「🔑 登录态」即自动生成并显示二维码；用 B 站手机 App 扫码并在手机上确认，登录态自动写入本机。二维码约 180 秒内有效，过期点「刷新二维码」重新生成。

命令行等价写法：发送 `/bili qr` 生成二维码（面板会自动渲染并轮询扫码状态），发送 `/bili qr <qrcode_key>` 查询单次扫码状态。

**方式二：手动粘贴 SESSDATA（扫码不可用时的兜底，面板不提供输入框）**

1. 浏览器（Edge/Chrome）打开 bilibili.com 并登录；
2. F12 → Application（应用）→ Cookies → `https://www.bilibili.com`；
3. 复制 `SESSDATA` 的值；
4. 发送 `/bili login <SESSDATA>`（也可以直接粘贴整段 Cookie），登录态会写入本机。

扫码登录走 B 站公开的 `passport.bilibili.com` 二维码接口（`qrcode/generate` + `qrcode/poll`），插件不接触账号密码，登录态同样只写本机。`/bili status` 可查看当前登录状态与大会员状态，`/bili logout` 清除。

## 网易云音乐导入

**电脑端本地播放：**

1. 网易云音乐 → 本地音乐 → 添加文件夹 → 选择输出目录。
2. 封面没匹配上时右键歌曲 →「匹配词图」；可在同目录放同名 `.lrc` 歌词。

**手机 App 播放：** 手机端不能扫描电脑文件，需要在电脑端把文件上传到「音乐云盘」：PC 端网易云 → 我的音乐云盘 → 上传。若 FLAC 上传失败（部分账号遇到），把插件 `format` 改成 `mp3` 再转换后上传最稳。

## 依赖

唯一外部依赖是 ffmpeg：首次转换会在 `%USERPROFILE%\.dsh\bili2music\bin` 自动下载（约 80 MB，仅首次）；也可用系统 PATH 中的 ffmpeg，或在配置里写 `ffmpegPath`。

## 配置（cordis.patch.yml 的 config）

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `outputDir` | `E:\cm` | 输出目录 |
| `format` | `flac` | `flac` / `mp3` / `m4a` |
| `bitrate` | `320k` | 仅 mp3 使用 |
| `filenameTemplate` | `{title}` | 支持 `{title}` `{artist}` `{index}` |
| `parts` | `all` | `all` 转全部分P，`first` 只转第一个 |
| `maxParts` | `20` | 单链接最多转换数量 |
| `embedCover` | `true` | 内嵌封面并生成同名 jpg |
| `cookie` | 空 | 直接填写 Cookie 字符串（优先级最高） |
| `cookiesFile` | 空 | 浏览器导出的 Netscape cookies 文件 |
| `ffmpegPath` | 空 | 自定义 ffmpeg 路径 |

## 限制

- 暂不支持番剧（`/bangumi/play/...`）链接。
- 付费、充电专属、地区限制的视频即使登录也不一定能取到。
- B 站风控可能拒绝请求，稍后重试即可。
- 合集链接按单个视频处理；分P 视频按 `parts` 配置处理。
