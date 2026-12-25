// SPDX-License-Identifier: Apache-2.0
// Electron 42 moved macOS notifications to UNNotification, which refuses unsigned apps and users who
// said no. It reports that through 'failed' only, so without a listener nothing appears and nothing
// says why.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { EventEmitter } from 'node:events'

const shown: EventEmitter[] = []
vi.mock('electron', () => ({
  Notification: class extends EventEmitter {
    static isSupported(): boolean { return true }
    show(): void { shown.push(this) }
  }
}))

import { createElectronNotifier } from '../../src/main/services/native-notify.service'

afterEach(() => { vi.restoreAllMocks(); shown.length = 0 })

describe('createElectronNotifier', () => {
  it('logs the reason when the OS refuses a notification', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    createElectronNotifier().show({ title: 't', body: 'b', onClick: () => {} })
    shown[0].emit('failed', {}, 'not authorized')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0].join(' ')).toContain('not authorized')
  })

  it('still opens the app on click', () => {
    const onClick = vi.fn()
    createElectronNotifier().show({ title: 't', body: 'b', onClick })
    shown[0].emit('click')
    expect(onClick).toHaveBeenCalledTimes(1)
  })
})
