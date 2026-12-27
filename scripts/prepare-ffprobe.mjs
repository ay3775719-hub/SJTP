import { copyFile, mkdir, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

if (process.platform === 'win32' || process.env.MUSE_FFPROBE_PATH) {
  const dest = resolve('release/ffprobe')
  await mkdir(dest, { recursive: true })
  const src = dirname(resolve(process.env.MUSE_FFPROBE_PATH || join(dest, 'ffprobe.exe')))
  for (const name of ['ffprobe.exe', 'NOTICE.txt', 'COPYING.GPLv3']) {
    const path = join(src, name)
    if (!(await stat(path).catch(() => null))?.isFile())
      throw Error('请设置 MUSE_FFPROBE_PATH 指向包含 ffprobe.exe、NOTICE.txt 和 COPYING.GPLv3 的发行目录中的 ffprobe.exe')
    if (src !== dest) await copyFile(path, join(dest, name))
  }
}
