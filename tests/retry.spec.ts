import { retryOnBusy, retryWithBackoff, sleep } from '../src/utils/retry'

describe('utils/retry', () => {
  it('sleep resolves after requested delay', async () => {
    const start = Date.now()
    await sleep(15)
    expect(Date.now() - start).toBeGreaterThanOrEqual(10)
  })

  describe('retryWithBackoff', () => {
    it('returns immediately on first success', async () => {
      const fn = jest.fn().mockResolvedValue('ok')
      await expect(retryWithBackoff(fn, { initialDelayMs: 1 })).resolves.toBe('ok')
      expect(fn).toHaveBeenCalledTimes(1)
    })

    it('retries with backoff and succeeds on later attempt with debugNamespace', async () => {
      const fn = jest.fn()
        .mockRejectedValueOnce('string error')
        .mockRejectedValueOnce(new Error('transient'))
        .mockResolvedValueOnce('recovered')

      const res = await retryWithBackoff(fn, {
        maxRetries: 3,
        initialDelayMs: 1,
        backoffFactor: 2,
        maxDelayMs: 5,
        debugNamespace: 'test-retry'
      })
      expect(res).toBe('recovered')
      expect(fn).toHaveBeenCalledTimes(3)
    })

    it('throws the last error after exhausting maxRetries', async () => {
      const fn = jest.fn()
        .mockRejectedValueOnce(new Error('err 1'))
        .mockRejectedValueOnce(new Error('err 2'))

      await expect(retryWithBackoff(fn, {
        maxRetries: 2,
        initialDelayMs: 1,
        debugNamespace: 'test-retry'
      })).rejects.toThrow('err 2')
      expect(fn).toHaveBeenCalledTimes(2)
    })
  })

  describe('retryOnBusy', () => {
    it('retries on busy errors and resolves when resource becomes available', async () => {
      const fn = jest.fn()
        .mockRejectedValueOnce(new Error('Device or resource busy'))
        .mockRejectedValueOnce(new Error('Resource temporarily unavailable'))
        .mockResolvedValueOnce('done')

      const res = await retryOnBusy(fn, {
        maxRetries: 3,
        initialDelayMs: 1,
        backoffFactor: 2,
        maxDelayMs: 5,
        debugNamespace: 'test-busy'
      })
      expect(res).toBe('done')
      expect(fn).toHaveBeenCalledTimes(3)
    })

    it('throws immediately without retrying on non-busy errors', async () => {
      const fn = jest.fn().mockRejectedValue(new Error('Operation not permitted'))

      await expect(retryOnBusy(fn, {
        maxRetries: 3,
        initialDelayMs: 1
      })).rejects.toThrow('Operation not permitted')
      expect(fn).toHaveBeenCalledTimes(1)
    })

    it('throws last busy error after exhausting maxRetries', async () => {
      const fn = jest.fn().mockRejectedValue('resource busy')

      await expect(retryOnBusy(fn, {
        maxRetries: 2,
        initialDelayMs: 1,
        debugNamespace: 'test-busy'
      })).rejects.toThrow('resource busy')
      expect(fn).toHaveBeenCalledTimes(2)
    })
  })
})
