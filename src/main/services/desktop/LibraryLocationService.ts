import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { app, dialog } from 'electron'
import { findExistingLibraries, inspectLibraryPackage, validateExistingLibrary, type LibraryPurpose } from '../filesystem/LibraryPackage'
import { MuseError } from '../../errors'

interface LibraryState { path: string }

export class LibraryLocationService {
  private readonly statePath = join(app.getPath('userData'), 'library-state.json')

  async resolve(): Promise<string | null> {
    const overridden = process.env.MUSE_LIBRARY_PATH
    if (overridden) {
      const info = inspectLibraryPackage(overridden)
      if (info.kind === 'incremental-backup' || info.kind === 'incomplete') throw new Error(info.message)
      return overridden
    }
    if (existsSync(this.statePath)) {
      try {
        const state = JSON.parse(readFileSync(this.statePath, 'utf8')) as LibraryState
        if (state.path && validateExistingLibrary(state.path).valid) return state.path
      } catch { /* prompt below */ }
    }

    const choice = await dialog.showMessageBox({
      type: 'question',
      title: '欢迎使用 Muse',
      message: '创建或打开 Muse Library',
      detail: '素材、缩略图与数据库都会保存在你选择的本地文件夹中。',
      buttons: ['创建 Muse Library', '选择已有 Library', '退出'],
      defaultId: 0,
      cancelId: 2,
      noLink: true
    })
    if (choice.response === 2) return null
    if (choice.response === 1) {
      try {
        const root = await this.chooseExisting('open')
        if (root) this.remember(root)
        return root
      } catch (error) {
        await dialog.showMessageBox({ type: 'error', title: '无法打开 Library', message: error instanceof Error ? error.message : String(error) })
        return this.resolve()
      }
    }
    const selected = await dialog.showOpenDialog({ title: '选择 Muse Library 的保存位置', properties: ['openDirectory', 'createDirectory'] })
    if (selected.canceled || !selected.filePaths[0]) return null
    const root = join(selected.filePaths[0], 'Muse Library')
    const info = inspectLibraryPackage(root)
    if (info.kind === 'incremental-backup' || info.kind === 'incomplete') {
      await dialog.showMessageBox({ type: 'error', message: info.message })
      return this.resolve()
    }
    this.remember(root)
    return root
  }

  remember(path: string): void {
    writeFileSync(this.statePath, JSON.stringify({ path }, null, 2), 'utf8')
  }

  async chooseExisting(purpose: LibraryPurpose = 'open'): Promise<string | null> {
    const selected = await dialog.showOpenDialog({
      title: purpose === 'reference' ? '选择已有完整备份作为参照' : purpose === 'merge' ? '选择要合并的 Library 或新增备份' : '选择 Library 或包含它的文件夹',
      buttonLabel: '查找 Library',
      properties: ['openDirectory']
    })
    if (selected.canceled || !selected.filePaths[0]) return null
    const selectedPath = selected.filePaths[0]
    const { paths, truncated } = await findExistingLibraries(selectedPath, { purpose })
    if (truncated) throw new MuseError('SEARCH_LIMIT', '所选文件夹范围太大，请选择更靠近备份的文件夹后重试')
    if (!paths.length) {
      const info = inspectLibraryPackage(selectedPath)
      if (info.kind === 'incomplete' || existsSync(info.databasePath)) throw new MuseError('INVALID_LIBRARY', info.message)
      throw new MuseError('LIBRARY_NOT_FOUND', '未找到可用的 Muse Library，请选择包含 muse.db 和 originals 的完整文件夹。')
    }
    if (paths.length === 1) return paths[0]!
    if (paths.length > 5) throw new MuseError('SEARCH_LIMIT', `找到 ${paths.length} 个 Muse Library，请选择更靠近目标备份的文件夹`)

    const choice = await dialog.showMessageBox({
      type: 'question',
      title: '找到多个 Muse Library',
      message: '请选择要使用的 Library',
      detail: paths.map((path, index) => `${index + 1}. ${path}`).join('\n\n'),
      buttons: [...paths.map((_, index) => `使用第 ${index + 1} 个`), '取消'],
      cancelId: paths.length,
      noLink: true
    })
    return choice.response === paths.length ? null : paths[choice.response]!
  }
}
