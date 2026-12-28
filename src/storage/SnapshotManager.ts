import * as fs from 'fs'
import * as path from 'path'
import { CommandExecutor, CommandExecutionError } from '@utils/commandExecutor'
import { Debugger } from '@utils/debug'
import {
  SnapshotInfo,
  SnapshotCreateOptions,
  StorageError,
  StorageErrorCode,
  MAX_SNAPSHOT_NAME_LENGTH
} from '../types/storage.types'

/**
 * SnapshotManager manages internal qcow2 snapshots using qemu-img.
 * Uses safe command execution via spawn (no shell concatenation).
 *
 * @example
 * const snapshots = new SnapshotManager()
 * const imagePath = '/path/to/disk.qcow2'
 *
 * // Create snapshot with options
 * await snapshots.createSnapshot({
 *   imagePath,
 *   name: 'before-update',
 *   description: 'Snapshot before system update'
 * })
 *
 * // List snapshots
 * const list = await snapshots.listSnapshots(imagePath)
 *
 * // Revert to snapshot
 * await snapshots.revertSnapshot(imagePath, 'before-update')
 */
export class SnapshotManager {
  private executor: CommandExecutor
  private debug: Debugger

  constructor () {
    this.executor = new CommandExecutor()
    this.debug = new Debugger('snapshot-manager')
  }

  private isHdiPath (imagePath: string): boolean {
    return imagePath.toLowerCase().endsWith('.hdi')
  }

  private hdiSnapshotsRoot (imagePath: string): string {
    return `${imagePath}.snapshots`
  }

  private hdiSnapshotDir (imagePath: string, name: string): string {
    return path.join(this.hdiSnapshotsRoot(imagePath), name)
  }

  private async copyReflinkSparse (src: string, dst: string): Promise<void> {
    await this.executor.execute('cp', ['--reflink=auto', '--sparse=always', '--', src, dst], { timeoutMs: 0 })
  }

  /**
   * Creates a new snapshot in a qcow2 or Hyperion HDI (.hdi) image.
   * WARNING: VM must be stopped before creating snapshots.
   * @param options - Snapshot creation options
   * @throws StorageError if snapshot creation fails or name is invalid
   */
  async createSnapshot (options: SnapshotCreateOptions): Promise<void> {
    const { imagePath, name, description } = options
    this.validateSnapshotName(name)
    const descMsg = description ? ` (${description})` : ''
    this.debug.log(`Creating snapshot '${name}'${descMsg} in image: ${imagePath}`)

    if (this.isHdiPath(imagePath)) {
      if (!fs.existsSync(imagePath)) {
        throw new StorageError(StorageErrorCode.IMAGE_NOT_FOUND, `Image not found: ${imagePath}`, imagePath, 'hdi snapshot create')
      }
      const snapDir = this.hdiSnapshotDir(imagePath, name)
      if (fs.existsSync(snapDir)) {
        throw new StorageError(StorageErrorCode.SNAPSHOT_ALREADY_EXISTS, `Snapshot '${name}' already exists in image ${imagePath}`, imagePath, 'hdi snapshot create')
      }
      const tmpDir = `${snapDir}.tmp-${Date.now()}`
      fs.mkdirSync(tmpDir, { recursive: true })
      try {
        await this.copyReflinkSparse(imagePath, path.join(tmpDir, 'disk.hdi'))
        const dataPath = `${imagePath}.data`
        let vmSize = fs.statSync(imagePath).size
        if (fs.existsSync(dataPath)) {
          await this.copyReflinkSparse(dataPath, path.join(tmpDir, 'disk.hdi.data'))
          vmSize += fs.statSync(dataPath).size
        }
        const meta = {
          id: String(Date.now()),
          name,
          description: description || undefined,
          createdAt: new Date().toISOString(),
          vmSize
        }
        fs.writeFileSync(path.join(tmpDir, 'meta.json'), JSON.stringify(meta, null, 2))
        fs.renameSync(tmpDir, snapDir)
        this.debug.log(`HDI snapshot '${name}' created successfully at ${snapDir}`)
        return
      } catch (err) {
        fs.rmSync(tmpDir, { recursive: true, force: true })
        const msg = err instanceof Error ? err.message : String(err)
        throw new StorageError(StorageErrorCode.COMMAND_FAILED, `Failed to create HDI snapshot '${name}': ${msg}`, imagePath, 'hdi snapshot create')
      }
    }

    try {
      await this.executor.execute('qemu-img', [
        'snapshot',
        '-c', name,
        '--', imagePath
      ])
      this.debug.log(`Snapshot '${name}' created successfully`)
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)

      if (errorMessage.includes('already exists')) {
        throw new StorageError(
          StorageErrorCode.SNAPSHOT_ALREADY_EXISTS,
          `Snapshot '${name}' already exists in image ${imagePath}`,
          imagePath,
          'qemu-img snapshot -c'
        )
      }

      // Real qemu-img lock failures read `Could not open '<path>': Failed to get
      // "write" lock` (no 'in use'/'locked' substring), so match the lock form
      // explicitly here — before the not-found branch — or a running disk is
      // misclassified as IMAGE_NOT_FOUND.
      if ((errorMessage.includes('Failed to get') && errorMessage.includes('lock')) ||
          errorMessage.includes('in use') || errorMessage.includes('locked')) {
        throw new StorageError(
          StorageErrorCode.IMAGE_IN_USE,
          `Cannot create snapshot: image ${imagePath} is in use. Stop the VM first.`,
          imagePath,
          'qemu-img snapshot -c'
        )
      }

      if (errorMessage.includes('No such file') || errorMessage.includes('Could not open')) {
        throw new StorageError(
          StorageErrorCode.IMAGE_NOT_FOUND,
          `Image not found: ${imagePath}`,
          imagePath,
          'qemu-img snapshot -c'
        )
      }

      this.debug.log('error', `Failed to create snapshot '${name}' in image ${imagePath}: ${errorMessage}`)
      throw new StorageError(
        StorageErrorCode.COMMAND_FAILED,
        `Failed to create snapshot '${name}' in image ${imagePath}: ${errorMessage}`,
        imagePath,
        'qemu-img snapshot -c'
      )
    }
  }

  /**
   * Lists all snapshots in a qcow2 image.
   * @param imagePath - Path to the qcow2 image file
   * @returns Array of SnapshotInfo objects
   * @throws StorageError if listing fails
   */
  async listSnapshots (imagePath: string): Promise<SnapshotInfo[]> {
    this.debug.log(`Listing snapshots in image: ${imagePath}`)

    if (this.isHdiPath(imagePath)) {
      if (!fs.existsSync(imagePath)) {
        throw new StorageError(StorageErrorCode.IMAGE_NOT_FOUND, `Image not found: ${imagePath}`, imagePath, 'hdi snapshot list')
      }
      const root = this.hdiSnapshotsRoot(imagePath)
      if (!fs.existsSync(root)) return []
      const entries = fs.readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.includes('.tmp-'))
      const out: SnapshotInfo[] = []
      let idx = 1
      for (const entry of entries) {
        const metaPath = path.join(root, entry.name, 'meta.json')
        if (!fs.existsSync(metaPath)) continue
        try {
          const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
          out.push({
            id: String(meta.id ?? idx),
            name: String(meta.name || entry.name),
            vmSize: Number(meta.vmSize || 0),
            date: typeof meta.createdAt === 'string' ? meta.createdAt : new Date().toISOString(),
            vmClock: '00:00:00.000'
          })
          idx++
        } catch {
          // Ignore malformed sidecar metadata
        }
      }
      out.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime())
      return out
    }

    try {
      const output = await this.executor.execute('qemu-img', [
        'snapshot',
        '-l',
        '--', imagePath
      ])

      const snapshots = this.parseSnapshotList(output)
      this.debug.log(`Found ${snapshots.length} snapshot(s) in image ${imagePath}`)
      return snapshots
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)

      if (errorMessage.includes('No such file') || errorMessage.includes('Could not open')) {
        throw new StorageError(
          StorageErrorCode.IMAGE_NOT_FOUND,
          `Image not found: ${imagePath}`,
          imagePath,
          'qemu-img snapshot -l'
        )
      }

      this.debug.log('error', `Failed to list snapshots for image ${imagePath}: ${errorMessage}`)
      throw new StorageError(
        StorageErrorCode.COMMAND_FAILED,
        `Failed to list snapshots for image ${imagePath}: ${errorMessage}`,
        imagePath,
        'qemu-img snapshot -l'
      )
    }
  }

  /**
   * Reverts a qcow2 image to a previous snapshot state.
   * WARNING: VM must be stopped before reverting.
   * @param imagePath - Path to the qcow2 image file
   * @param snapshotName - Name of the snapshot to revert to
   * @throws StorageError if snapshot doesn't exist or revert fails
   */
  async revertSnapshot (imagePath: string, snapshotName: string): Promise<void> {
    this.validateSnapshotName(snapshotName)
    this.debug.log(`Reverting image ${imagePath} to snapshot '${snapshotName}'`)

    if (this.isHdiPath(imagePath)) {
      if (!fs.existsSync(imagePath)) {
        throw new StorageError(StorageErrorCode.IMAGE_NOT_FOUND, `Image not found: ${imagePath}`, imagePath, 'hdi snapshot revert')
      }
      const snapDir = this.hdiSnapshotDir(imagePath, snapshotName)
      const snapMeta = path.join(snapDir, 'disk.hdi')
      if (!fs.existsSync(snapMeta)) {
        throw new StorageError(StorageErrorCode.SNAPSHOT_NOT_FOUND, `Snapshot '${snapshotName}' not found in image ${imagePath}`, imagePath, 'hdi snapshot revert')
      }
      const ts = Date.now()
      const tmpMeta = `${imagePath}.revert-${ts}`
      const snapData = path.join(snapDir, 'disk.hdi.data')
      const hasSnapData = fs.existsSync(snapData)
      const dataPath = `${imagePath}.data`
      const tmpData = `${dataPath}.revert-${ts}`
      try {
        // Copy BOTH data plane and metadata plane to temp files BEFORE renaming either
        // onto the live paths so an ENOSPC/I/O error can never split-brain metadata & data.
        if (hasSnapData) {
          await this.copyReflinkSparse(snapData, tmpData)
        }
        await this.copyReflinkSparse(snapMeta, tmpMeta)
        if (hasSnapData) {
          fs.renameSync(tmpData, dataPath)
        }
        fs.renameSync(tmpMeta, imagePath)
        this.debug.log(`HDI image reverted to snapshot '${snapshotName}' successfully`)
        return
      } catch (err) {
        try { if (fs.existsSync(tmpMeta)) fs.unlinkSync(tmpMeta) } catch { /* ignore */ }
        try { if (fs.existsSync(tmpData)) fs.unlinkSync(tmpData) } catch { /* ignore */ }
        const msg = err instanceof Error ? err.message : String(err)
        throw new StorageError(StorageErrorCode.COMMAND_FAILED, `Failed to revert HDI snapshot '${snapshotName}': ${msg}`, imagePath, 'hdi snapshot revert')
      }
    }

    try {
      await this.executor.execute('qemu-img', [
        'snapshot',
        '-a', snapshotName,
        '--', imagePath
      ])
      this.debug.log(`Image reverted to snapshot '${snapshotName}' successfully`)
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)

      if (errorMessage.includes('not found') || errorMessage.includes('does not exist')) {
        throw new StorageError(
          StorageErrorCode.SNAPSHOT_NOT_FOUND,
          `Snapshot '${snapshotName}' not found in image ${imagePath}`,
          imagePath,
          'qemu-img snapshot -a'
        )
      }

      // Real qemu-img lock failures read `Could not open '<path>': Failed to get
      // "write" lock` (no 'in use'/'locked' substring), so match the lock form
      // explicitly here — before the not-found branch — or a running disk is
      // misclassified as IMAGE_NOT_FOUND.
      if ((errorMessage.includes('Failed to get') && errorMessage.includes('lock')) ||
          errorMessage.includes('in use') || errorMessage.includes('locked')) {
        throw new StorageError(
          StorageErrorCode.IMAGE_IN_USE,
          `Cannot revert snapshot: image ${imagePath} is in use. Stop the VM first.`,
          imagePath,
          'qemu-img snapshot -a'
        )
      }

      if (errorMessage.includes('No such file') || errorMessage.includes('Could not open')) {
        throw new StorageError(
          StorageErrorCode.IMAGE_NOT_FOUND,
          `Image not found: ${imagePath}`,
          imagePath,
          'qemu-img snapshot -a'
        )
      }

      this.debug.log('error', `Failed to revert to snapshot '${snapshotName}' in image ${imagePath}: ${errorMessage}`)
      throw new StorageError(
        StorageErrorCode.COMMAND_FAILED,
        `Failed to revert to snapshot '${snapshotName}' in image ${imagePath}: ${errorMessage}`,
        imagePath,
        'qemu-img snapshot -a'
      )
    }
  }

  /**
   * Materializes an internal snapshot of `sourcePath` into a NEW standalone
   * qcow2 at `destPath`, WITHOUT mutating the source image.
   *
   * `qemu-img snapshot -a` (revertSnapshot) rolls the original file back in
   * place, which is destructive and ignores any requested target path. When a
   * caller wants the snapshot's contents written to a *different* file (e.g. a
   * backup restore that must not clobber the live disk), this method runs
   * `qemu-img convert -l <snapshot> -- <source> <dest>`, reading the named
   * internal snapshot and emitting an independent image at `destPath`.
   *
   * The source image and all its other snapshots are left untouched.
   *
   * @param sourcePath - qcow2 image that contains the internal snapshot.
   * @param snapshotName - Name of the internal snapshot to materialize.
   * @param destPath - Output path for the new standalone qcow2 image.
   * @throws StorageError if the snapshot or image is missing, or convert fails.
   */
  async materializeSnapshot (sourcePath: string, snapshotName: string, destPath: string): Promise<void> {
    this.validateSnapshotName(snapshotName)
    this.debug.log(`Materializing snapshot '${snapshotName}' of ${sourcePath} -> ${destPath}`)

    if (this.isHdiPath(sourcePath)) {
      const snapDir = this.hdiSnapshotDir(sourcePath, snapshotName)
      const snapMeta = path.join(snapDir, 'disk.hdi')
      if (!fs.existsSync(snapMeta)) {
        throw new StorageError(StorageErrorCode.SNAPSHOT_NOT_FOUND, `Snapshot '${snapshotName}' not found in image ${sourcePath}`, sourcePath, 'hdi snapshot materialize')
      }
      await this.copyReflinkSparse(snapMeta, destPath)
      const snapData = path.join(snapDir, 'disk.hdi.data')
      if (fs.existsSync(snapData)) {
        await this.copyReflinkSparse(snapData, `${destPath}.data`)
      }
      return
    }

    try {
      // -l <snapshot>: read the named internal snapshot instead of the current
      // top. Disk-sized op => no timeout (a multi-GB convert must not be SIGKILLed
      // mid-write, which would leave a corrupt partial at destPath).
      await this.executor.execute('qemu-img', [
        'convert',
        '-O', 'qcow2',
        '-l', snapshotName,
        '--', sourcePath, destPath
      ], { timeoutMs: 0 })
      this.debug.log(`Snapshot '${snapshotName}' materialized to ${destPath}`)
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      const stderr = error instanceof CommandExecutionError
        ? error.stderr
        : (typeof (error as { stderr?: unknown })?.stderr === 'string'
            ? (error as { stderr: string }).stderr
            : errorMessage)

      if (stderr.includes('Could not find snapshot') ||
          stderr.includes('No such snapshot') ||
          stderr.includes('does not exist') ||
          stderr.includes('Failed to load snapshot')) {
        throw new StorageError(
          StorageErrorCode.SNAPSHOT_NOT_FOUND,
          `Snapshot '${snapshotName}' not found in image ${sourcePath}`,
          sourcePath,
          'qemu-img convert -l'
        )
      }

      if (errorMessage.includes('No such file') || errorMessage.includes('Could not open')) {
        throw new StorageError(
          StorageErrorCode.IMAGE_NOT_FOUND,
          `Image not found: ${sourcePath}`,
          sourcePath,
          'qemu-img convert -l'
        )
      }

      this.debug.log('error', `Failed to materialize snapshot '${snapshotName}' of ${sourcePath}: ${errorMessage}`)
      throw new StorageError(
        StorageErrorCode.COMMAND_FAILED,
        `Failed to materialize snapshot '${snapshotName}' of ${sourcePath} to ${destPath}: ${errorMessage}`,
        sourcePath,
        'qemu-img convert -l'
      )
    }
  }

  /**
   * Deletes a snapshot from a qcow2 image.
   * @param imagePath - Path to the qcow2 image file
   * @param snapshotName - Name of the snapshot to delete
   * @throws StorageError if deletion fails (handles non-existent snapshots gracefully)
   */
  async deleteSnapshot (imagePath: string, snapshotName: string): Promise<void> {
    this.validateSnapshotName(snapshotName)
    this.debug.log(`Deleting snapshot '${snapshotName}' from image: ${imagePath}`)

    if (this.isHdiPath(imagePath)) {
      if (!fs.existsSync(imagePath)) {
        throw new StorageError(StorageErrorCode.IMAGE_NOT_FOUND, `Image not found: ${imagePath}`, imagePath, 'hdi snapshot delete')
      }
      const snapDir = this.hdiSnapshotDir(imagePath, snapshotName)
      if (fs.existsSync(snapDir)) {
        fs.rmSync(snapDir, { recursive: true, force: true })
        this.debug.log(`HDI snapshot '${snapshotName}' deleted successfully`)
      }
      return
    }

    try {
      await this.executor.execute('qemu-img', [
        'snapshot',
        '-d', snapshotName,
        '--', imagePath
      ])
      this.debug.log(`Snapshot '${snapshotName}' deleted successfully`)
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)

      // Handle gracefully if snapshot doesn't exist
      if (errorMessage.includes('not found') || errorMessage.includes('does not exist')) {
        this.debug.log(`Snapshot '${snapshotName}' does not exist in image ${imagePath}, nothing to delete`)
        return
      }

      if (errorMessage.includes('No such file') || errorMessage.includes('Could not open')) {
        throw new StorageError(
          StorageErrorCode.IMAGE_NOT_FOUND,
          `Image not found: ${imagePath}`,
          imagePath,
          'qemu-img snapshot -d'
        )
      }

      this.debug.log('error', `Failed to delete snapshot '${snapshotName}' from image ${imagePath}: ${errorMessage}`)
      throw new StorageError(
        StorageErrorCode.COMMAND_FAILED,
        `Failed to delete snapshot '${snapshotName}' from image ${imagePath}: ${errorMessage}`,
        imagePath,
        'qemu-img snapshot -d'
      )
    }
  }

  /**
   * Checks if a snapshot exists in a qcow2 image.
   * @param imagePath - Path to the qcow2 image file
   * @param snapshotName - Name of the snapshot to check
   * @returns true if snapshot exists, false otherwise
   */
  async snapshotExists (imagePath: string, snapshotName: string): Promise<boolean> {
    this.debug.log(`Checking if snapshot '${snapshotName}' exists in image: ${imagePath}`)

    try {
      const snapshots = await this.listSnapshots(imagePath)
      const exists = snapshots.some(snap => snap.name === snapshotName)
      this.debug.log(`Snapshot '${snapshotName}' ${exists ? 'exists' : 'does not exist'}`)
      return exists
    } catch (error) {
      // Only a genuinely missing image legitimately means "snapshot absent". A
      // lock/permission/parse error must NOT be swallowed into `false` — that
      // would report a present snapshot as absent (fail-open) and could green-
      // light a destructive overwrite. Re-throw everything else.
      if (error instanceof StorageError && error.code === StorageErrorCode.IMAGE_NOT_FOUND) {
        this.debug.log(`Image ${imagePath} not found; snapshot '${snapshotName}' treated as absent`)
        return false
      }
      this.debug.log('error', `Could not determine snapshot existence for '${snapshotName}' in ${imagePath}: ${error instanceof Error ? error.message : String(error)}`)
      throw error
    }
  }

  /**
   * Validates a snapshot name.
   * @param name - The snapshot name to validate
   * @throws StorageError if name is invalid
   */
  private validateSnapshotName (name: string): void {
    if (!name || name.trim().length === 0) {
      throw new StorageError(
        StorageErrorCode.COMMAND_FAILED,
        'Snapshot name cannot be empty',
        undefined,
        'qemu-img snapshot'
      )
    }

    if (name.length > MAX_SNAPSHOT_NAME_LENGTH) {
      throw new StorageError(
        StorageErrorCode.COMMAND_FAILED,
        `Snapshot name cannot exceed ${MAX_SNAPSHOT_NAME_LENGTH} characters`,
        undefined,
        'qemu-img snapshot'
      )
    }

    const validPattern = /^[a-zA-Z0-9_-]+$/
    if (!validPattern.test(name)) {
      throw new StorageError(
        StorageErrorCode.COMMAND_FAILED,
        'Snapshot name can only contain alphanumeric characters, hyphens, and underscores',
        undefined,
        'qemu-img snapshot'
      )
    }
  }

  /**
   * Parses the output of qemu-img snapshot -l command.
   *
   * Output format example:
   * ```
   * Snapshot list:
   * ID        TAG                 VM SIZE                DATE       VM CLOCK
   * 1         snap1                    0 B 2024-01-15 10:30:00   00:00:00.000
   * 2         snap2                    0 B 2024-01-16 14:45:30   00:00:00.000
   * ```
   *
   * Parsing strategy:
   * - Split on multiple whitespace to handle variable column widths
   * - Verify minimum column count before extracting fields
   * - Handle size strings that may contain spaces (e.g., "0 B", "256 MiB")
   * - Treat snapshot IDs as strings (not necessarily numeric)
   * - Log warnings for unparseable lines
   *
   * @param output - The stdout from qemu-img snapshot -l
   * @returns Array of SnapshotInfo objects
   */
  private parseSnapshotList (output: string): SnapshotInfo[] {
    const snapshots: SnapshotInfo[] = []
    const lines = output.split('\n')

    // Find the data lines (skip header lines)
    let dataStarted = false
    for (const line of lines) {
      const trimmed = line.trim()

      // Skip empty lines
      if (!trimmed) continue

      // Skip header lines - look for "Snapshot list:" or column headers
      if (trimmed.startsWith('Snapshot list:') || trimmed.match(/^ID\s+TAG/i)) {
        dataStarted = true
        continue
      }

      // Only process lines after headers
      if (!dataStarted) continue

      // Parse snapshot line using a more robust approach
      // Split on 2+ whitespace characters to separate columns
      const columns = trimmed.split(/\s{2,}/)

      // We need at least: ID, TAG, VM SIZE, DATE, VM CLOCK
      // But VM SIZE might have been split if it contains single space
      if (columns.length < 4) {
        this.debug.log('error', `Skipping unparseable snapshot line (too few columns): "${trimmed}"`)
        continue
      }

      // Try the regex approach first for well-formatted output
      // Pattern: ID (any non-whitespace), TAG (any non-whitespace), VM SIZE (anything before date),
      //          DATE (YYYY-MM-DD HH:MM:SS), VM CLOCK (timestamp format)
      const regexMatch = trimmed.match(/^(\S+)\s+(\S+)\s+(.+?)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2})\s+(\S+)/)

      if (regexMatch) {
        const vmSizeStr = regexMatch[3].trim()
        const vmSize = this.parseSize(vmSizeStr)

        snapshots.push({
          id: regexMatch[1],
          name: regexMatch[2],
          vmSize,
          date: regexMatch[4],
          vmClock: regexMatch[5]
        })
        continue
      }

      // Fallback: try column-based parsing for unusual formats
      // Assume: columns[0] = ID, columns[1] = TAG, last = VM CLOCK, second-to-last = DATE (if date-like)
      // Everything in between = VM SIZE
      if (columns.length >= 4) {
        const id = columns[0]
        const name = columns[1]
        const vmClock = columns[columns.length - 1]

        // Check if second-to-last looks like a date
        const potentialDate = columns[columns.length - 2]
        const dateMatch = potentialDate.match(/\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}/)
        if (dateMatch) {
          const vmSizeStr = columns.slice(2, -2).join(' ')
          const vmSize = this.parseSize(vmSizeStr)

          snapshots.push({
            id,
            name,
            vmSize,
            date: potentialDate,
            vmClock
          })
          continue
        }
      }

      // If we get here, log a warning about unparseable line
      this.debug.log('error', `Skipping unparseable snapshot line (format not recognized): "${trimmed}"`)
    }

    return snapshots
  }

  /**
   * Parses a human-readable size string to bytes.
   * @param sizeStr - Size string like "0 B", "1 KiB", "256 MiB"
   * @returns Size in bytes
   */
  private parseSize (sizeStr: string): number {
    const match = sizeStr.match(/^([\d.]+)\s*(\w+)?$/)
    if (!match) return 0

    const value = parseFloat(match[1])
    const unit = (match[2] || 'B').toUpperCase()

    const multipliers: Record<string, number> = {
      B: 1,
      KIB: 1024,
      MIB: 1024 * 1024,
      GIB: 1024 * 1024 * 1024,
      TIB: 1024 * 1024 * 1024 * 1024,
      KB: 1000,
      MB: 1000 * 1000,
      GB: 1000 * 1000 * 1000,
      TB: 1000 * 1000 * 1000 * 1000
    }

    return value * (multipliers[unit] || 1)
  }
}
