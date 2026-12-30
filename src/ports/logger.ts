import { toSafeDetails } from '@/core/safe-error.js'

export interface Logger {
  info(message: string, details?: unknown): void
  error(message: string, error?: unknown): void
}

export const consoleLogger: Logger = {
  info(message, details) {
    if (details === undefined) {
      console.log(message)
    } else {
      console.log(message, toSafeDetails(details))
    }
  },
  error(message, error) {
    if (error === undefined) {
      console.error(message)
    } else {
      console.error(message, toSafeDetails(error))
    }
  },
}
